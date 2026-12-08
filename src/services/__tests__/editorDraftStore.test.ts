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
import {
  convertEditorDrafts,
  deleteAllEditorDrafts,
  deleteEditorDraft,
  deleteEditorDraftsForEntry,
  loadEditorDrafts,
  saveEditorDraft,
  type EditorDraftContent,
} from '../editorDraftStore';

const KEY = 'journal-key' as unknown as CryptoKey;
const CONTENT: EditorDraftContent = { title: 'Monday', body: 'The secret I wrote down', tags: ['work'] };

async function rawRecords(userId = 'u1'): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(`JournalDB_${userId}`, 2);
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
    expect(await saveEditorDraft('journal', 'e1', CONTENT, KEY, true)).toBe(true);

    const records = await rawRecords();
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain('secret');
    expect(records[0].content).toBeUndefined();

    const drafts = await loadEditorDrafts('journal', KEY, true);
    expect(drafts).toEqual([expect.objectContaining({ kind: 'journal', entryId: 'e1', content: CONTENT })]);
  });

  it('stores nothing in an encrypted journal while it is locked', async () => {
    expect(await saveEditorDraft('journal', null, CONTENT, null, true)).toBe(false);
    expect(await rawRecords()).toHaveLength(0);
  });

  it('cannot read encrypted drafts while the journal is locked', async () => {
    await saveEditorDraft('journal', null, CONTENT, KEY, true);
    expect(await loadEditorDrafts('journal', null, true)).toBeNull();
    // Still there for when the journal is unlocked.
    expect(await loadEditorDrafts('journal', KEY, true)).toHaveLength(1);
  });

  it('stores nothing without a signed-in user', async () => {
    setCurrentUserId(null);
    expect(await saveEditorDraft('note', null, CONTENT, null, false)).toBe(false);
  });

  it('keeps drafts in the signed-in user’s own database', async () => {
    await saveEditorDraft('note', null, CONTENT, null, false);
    setCurrentUserId('u2');
    expect(await loadEditorDrafts('note', null, false)).toEqual([]);
    setCurrentUserId('u1');
    expect(await loadEditorDrafts('note', null, false)).toHaveLength(1);
  });

  it('keeps journal and note drafts apart, newest first', async () => {
    await saveEditorDraft('journal', 'e1', CONTENT, null, false);
    await new Promise((r) => setTimeout(r, 5));
    await saveEditorDraft('journal', null, { ...CONTENT, body: 'newer' }, null, false);
    await saveEditorDraft('note', 'n1', CONTENT, null, false);

    const journal = await loadEditorDrafts('journal', null, false);
    expect(journal!.map((d) => d.entryId)).toEqual([null, 'e1']);
    expect((await loadEditorDrafts('note', null, false))!.map((d) => d.entryId)).toEqual(['n1']);
  });

  it('encrypts a draft left in the clear once the journal is encrypted', async () => {
    await saveEditorDraft('journal', 'e1', CONTENT, null, false);
    expect(JSON.stringify(await rawRecords())).toContain('secret');

    const drafts = await loadEditorDrafts('journal', KEY, true);
    expect(drafts![0].content).toEqual(CONTENT);
    expect(JSON.stringify(await rawRecords())).not.toContain('secret');
  });

  it('follows the journal when its encryption mode changes', async () => {
    await saveEditorDraft('journal', 'e1', CONTENT, null, false);
    await convertEditorDrafts(KEY, true);
    expect(JSON.stringify(await rawRecords())).not.toContain('secret');

    await convertEditorDrafts(KEY, false);
    expect(await loadEditorDrafts('journal', null, false)).toEqual([
      expect.objectContaining({ content: CONTENT }),
    ]);
  });

  it('drops a draft that can no longer be decrypted', async () => {
    await saveEditorDraft('journal', 'e1', CONTENT, KEY, true);
    expect(await loadEditorDrafts('journal', 'wrong-key' as unknown as CryptoKey, true)).toEqual([]);
    expect(await rawRecords()).toHaveLength(0);
  });

  it('deletes one draft, unless it was written after the save began', async () => {
    await saveEditorDraft('journal', null, CONTENT, null, false);
    const before = Date.now() - 1000;
    await deleteEditorDraft('journal', null, before);
    expect(await rawRecords()).toHaveLength(1);

    await deleteEditorDraft('journal', null, Date.now() + 1000);
    expect(await rawRecords()).toHaveLength(0);
  });

  it('deletes the drafts of a deleted entry, and all drafts, leaving other settings alone', async () => {
    await saveEditorDraft('journal', 'e1', CONTENT, null, false);
    await saveEditorDraft('note', 'e1', CONTENT, null, false);
    await saveEditorDraft('note', 'n2', CONTENT, null, false);
    await deleteEditorDraftsForEntry('e1');
    expect((await rawRecords()).map((r) => r.key)).toEqual(['editorDraft:note:n2']);

    await deleteAllEditorDrafts();
    expect(await rawRecords()).toHaveLength(0);
  });
});
