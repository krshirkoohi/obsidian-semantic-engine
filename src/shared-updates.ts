export const UPSTREAM_REPO = 'krshirkoohi/obsidian-semantic-engine';
export const DEFAULT_UPDATE_CHANNEL = 'stable' as const;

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
    label: 'Cloudflare Workers requests',
    freeLimit: '100,000 requests/day (Free plan)',
    billableWarning: 'Enabling Workers Paid ($5/month) or running multiple cron Workers increases usage.',
  },
  {
    id: 'r2',
    label: 'Cloudflare R2 note storage',
    freeLimit: '10 GB/month storage, 1M writes/month, 10M reads/month',
    billableWarning: 'A personal Markdown vault (up to 5,000 notes) is typically under 50 MB (0.5% of the free tier). Storing large attachments or exceeding 10 GB incurs R2 charges.',
  },
  {
    id: 'ai',
    label: 'Workers AI embeddings',
    freeLimit: '10,000 Neurons/day (Free plan)',
    billableWarning: 'Re-indexing thousands of notes in one day can hit the daily free Neurons cap; normal daily edits use a small fraction.',
  },
  {
    id: 'd1',
    label: 'D1 search index & KV OAuth store',
    freeLimit: '5M D1 reads/day, 100k D1 writes/day; 1,000 KV writes/day',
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
