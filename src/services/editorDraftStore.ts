/**
 * Unsaved editor content, kept while the user types so nothing is lost if the
 * app is closed, killed or navigated away from before the entry is saved.
 *
 * Drafts live only on this device, in the same per-user IndexedDB settings
 * store as the entry cache, and are never uploaded. In an encrypted journal
 * they are encrypted with the journal's key, exactly like entries, and cannot
 * be read or written while the journal is locked.
 */

import { openDB } from '@/utils/pwa';
import { getCurrentUserId } from '@/utils/userScope';
import { arrayBufferToBase64, base64ToArrayBuffer, decryptData, encryptData } from '@/utils/encryption';
import type { DreamDetails } from '@/types/dream';

export type DraftKind = 'journal' | 'note';

export interface EditorDraftContent {
  title: string;
  body: string;
  tags: string[];
  mood?: 'great' | 'good' | 'okay' | 'poor' | 'terrible';
  activities?: string[];
  images?: string[];
  /** ISO date string */
  date?: string;
  isDream?: boolean;
  dream?: DreamDetails;
}

export interface EditorDraft {
  kind: DraftKind;
  /** The entry being edited, or null for a new one. */
  entryId: string | null;
  content: EditorDraftContent;
  savedAt: number;
}

interface StoredDraft {
  key: string;
  kind: DraftKind;
  entryId: string | null;
  savedAt: number;
  /** Encrypted journal: base64 ciphertext and iv. Otherwise the content itself. */
  ciphertext?: string;
  iv?: string;
  content?: EditorDraftContent;
}

const KEY_PREFIX = 'editorDraft:';
const STORE = 'settings';

export const editorDraftKey = (kind: DraftKind, entryId: string | null) =>
  `${KEY_PREFIX}${kind}:${entryId ?? 'new'}`;

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDB();
  const store = db.transaction([STORE], mode).objectStore(STORE);
  return new Promise<T>((resolve, reject) => {
    const request = run(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const allKeysRange = () => IDBKeyRange.bound(KEY_PREFIX, `${KEY_PREFIX}￿`);

async function readAllRaw(): Promise<StoredDraft[]> {
  return (await withStore<StoredDraft[]>('readonly', (s) => s.getAll(allKeysRange()))) || [];
}

const writeRaw = (record: StoredDraft) => withStore('readwrite', (s) => s.put(record));

async function encryptContent(content: EditorDraftContent, key: CryptoKey) {
  const { encrypted, iv } = await encryptData(JSON.stringify(content), key);
  return { ciphertext: arrayBufferToBase64(encrypted), iv: arrayBufferToBase64(iv) };
}

async function decryptContent(record: StoredDraft, key: CryptoKey): Promise<EditorDraftContent> {
  const text = await decryptData(base64ToArrayBuffer(record.ciphertext!), key, base64ToArrayBuffer(record.iv!));
  return JSON.parse(text);
}

const isEncrypted = (record: StoredDraft) => typeof record.ciphertext === 'string' && typeof record.iv === 'string';

/**
 * Stores the draft for one editor. Returns false when nothing was stored:
 * no signed-in user, or an encrypted journal without its key.
 */
export async function saveEditorDraft(
  kind: DraftKind,
  entryId: string | null,
  content: EditorDraftContent,
  key: CryptoKey | null,
  e2e: boolean,
): Promise<boolean> {
  // Never stored unencrypted in an encrypted journal, and never outside the
  // signed-in user's own database.
  if ((e2e && !key) || !getCurrentUserId()) return false;
  try {
    const base = { key: editorDraftKey(kind, entryId), kind, entryId, savedAt: Date.now() };
    await writeRaw(e2e ? { ...base, ...(await encryptContent(content, key!)) } : { ...base, content });
    return true;
  } catch {
    return false;
  }
}

/**
 * Drafts of one kind, newest first. Returns null when an encrypted journal's
 * drafts cannot be read yet (journal still locked); try again once it opens.
 */
export async function loadEditorDrafts(kind: DraftKind, key: CryptoKey | null, e2e: boolean): Promise<EditorDraft[] | null> {
  if (!getCurrentUserId()) return null;
  let records: StoredDraft[];
  try {
    records = (await readAllRaw()).filter((r) => r.kind === kind);
  } catch {
    return [];
  }
  if (e2e && !key && records.length > 0) return null;

  const drafts: EditorDraft[] = [];
  for (const record of records) {
    try {
      let content: EditorDraftContent;
      if (isEncrypted(record)) {
        if (!key) continue;
        content = await decryptContent(record, key);
      } else {
        content = record.content!;
        // Left in the clear from before the journal was encrypted: encrypted
        // where it lies now that the key is there.
        if (e2e && key) {
          await writeRaw({ key: record.key, kind: record.kind, entryId: record.entryId, savedAt: record.savedAt, ...(await encryptContent(content, key)) });
        }
      }
      if (content && typeof content.body === 'string') {
        drafts.push({ kind: record.kind, entryId: record.entryId, content, savedAt: record.savedAt });
      }
    } catch {
      // Unreadable (key changed): nothing to restore from it.
      await deleteRecord(record.key);
    }
  }
  return drafts.sort((a, b) => b.savedAt - a.savedAt);
}

async function deleteRecord(recordKey: string): Promise<void> {
  try {
    await withStore('readwrite', (s) => s.delete(recordKey));
  } catch {
    // Nothing stored, or the database is gone with the account.
  }
}

/**
 * Removes one editor's draft. With `savedBefore`, keeps a draft written after
 * that time (the user has typed again since).
 */
export async function deleteEditorDraft(kind: DraftKind, entryId: string | null, savedBefore?: number): Promise<void> {
  if (!getCurrentUserId()) return;
  const recordKey = editorDraftKey(kind, entryId);
  if (savedBefore !== undefined) {
    try {
      const record = await withStore<StoredDraft | undefined>('readonly', (s) => s.get(recordKey));
      if (record && record.savedAt > savedBefore) return;
    } catch {
      return;
    }
  }
  await deleteRecord(recordKey);
}

/** Removes the drafts of an entry that no longer exists. */
export async function deleteEditorDraftsForEntry(entryId: string): Promise<void> {
  await deleteRecord(editorDraftKey('journal', entryId));
  await deleteRecord(editorDraftKey('note', entryId));
}

export async function deleteAllEditorDrafts(): Promise<void> {
  try {
    await withStore('readwrite', (s) => s.delete(allKeysRange()));
  } catch {
    // Nothing stored.
  }
}

/**
 * Follows the journal when its encryption mode changes, while the key is still
 * in memory: encrypted when the journal becomes encrypted, readable without a
 * key when it stops being so.
 */
export async function convertEditorDrafts(key: CryptoKey, toEncrypted: boolean): Promise<void> {
  try {
    for (const record of await readAllRaw()) {
      const base = { key: record.key, kind: record.kind, entryId: record.entryId, savedAt: record.savedAt };
      if (toEncrypted && !isEncrypted(record) && record.content) {
        await writeRaw({ ...base, ...(await encryptContent(record.content, key)) });
      } else if (!toEncrypted && isEncrypted(record)) {
        await writeRaw({ ...base, content: await decryptContent(record, key) });
      }
    }
  } catch {
    // Not converted: an unencrypted draft is encrypted the next time it is
    // read, and an encrypted one can no longer be read once the key is gone.
  }
}
