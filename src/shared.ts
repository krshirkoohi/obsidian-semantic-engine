export const APP_VERSION = '0.4.2';
export const MAX_NOTE_BYTES = 256 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
// Delta push batches are sized by their serialized JSON, not just by operation count,
// so a batch of large notes cannot exceed the request body cap and loop on 413.
export const PUSH_BATCH_TARGET_BYTES = 450 * 1024;
// The server accepts any batch up to this size. It must admit one maximum-size note
// sent alone in the worst case: notes are capped at MAX_NOTE_BYTES UTF-16 code units,
// and JSON escaping can expand one unit to six bytes (control characters as \u00XX).
export const MAX_PUSH_BODY_BYTES = MAX_NOTE_BYTES * 6 + 16 * 1024;
export const CONFLICT_FOLDER = 'Semantic Engine Conflicts';
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export function notePath(path: string): string {
  if (!path || path.length > 500 || /[\\\x00-\x1f\x7f]/.test(path) || path.startsWith('/') || !/\.md$/i.test(path)) {
    throw new HttpError(400, 'Use a relative Markdown path.');
  }
  const parts = path.split('/');
  if (parts.some(p => !p || p.startsWith('.') || p.endsWith('.') || p !== p.trim() || /[:*?"<>|]/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) || parts[0] === CONFLICT_FOLDER || path !== path.normalize('NFC')) {
    throw new HttpError(400, 'Hidden, reserved and unsafe paths are not allowed.');
  }
  return path;
}
export function included(path: string, excluded: string[] = []): boolean {
  try { notePath(path); } catch { return false; }
  return !excluded.some(p => { const clean = p.trim().replace(/\/$/, ''); return clean && (path === clean || path.startsWith(clean + '/')); });
}
const ATTACHMENT_TYPES: Record<string, { type: string; mime: string }> = {
  pdf: { type: 'PDF', mime: 'application/pdf' },
  png: { type: 'Image', mime: 'image/png' },
  jpg: { type: 'Image', mime: 'image/jpeg' },
  jpeg: { type: 'Image', mime: 'image/jpeg' },
  gif: { type: 'Image', mime: 'image/gif' },
  webp: { type: 'Image', mime: 'image/webp' },
  svg: { type: 'Image', mime: 'image/svg+xml' },
  heic: { type: 'Image', mime: 'image/heic' },
  mp3: { type: 'Audio', mime: 'audio/mpeg' },
  m4a: { type: 'Audio', mime: 'audio/mp4' },
  wav: { type: 'Audio', mime: 'audio/wav' },
  ogg: { type: 'Audio', mime: 'audio/ogg' },
  canvas: { type: 'Canvas', mime: 'application/json' },
  csv: { type: 'Document', mime: 'text/csv' },
  txt: { type: 'Document', mime: 'text/plain' },
  docx: { type: 'Document', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xlsx: { type: 'Document', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  pptx: { type: 'Document', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
};
export function attachmentMeta(path: string): { type: string; mime: string } | null {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  return Object.prototype.hasOwnProperty.call(ATTACHMENT_TYPES, ext) ? ATTACHMENT_TYPES[ext] : null;
}
export function attachmentPath(path: string): string {
  if (!path || path.length > 500 || /[\\\x00-\x1f\x7f]/.test(path) || path.startsWith('/') || !attachmentMeta(path)) {
    throw new HttpError(400, 'Unsupported or unsafe attachment path.');
  }
  const parts = path.split('/');
  if (parts.some(p => !p || p.startsWith('.') || p.endsWith('.') || p !== p.trim() || /[:*?"<>|]/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)) || parts[0] === CONFLICT_FOLDER || path !== path.normalize('NFC')) {
    throw new HttpError(400, 'Hidden, reserved and unsafe paths are not allowed.');
  }
  return path;
}
export function includedAttachment(path: string, excluded: string[] = []): boolean {
  try { attachmentPath(path); } catch { return false; }
  return !excluded.some(p => { const clean = p.trim().replace(/\/$/, ''); return clean && (path === clean || path.startsWith(clean + '/')); });
}
export async function digestBytes(bytes: Uint8Array | ArrayBuffer, algorithm = 'SHA-256'): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(new Uint8Array(await crypto.subtle.digest(algorithm, view as BufferSource))).map(b => b.toString(16).padStart(2, '0')).join('');
}
export function validateMarkdown(content: string): void {
  if (typeof content !== 'string' || content.includes('\0') || new TextEncoder().encode(content).length > MAX_NOTE_BYTES) {
    throw new HttpError(413, 'Markdown must be UTF-8 text, at most 256 KiB.');
  }
}
export async function digest(text: string, algorithm = 'SHA-256'): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest(algorithm, new TextEncoder().encode(text)))).map(b => b.toString(16).padStart(2, '0')).join('');
}
export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let value = '';
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(value);
}
export function fromBase64(value: string): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(value.replace(/\s/g, '')), c => c.charCodeAt(0)));
}
export function endpoint(value: string): string {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !['', '/'].includes(u.pathname)) throw new Error('Use the HTTPS Worker origin, without a path or credentials.');
  return u.origin;
}
export interface RemoteNote { path: string; sha: string; size?: number }
export interface RemoteAttachment { path: string; sha: string; size: number; type: string; mime: string }
export interface NoteContent extends RemoteNote { content: string }
export interface BaseNote { sha: string; hash: string; mtime?: number; size?: number }
