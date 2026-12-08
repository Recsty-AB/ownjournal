/**
 * Unsaved editor drafts get the same protection as entries: only on this
 * device, in the user's own database, and encrypted in an encrypted journal.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A reversible stand-in for AES-GCM: enough to see what is stored in the clear.
vi.mock('@/utils/encryption', () => ({
  encryptData: vi.fn(async (text: string) => ({
    encrypted: new TextEncoder().encode([...text].reverse().join('')).buffer,
    iv: new Uint8Array([1, 2, 3]).buffer,
  })),
  decryptData: vi.fn(async (buf: ArrayBuffer, key: unknown) => {
    if (key === 'wrong-key') throw new Error('OperationError');
    return [...new TextDecoder().decode(buf)].reverse().join('');
  }),
  arrayBufferToBase64: (buf: ArrayBuffer) => Buffer.from(new Uint8Array(buf)).toString('base64'),
  base64ToArrayBuffer: (s: string) => {
    const b = Buffer.from(s, 'base64');
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  },
}));

import { setCurrentUserId } from '@/utils/userScope';
import { openDB } from '@/utils/pwa';
import {
  convertEditorDrafts,
  deleteAllEditorDrafts,
  deleteEditorDraft,
  deleteEditorDraftsForEntry,
  loadEditorDraft,
  loadEditorDrafts,
  reEncryptEditorDrafts,
  saveEditorDraft,
  type EditorDraftContent,
} from '../editorDraftStore';

const KEY = 'journal-key' as unknown as CryptoKey;
const CONTENT: EditorDraftContent = { title: 'Monday', body: 'The secret I wrote down', tags: ['work'] };

async function rawRecords(userId: string | null = 'u1'): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(userId ? `JournalDB_${userId}` : 'JournalDB', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('settings')) return resolve([]);
      const req = db.transaction(['settings'], 'readonly').objectStore('settings').getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
    open.onupgradeneeded = () => {
      open.result.createObjectStore('settings', { keyPath: 'key' });
    };
  });
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  setCurrentUserId('u1');
});

describe('editorDraftStore', () => {
  it('stores an encrypted journal draft encrypted and reads it back', async () => {
    expect(await saveEditorDraft('journal', 'e1', 100, CONTENT, KEY, true)).toBe(true);

    const records = await rawRecords();
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain('secret');
    expect(records[0].content).toBeUndefined();

    const drafts = await loadEditorDrafts('journal', KEY, true);
    expect(drafts).toEqual([expect.objectContaining({ kind: 'journal', entryId: 'e1', content: CONTENT })]);
  });

  it('stores nothing in an encrypted journal while it is locked', async () => {
    expect(await saveEditorDraft('journal', null, null, CONTENT, null, true)).toBe(false);
    expect(await rawRecords()).toHaveLength(0);
  });

  it('cannot read encrypted drafts while the journal is locked', async () => {
    await saveEditorDraft('journal', null, null, CONTENT, KEY, true);
    expect(await loadEditorDrafts('journal', null, true)).toBeNull();
    // Still there for when the journal is unlocked.
    expect(await loadEditorDrafts('journal', KEY, true)).toHaveLength(1);
  });

  it('stores nothing when the user signs out while the draft is being encrypted', async () => {
    const { encryptData } = await import('@/utils/encryption');
    vi.mocked(encryptData).mockImplementationOnce(async (text: string) => {
      setCurrentUserId(null);
      return { encrypted: new TextEncoder().encode(text).buffer, iv: new Uint8Array([1]).buffer };
    });
    expect(await saveEditorDraft('journal', null, null, CONTENT, KEY, true)).toBe(false);
    // Neither in the shared, signed-out database nor in the user's own.
    expect(await rawRecords(null)).toHaveLength(0);
    expect(await rawRecords()).toHaveLength(0);
    setCurrentUserId('u1');
  });

  it('stores nothing without a signed-in user', async () => {
    setCurrentUserId(null);
    expect(await saveEditorDraft('note', null, null, CONTENT, null, false)).toBe(false);
  });

  it('keeps drafts in the signed-in user’s own database', async () => {
    await saveEditorDraft('note', null, null, CONTENT, null, false);
    setCurrentUserId('u2');
    expect(await loadEditorDrafts('note', null, false)).toEqual([]);
    setCurrentUserId('u1');
    expect(await loadEditorDrafts('note', null, false)).toHaveLength(1);
  });

  it('keeps journal and note drafts apart, newest first', async () => {
    await saveEditorDraft('journal', 'e1', 100, CONTENT, null, false);
    await new Promise((r) => setTimeout(r, 5));
    await saveEditorDraft('journal', null, null, { ...CONTENT, body: 'newer' }, null, false);
    await saveEditorDraft('note', 'n1', 100, CONTENT, null, false);

    const journal = await loadEditorDrafts('journal', null, false);
    expect(journal!.map((d) => d.entryId)).toEqual([null, 'e1']);
    expect((await loadEditorDrafts('note', null, false))!.map((d) => d.entryId)).toEqual(['n1']);
  });

  it('encrypts a draft left in the clear once the journal is encrypted', async () => {
    await saveEditorDraft('journal', 'e1', 100, CONTENT, null, false);
    expect(JSON.stringify(await rawRecords())).toContain('secret');

    const drafts = await loadEditorDrafts('journal', KEY, true);
    expect(drafts![0].content).toEqual(CONTENT);
    expect(JSON.stringify(await rawRecords())).not.toContain('secret');
  });

  it('follows the journal when its encryption mode changes', async () => {
    await saveEditorDraft('journal', 'e1', 100, CONTENT, null, false);
    await convertEditorDrafts(KEY, true);
    expect(JSON.stringify(await rawRecords())).not.toContain('secret');

    await convertEditorDrafts(KEY, false);
    expect(await loadEditorDrafts('journal', null, false)).toEqual([
      expect.objectContaining({ content: CONTENT }),
    ]);
  });

  it('skips a draft it cannot decrypt, without deleting it', async () => {
    await saveEditorDraft('journal', 'e1', 100, CONTENT, KEY, true);
    const wrongKey = 'wrong-key' as unknown as CryptoKey;
    expect(await loadEditorDrafts('journal', wrongKey, true)).toEqual([]);
    expect(await loadEditorDraft('journal', 'e1', wrongKey, true)).toBeNull();
    expect(await rawRecords()).toHaveLength(1);
    expect(await loadEditorDraft('journal', 'e1', KEY, true)).toEqual(expect.objectContaining({ content: CONTENT }));
  });

  it('re-encrypts drafts when the journal key is replaced', async () => {
    const OLD = 'old-key' as unknown as CryptoKey;
    const NEW = 'new-key' as unknown as CryptoKey;
    const { encryptData } = await import('@/utils/encryption');
    await saveEditorDraft('journal', 'e1', 100, CONTENT, OLD, true);
    vi.mocked(encryptData).mockClear();

    await reEncryptEditorDrafts(OLD, NEW);

    expect(vi.mocked(encryptData)).toHaveBeenCalledWith(JSON.stringify({ content: CONTENT, baseSignature: null }), NEW);
    expect(await loadEditorDraft('journal', 'e1', NEW, true)).toEqual(expect.objectContaining({ content: CONTENT }));
  });

  it('keeps the fingerprint of the edit’s base inside the encrypted draft', async () => {
    await saveEditorDraft('journal', 'e1', 100, CONTENT, KEY, true, 'sig-1');

    const [record] = await rawRecords();
    expect(JSON.stringify(record)).not.toContain('sig-1');
    expect(await loadEditorDraft('journal', 'e1', KEY, true)).toEqual(
      expect.objectContaining({ baseVersion: 100, baseSignature: 'sig-1', content: CONTENT }),
    );
  });

  it('keeps the fingerprint through a change of key or of encryption mode', async () => {
    const OLD = 'old-key' as unknown as CryptoKey;
    await saveEditorDraft('journal', 'e1', 100, CONTENT, OLD, true, 'sig-1');
    await reEncryptEditorDrafts(OLD, KEY);
    await convertEditorDrafts(KEY, false);
    expect(await loadEditorDraft('journal', 'e1', null, false)).toEqual(expect.objectContaining({ baseSignature: 'sig-1' }));

    await convertEditorDrafts(KEY, true);
    expect(await loadEditorDraft('journal', 'e1', KEY, true)).toEqual(expect.objectContaining({ baseSignature: 'sig-1' }));
  });

  it('reads a draft stored before the fingerprint was kept', async () => {
    const { encryptData } = await import('@/utils/encryption');
    const { encrypted, iv } = await encryptData(JSON.stringify(CONTENT), KEY);
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const request = db.transaction(['settings'], 'readwrite').objectStore('settings').put({
        key: 'editorDraft:journal:e1', kind: 'journal', entryId: 'e1', baseVersion: 100, savedAt: 1,
        ciphertext: Buffer.from(new Uint8Array(encrypted)).toString('base64'),
        iv: Buffer.from(new Uint8Array(iv)).toString('base64'),
      });
      request.onsuccess = resolve;
      request.onerror = reject;
    });

    expect(await loadEditorDraft('journal', 'e1', KEY, true)).toEqual(
      expect.objectContaining({ baseSignature: null, content: CONTENT }),
    );
  });

  it('loads one editor’s draft with the version it was written against', async () => {
    await saveEditorDraft('journal', 'e1', 1234, CONTENT, null, false);
    expect(await loadEditorDraft('journal', 'e1', null, false)).toEqual(
      expect.objectContaining({ entryId: 'e1', baseVersion: 1234, content: CONTENT }),
    );
    expect(await loadEditorDraft('journal', 'e2', null, false)).toBeNull();
    expect(await loadEditorDraft('note', 'e1', null, false)).toBeNull();
  });

  it('reports a locked journal when one editor’s encrypted draft cannot be read yet', async () => {
    await saveEditorDraft('journal', null, null, CONTENT, KEY, true);
    expect(await loadEditorDraft('journal', null, null, true)).toBe('locked');
  });

  it('deletes one draft, unless it was written after the save began', async () => {
    await saveEditorDraft('journal', null, null, CONTENT, null, false);
    const before = Date.now() - 1000;
    await deleteEditorDraft('journal', null, before);
    expect(await rawRecords()).toHaveLength(1);

    await deleteEditorDraft('journal', null, Date.now() + 1000);
    expect(await rawRecords()).toHaveLength(0);
  });

  it('deletes the drafts of a deleted entry, and all drafts, leaving other settings alone', async () => {
    await saveEditorDraft('journal', 'e1', 100, CONTENT, null, false);
    await saveEditorDraft('note', 'e1', 100, CONTENT, null, false);
    await saveEditorDraft('note', 'n2', 100, CONTENT, null, false);
    await deleteEditorDraftsForEntry('e1');
    expect((await rawRecords()).map((r) => r.key)).toEqual(['editorDraft:note:n2']);

    await deleteAllEditorDrafts();
    expect(await rawRecords()).toHaveLength(0);
  });
});
