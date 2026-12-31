export const UPSTREAM_REPO = 'krshirkoohi/obsidian-semantic-engine';
export const DEFAULT_UPDATE_CHANNEL = 'stable' as const;

export const EMBEDDED_CHANGELOG = [
  '- Durable Object backups & installer: npm run backup auto-discovers VaultCoordinator snapshots and refuses stale legacy manifests; /setup/trigger-update exports a DO snapshot before rebuild; desktop wizard sets VAULT_ENGINE=do.',
  '- Plugin reliability: folder renames, chained renames, and Cmd+N create-then-rename sync immediately with history; exact UTF-8 256 KiB preflight checks; "Keep this device" conflict resolution uploads immediately under delta sync.',
  '- Attachment & search precision: VaultCoordinator rejects case-colliding attachments with 409, MCP fetch supports attachment hits, search path_prefix uses exact index bounds, Markdown parser handles BOMs/nested fences/ISO dates, and npm audit is clean (0 vulnerabilities).',
].join('\n');

const PLACEHOLDER_PATTERNS = [
  /replace[-_ ]?with/i,
  /placeholder/i,
  /change[-_ ]?me/i,
  /configure[-_ ]?before[-_ ]?deploy/i,
  /your[-_ ]?(secret|token|password|key)/i,
  /example/i,
  /dummy/i,
  /sample/i,
  /(secret|token|password)[-_ ]?here/i,
  /insert[-_ ]/i,
  /\btodo\b/i,
  /^<.+>$/,
  /^\[.+\]$/,
];

export function isPlaceholderSecret(value: string | undefined | null): boolean {
  if (!value || typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (trimmed.length < 32) return true;
  if (new Set(trimmed).size < 6) return true;
  return PLACEHOLDER_PATTERNS.some(re => re.test(trimmed));
}

export const VECTORIZE_FREE_STORED_DIMS = 5_000_000;
export const VECTORIZE_EMBEDDING_DIMS = 384;
export const VECTORIZE_FREE_MAX_CHUNKS = Math.floor(VECTORIZE_FREE_STORED_DIMS / VECTORIZE_EMBEDDING_DIMS);

export type QuotaErrorKind = 'daily_quota' | 'rate_limit';

export function classifyQuotaError(err: unknown): QuotaErrorKind | null {
  const msg = err instanceof Error ? err.message : String(err || '');
  if (!msg) return null;
  if (/\b7500\b|daily.*(write|neuron|request|quota|limit)|exceeded.*(daily|write|neuron|storage|dimension).*quota|free.*tier.*limit|neuron.*limit|quota.*exceeded|dimension.*limit|storage.*limit|D1_ERROR.*limit/i.test(msg)) {
    return 'daily_quota';
  }
  if (/\b429\b|too many requests|rate[- ]?limit|throttl|\b3040\b|\b1027\b|cpu time limit|too many subrequests/i.test(msg)) {
    return 'rate_limit';
  }
  return null;
}

export function nextUtcResetMs(nowMs = Date.now(), bufferMs = 120_000): number {
  const d = new Date(nowMs);
  const nextMidnightUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return nextMidnightUtc + bufferMs;
}

export function formatD1QuotaError(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err || '');
  if (/\b7500\b|daily.*write.*limit|exceeded.*write.*quota|D1_ERROR.*limit/i.test(msg)) {
    return 'Cloudflare D1 Free Tier daily write limit reached (code 7500). Wait until 00:00 UTC for the free limit to reset, or upgrade to Cloudflare Workers Paid ($5/month) in your Cloudflare dashboard, then retry.';
  }
  return null;
}

