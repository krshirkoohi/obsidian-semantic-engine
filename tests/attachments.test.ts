import { describe, it, expect } from 'vitest';
import { harness, SYNC_TOKEN } from './helpers';
import { R2Vault } from '../src/worker/r2';
import { attachmentMeta, digestBytes } from '../src/shared';
import { emptyAttachmentState, syncAttachments, type LocalBinaryVault, type RemoteBinaryVault } from '../src/plugin/attachments';
import type { Env } from '../src/worker/types';

function toBuf(text: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
}

describe('R2 binary attachments and metadata-only search indexing', () => {
  it('stores PDFs in R2, indexes only title and type (never binary contents), and rejects videos and excluded paths', async () => {
    const h = await harness('r2');
    try {
      const pdfBytes = new TextEncoder().encode('%PDF-1.4\nSECRET_PDF_BODY_7741\n%%EOF');
      const putRes = await h.call('/api/attachment?path=' + encodeURIComponent('Receipts/Boiler Receipt.pdf'), {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${SYNC_TOKEN}`,
          'Content-Type': 'application/pdf',
        },
        body: pdfBytes,
      });
      expect(putRes.status).toBe(200);
      const uploaded = await putRes.json() as { path: string; sha: string; type: string; size: number };
      expect(uploaded.type).toBe('PDF');
      expect(uploaded.sha).toBe(await digestBytes(pdfBytes));

      // Download returns exact binary bytes and matching SHA header.
      const getRes = await h.call('/api/attachment?path=' + encodeURIComponent('Receipts/Boiler Receipt.pdf'), {
        headers: { Authorization: `Bearer ${SYNC_TOKEN}` },
      });
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('X-Attachment-Sha')).toBe(uploaded.sha);
      const downloaded = new Uint8Array(await getRes.arrayBuffer());
      expect(Array.from(downloaded)).toEqual(Array.from(pdfBytes));

      // Sync mirror: title & PDF type ARE searchable, while internal PDF body is NEVER indexed!
      expect((await h.sync()).complete).toBe(true);
      const titleSearch = await (await h.api('/api/search', 'POST', { query: 'Boiler Receipt PDF' })).json() as {
        results: { id: string; text: string; tags: string[] }[];
      };
      expect(titleSearch.results[0]?.id).toBe('Receipts/Boiler Receipt.pdf');
      expect(titleSearch.results[0]?.text).toContain('PDF attachment');
      expect(titleSearch.results[0]?.text).not.toContain('SECRET_PDF_BODY_7741');

      const bodySearch = await (await h.api('/api/search', 'POST', { query: 'SECRET_PDF_BODY_7741' })).json() as {
        results: { id: string; text: string }[];
      };
      expect(bodySearch.results.some(r => r.text.includes('SECRET_PDF_BODY_7741'))).toBe(false);

      // Guardrails: videos (.mp4/.mov) and excluded Private/ attachments are rejected.
      expect(attachmentMeta('Movies/Holiday.mp4')).toBeNull();
      expect(attachmentMeta('Movies/Clip.mov')).toBeNull();
      const videoRes = await h.call('/api/attachment?path=Holiday.mp4', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${SYNC_TOKEN}`, 'Content-Type': 'video/mp4' },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(videoRes.status).toBe(400);

      const privateRes = await h.call('/api/attachment?path=Private/Passport.pdf', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${SYNC_TOKEN}`, 'Content-Type': 'application/pdf' },
        body: pdfBytes,
      });
      expect(privateRes.status).toBe(403);

      // Deleting the attachment removes it from search too.
      const delRes = await h.api('/api/attachment', 'DELETE', {
        path: 'Receipts/Boiler Receipt.pdf',
        expected_sha: uploaded.sha,
      });
      expect(delRes.status).toBe(200);
      expect((await h.sync()).complete).toBe(true);
      const afterDel = await (await h.api('/api/search', 'POST', { query: 'Boiler Receipt' })).json() as {
        results: { id: string }[];
      };
      expect(afterDel.results.some(r => r.id === 'Receipts/Boiler Receipt.pdf')).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('syncs binary attachments across two devices, propagates deletions and preserves conflicts', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      const remote: RemoteBinaryVault = {
        list: async () => (await vault.listAttachments()).attachments,
        read: async p => {
          const item = await vault.readAttachment(p);
          return { sha: item.sha, data: item.bytes };
        },
        write: async (p, d, mime, s) => vault.writeAttachment(p, new Uint8Array(d), mime, s),
        remove: async (p, s) => { await vault.removeAttachment(p, s); },
      };

      const makeDev = (initial: Record<string, ArrayBuffer> = {}) => {
        const files = new Map<string, ArrayBuffer>(Object.entries(initial));
        const conflicts = new Map<string, ArrayBuffer>();
        const state = emptyAttachmentState();
        const local: LocalBinaryVault = {
          paths: async () => [...files.keys()],
          readBinary: async p => files.get(p) ?? null,
          writeBinary: async (p, d) => { files.set(p, d); },
          trash: async p => { files.delete(p); },
          conflictBinary: async (p, d) => { conflicts.set(p, d); },
        };
        return { local, files, conflicts, state };
      };

      const mac = makeDev({ 'Scans/Ticket.pdf': toBuf('PDF-V1') });
      const iphone = makeDev();

      // Mac uploads Ticket.pdf -> iPhone downloads identical bytes.
      const r1 = await syncAttachments(mac.local, remote, mac.state, async () => {});
      expect(r1.pushed).toBe(1);
      const r2 = await syncAttachments(iphone.local, remote, iphone.state, async () => {});
      expect(r2.pulled).toBe(1);
      expect(new TextDecoder().decode(iphone.files.get('Scans/Ticket.pdf')!)).toBe('PDF-V1');

      // Concurrent binary edit on both devices -> conflict copy preserved without losing either version.
      mac.files.set('Scans/Ticket.pdf', toBuf('PDF-MAC-V2'));
      iphone.files.set('Scans/Ticket.pdf', toBuf('PDF-IPHONE-V2'));
      await syncAttachments(mac.local, remote, mac.state, async () => {});
      const conflictRun = await syncAttachments(iphone.local, remote, iphone.state, async () => {});
      expect(conflictRun.conflicts).toEqual(['Scans/Ticket.pdf']);
      expect(iphone.state.conflicts?.['Scans/Ticket.pdf']).toContain('Semantic Engine Conflicts');
      expect(new TextDecoder().decode(iphone.files.get('Scans/Ticket.pdf')!)).toBe('PDF-IPHONE-V2');
      expect(new TextDecoder().decode(iphone.conflicts.get('Scans/Ticket.pdf')!)).toBe('PDF-MAC-V2');

      // Image protection: if Mac deletes an image remotely while iPhone edited it locally, iPhone keeps its local image and records a visible conflict.
      mac.files.set('Photos/Receipt.jpg', toBuf('JPG-V1'));
      await syncAttachments(mac.local, remote, mac.state, async () => {});
      await syncAttachments(iphone.local, remote, iphone.state, async () => {});
      mac.files.delete('Photos/Receipt.jpg');
      mac.state.deleted.push('Photos/Receipt.jpg');
      await syncAttachments(mac.local, remote, mac.state, async () => {});
      iphone.files.set('Photos/Receipt.jpg', toBuf('JPG-IPHONE-CROPPED'));
      const imgConflict = await syncAttachments(iphone.local, remote, iphone.state, async () => {});
      expect(imgConflict.conflicts).toContain('Photos/Receipt.jpg');
      expect(iphone.state.conflicts?.['Photos/Receipt.jpg']).toContain('local file was kept safe');
      expect(new TextDecoder().decode(iphone.files.get('Photos/Receipt.jpg')!)).toBe('JPG-IPHONE-CROPPED');
    } finally {
      await h.close();
    }
  });
});
