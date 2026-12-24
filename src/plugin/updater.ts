import { APP_VERSION, digest } from '../shared';
import { EMBEDDED_CHANGELOG, extractChangelogSummary, isNewerVersion, parseGitHubRelease, UPSTREAM_REPO, type ReleaseInfo } from '../shared-updates';

export interface PluginFsAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  mkdir(path: string): Promise<void>;
}

export type TextFetcher = (url: string) => Promise<{ status: number; text: string }>;

export interface UpdateCheckResult {
  current: string;
  latest: ReleaseInfo | null;
  updateAvailable: boolean;
}

const PLUGIN_FILES = ['main.js', 'manifest.json', 'styles.css'] as const;

export function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (match) {
      const filename = match[2].trim().split('/').pop()!;
      map.set(filename, match[1].toLowerCase());
    }
  }
  return map;
}

export async function checkLatestPluginRelease(fetcher: TextFetcher): Promise<UpdateCheckResult> {
  try {
    const res = await fetcher(`https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest`);
    if (res.status === 200) {
      const latest = parseGitHubRelease(JSON.parse(res.text));
      if (latest) {
        return {
          current: APP_VERSION,
          latest,
          updateAvailable: isNewerVersion(latest.version, APP_VERSION),
        };
      }
    }
  } catch {
    // Fall through to raw.githubusercontent.com fallback.
  }
  try {
    const mRes = await fetcher(`https://raw.githubusercontent.com/${UPSTREAM_REPO}/main/manifest.json`);
    if (mRes.status === 200) {
      const manifest = JSON.parse(mRes.text) as { version?: string };
      if (manifest?.version) {
        let changelog = EMBEDDED_CHANGELOG;
        try {
          const cRes = await fetcher(`https://raw.githubusercontent.com/${UPSTREAM_REPO}/main/CHANGELOG.md`);
          if (cRes.status === 200) changelog = extractChangelogSummary(cRes.text);
        } catch {}
        const latest: ReleaseInfo = {
          version: manifest.version,
          title: `Semantic Engine ${manifest.version}`,
          publishedAt: '',
          url: `https://github.com/${UPSTREAM_REPO}/releases`,
          changelog,
          assets: [],
        };
        return { current: APP_VERSION, latest, updateAvailable: isNewerVersion(latest.version, APP_VERSION) };
      }
    }
  } catch {
    // Offline fallback below.
  }
  return { current: APP_VERSION, latest: null, updateAvailable: false };
}

/**
 * Downloads a GitHub Release plugin bundle, verifies SHA-256 checksums against
 * SHA256SUMS.txt, backs up the currently installed files, applies the update,
 * and automatically rolls back if any write fails.
 */
export async function applyPluginUpdate(
  release: ReleaseInfo,
  pluginDir: string,
  fs: PluginFsAdapter,
  fetcher: TextFetcher
): Promise<{ version: string; backupDir: string }> {
  const assetUrl = (name: string) => release.assets.find(a => a.name === name)?.url;
  const sumsUrl = assetUrl('SHA256SUMS.txt');
  if (!sumsUrl) throw new Error('Release is missing SHA256SUMS.txt; update aborted for safety.');

  const sumsRes = await fetcher(sumsUrl);
  if (sumsRes.status !== 200) throw new Error(`Could not download SHA256SUMS.txt (${sumsRes.status}).`);
  const expectedSums = parseChecksums(sumsRes.text);

  const downloaded = new Map<string, string>();
  for (const file of PLUGIN_FILES) {
    const url = assetUrl(file);
    if (!url) throw new Error(`Release is missing ${file}; update aborted.`);
    const expectedHash = expectedSums.get(file);
    if (!expectedHash) throw new Error(`SHA256SUMS.txt is missing checksum for ${file}; update aborted.`);
    const res = await fetcher(url);
    if (res.status !== 200) throw new Error(`Could not download ${file} (${res.status}).`);
    const actualHash = await digest(res.text);
    if (actualHash !== expectedHash) {
      throw new Error(`Checksum mismatch for ${file}; update aborted without changing installed files.`);
    }
    downloaded.set(file, res.text);
  }

  // Validate manifest JSON before touching disk.
  const newManifest = JSON.parse(downloaded.get('manifest.json')!) as { version?: string };
  if (!newManifest?.version) throw new Error('Downloaded manifest.json is invalid.');

  // Back up existing installed files before applying.
  const backupDir = `${pluginDir}/.backup`;
  if (!(await fs.exists(backupDir))) await fs.mkdir(backupDir);
  const backups = new Map<string, string>();
  for (const file of PLUGIN_FILES) {
    const full = `${pluginDir}/${file}`;
    if (await fs.exists(full)) {
      const prev = await fs.read(full);
      backups.set(file, prev);
      await fs.write(`${backupDir}/${file}`, prev);
    }
  }

  // Write verified files; roll back from backup if anything fails.
  try {
    for (const file of PLUGIN_FILES) {
      await fs.write(`${pluginDir}/${file}`, downloaded.get(file)!);
    }
  } catch (err) {
    for (const [file, prev] of backups) {
      try {
        await fs.write(`${pluginDir}/${file}`, prev);
      } catch {
        // Best-effort restore for each file.
      }
    }
    throw new Error(
      `Plugin update failed (${err instanceof Error ? err.message : 'write error'}) and was automatically rolled back to v${APP_VERSION}.`
    );
  }

  return { version: newManifest.version, backupDir };
}