export function extractChangelogSummary(markdown: string): string {
  const sections = markdown.replace(/\r\n/g, '\n').split(/^##\s+/m).slice(1);
  if (!sections.length) return summariseChangelog(markdown);
  const firstLines = sections[0].split('\n').slice(1).map(l => l.trim()).filter(Boolean);
  return firstLines.length ? firstLines.slice(0, 12).join('\n') : EMBEDDED_CHANGELOG;
}

export async function fetchLatestRelease(
  appVersion: string,
  fetcher: typeof fetch = fetch
): Promise<{ release: ReleaseInfo | null; source: 'github-api' | 'github-raw' | 'offline' }> {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': `obsidian-semantic-engine/${appVersion}` };
  try {
    const res = await fetcher(`https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest`, { headers });
    if (res.ok) {
      const parsed = parseGitHubRelease(await res.json());
      if (parsed) return { release: parsed, source: 'github-api' };
    }
  } catch {
    // Fall through to raw.githubusercontent.com fallback.
  }
  for (const branch of ['main', 'feature/guided-installer']) {
    try {
      const mRes = await fetcher(`https://raw.githubusercontent.com/${UPSTREAM_REPO}/${branch}/manifest.json`, {
        headers: { 'User-Agent': `obsidian-semantic-engine/${appVersion}` },
      });
      if (!mRes.ok) continue;
      const manifest = await mRes.json() as { version?: string };
      if (!manifest?.version) continue;
      let changelog = EMBEDDED_CHANGELOG;
      try {
        const cRes = await fetcher(`https://raw.githubusercontent.com/${UPSTREAM_REPO}/${branch}/CHANGELOG.md`, {
          headers: { 'User-Agent': `obsidian-semantic-engine/${appVersion}` },
        });
        if (cRes.ok) changelog = extractChangelogSummary(await cRes.text());
      } catch {
        // Use embedded changelog if CHANGELOG.md is unreachable.
      }
      return {
        source: 'github-raw',
        release: {
          version: manifest.version,
          title: `Semantic Engine ${manifest.version}`,
          publishedAt: '',
          url: `https://github.com/${UPSTREAM_REPO}/releases`,
          changelog,
          assets: [],
        },
      };
    } catch {
      // Try next branch.
    }
  }
  return { release: null, source: 'offline' };
}

export interface ReleaseInfo {
  version: string;
  title: string;
  publishedAt: string;
  url: string;
  changelog: string;
  assets: { name: string; url: string }[];
}

export interface CostGuardrail {
  id: string;
  label: string;
  freeLimit: string;
  billableWarning: string;
}

export const FREE_TIER_GUARDRAILS: CostGuardrail[] = [
  {
    id: 'workers',
    label: 'Cloudflare Workers & SQLite Durable Objects',
    freeLimit: '100,000 Worker req/day (10 ms CPU/req); 100,000 DO req/day, 13,000 GB-s/day, 5 GB SQLite storage (Free plan)',
    billableWarning: 'Free plan enforces hard daily limits until 00:00 UTC. Enabling Workers Paid ($5/month) bills overages beyond included allowances.',
  },
  {
    id: 'vectorize',
    label: 'Cloudflare Vectorize semantic index',
    freeLimit: `5,000,000 stored dimensions (~${VECTORIZE_FREE_MAX_CHUNKS.toLocaleString('en-US')} chunks at 384d); 30,000,000 queried dimensions/month`,
    billableWarning: 'A ~3,000-note vault averaging 4–5 chunks per note approaches the 13,020-chunk Free-tier ceiling. Monitor active chunk count in Diagnostics.',
  },
  {
    id: 'r2',
    label: 'Cloudflare R2 note & backup storage',
    freeLimit: '10 GB/month storage, 1M Class A writes/month, 10M Class B reads/month (zero egress fees)',
    billableWarning: 'R2 requires a payment method on file and bills overages above 10 GB automatically. Set Cloudflare Spending Limits / Budget Alerts; daily DO snapshots are pruned automatically to the latest 14.',
  },
  {
    id: 'ai',
    label: 'Workers AI embeddings',
    freeLimit: '10,000 Neurons/day (Free plan, resets 00:00 UTC)',
    billableWarning: 'Bulk-importing thousands of notes in one day can hit the daily cap. Indexing pauses automatically without losing notes and resumes after 00:00 UTC.',
  },
  {
    id: 'd1',
    label: 'D1 search index & KV OAuth store',
    freeLimit: '5M D1 reads/day, 100k D1 writes/day; 100k KV reads/day, 1,000 KV writes/day',
    billableWarning: 'Default 15-minute background catch-up schedule stays well inside daily free limits.',
  },
];

export function parseSemver(version: string): [number, number, number] | null {
  const m = version.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

export function summariseChangelog(rawBody: string): string {
  const lines = (rawBody || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^<!--/.test(l) && !/^\*\*Full Changelog\*\*/i.test(l));
  if (!lines.length) return 'Maintenance and reliability improvements.';
  return lines.slice(0, 12).join('\n');
}

export function parseGitHubRelease(json: unknown): ReleaseInfo | null {
  if (!json || typeof json !== 'object') return null;
  const r = json as Record<string, unknown>;
  const tag = typeof r.tag_name === 'string' ? r.tag_name.replace(/^v/i, '') : '';
  if (!parseSemver(tag)) return null;
  const rawAssets = Array.isArray(r.assets) ? r.assets : [];
  const assets = rawAssets
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && typeof (a as any).name === 'string' && typeof (a as any).browser_download_url === 'string')
    .map(a => ({ name: String(a.name), url: String(a.browser_download_url) }));
  return {
    version: tag,
    title: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : `Semantic Engine ${tag}`,
    publishedAt: typeof r.published_at === 'string' ? r.published_at : '',
    url: typeof r.html_url === 'string' ? r.html_url : `https://github.com/${UPSTREAM_REPO}/releases`,
    changelog: summariseChangelog(typeof r.body === 'string' ? r.body : ''),
    assets,
  };
}

/**
 * Converts exported Apple Notes HTML (or plain HTML) into clean Markdown.
 * Pure string processing with zero DOM/Node dependencies so it runs identically
 * in browser wizards, Cloudflare Workers and unit tests.
 */
export function htmlToMarkdown(html: string, fallbackTitle = ''): string {
  let text = html.replace(/\r\n/g, '\n');
  // Strip style and script blocks completely.
  text = text.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '');
  // Headings
  text = text.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n\n');
  text = text.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n\n');
  text = text.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n\n');
  text = text.replace(/<h[4-6][^]*?>([\s\S]*?)<\/h[4-6]>/gi, '\n#### $1\n\n');
  // Checklists (Apple Notes / Exporter style)
  text = text.replace(/<li[^>]*>\s*<input[^>]*type=["']checkbox["'][^>]*checked[^>]*>([\s\S]*?)<\/li>/gi, '- [x] $1\n');
  text = text.replace(/<li[^>]*>\s*<input[^>]*type=["']checkbox["'][^>]*>([\s\S]*?)<\/li>/gi, '- [ ] $1\n');
  // List items
  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n');
  // Inline formatting
  text = text.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
  text = text.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*');
  text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  text = text.replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');
  // Line breaks & block boundaries
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|blockquote|ul|ol|tr|section|article)>/gi, '\n\n');
  // Strip any remaining HTML tags
  text = text.replace(/<[^>]+>/g, '');
  // Decode common HTML entities
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
  // Collapse excess blank lines and trim lines
  text = text
    .split('\n')
    .map(l => l.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text && fallbackTitle) return `# ${fallbackTitle}\n`;
  if (fallbackTitle && !/^#\s+/.test(text)) return `# ${fallbackTitle}\n\n${text}\n`;
  return text + '\n';
}

export type ImportFormat = 'md' | 'html' | 'txt';

export function validateImportFile(
  filename: string,
  content: string,
  declaredFormat?: string
): { ok: true; format: ImportFormat } | { ok: false; reason: string } {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  const format: ImportFormat | null =
    ext === 'md' || ext === 'markdown' ? 'md' :
    ext === 'html' || ext === 'htm' ? 'html' :
    ext === 'txt' ? 'txt' : null;
  if (!format) {
    return { ok: false, reason: 'Only Markdown (.md), plain text (.txt) and HTML (.html) note exports can be imported here. Sync PDFs and images through Obsidian attachments instead.' };
  }
  if (declaredFormat && declaredFormat !== format) {
    return { ok: false, reason: 'The file extension and declared import format do not match, so the file was skipped for safety.' };
  }
  const head = content.slice(0, 32);
  const binarySignature =
    head.startsWith('%PDF-') ||
    head.startsWith('\x89PNG') ||
    head.startsWith('\xff\xd8\xff') ||
    head.startsWith('GIF87a') ||
    head.startsWith('GIF89a') ||
    head.startsWith('PK\x03\x04') ||
    head.startsWith('RIFF');
  const controlChars = [...content.slice(0, 4096)].filter(ch => {
    const code = ch.charCodeAt(0);
    return code === 0 || (code < 32 && ch !== '\n' && ch !== '\r' && ch !== '\t');
  }).length;
  if (binarySignature || controlChars > 8) {
    return { ok: false, reason: 'This looks like a binary file, so it was not imported or indexed. Sync PDFs and images through Obsidian attachments instead.' };
  }
  return { ok: true, format };
}

export function sanitiseImportFilename(rawName: string, folder = 'Imported'): string {
  const cleanFolder = folder.replace(/^\/+|\/+$/g, '').trim();
  const base = rawName
    .normalize('NFC')
    .split(/[/\\]/)
    .pop()!
    .replace(/\.(md|markdown|html|htm|txt)$/i, '')
    .replace(/[:*?"<>|\x00-\x1f\x7f]/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim() || 'Untitled Note';
  const safeBase = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base) ? `${base} Note` : base;
  return cleanFolder ? `${cleanFolder}/${safeBase}.md` : `${safeBase}.md`;
}
