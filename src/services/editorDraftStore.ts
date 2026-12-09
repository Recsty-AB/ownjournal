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
  /**
   * The entry's updatedAt (ms) when editing began, null for a new entry. If the
   * entry has changed since, the draft is not saved over it.
   */
  baseVersion: number | null;
  /**
   * A fingerprint of what the user had written in the entry when editing
   * began (see editableSignature), null for a new entry or when not known. A
   * newer version whose writing is unchanged (only a reflection or analysis
   * was added) is not a reason to keep the draft apart.
   */
  baseSignature: string | null;
  content: EditorDraftContent;
  savedAt: number;
}

interface StoredDraft {
  key: string;
  kind: DraftKind;
  entryId: string | null;
  baseVersion?: number | null;
  savedAt: number;
  /** Encrypted journal: base64 ciphertext and iv of the payload. Otherwise the payload itself. */
  ciphertext?: string;
  iv?: string;
  content?: EditorDraftContent;
  baseSignature?: string | null;
}

interface DraftPayload {
  content: EditorDraftContent;
  baseSignature: string | null;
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

const allKeysRange = () => IDBKeyRange.bound(KEY_PREFIX, `${KEY_PREFIX}\uffff`);

async function readAllRaw(): Promise<StoredDraft[]> {
  return (await withStore<StoredDraft[]>('readonly', (s) => s.getAll(allKeysRange()))) || [];
}

const writeRaw = (record: StoredDraft) => withStore('readwrite', (s) => s.put(record));

async function encryptPayload(payload: DraftPayload, key: CryptoKey) {
  const { encrypted, iv } = await encryptData(JSON.stringify(payload), key);
  return { ciphertext: arrayBufferToBase64(encrypted), iv: arrayBufferToBase64(iv) };
}

async function decryptPayload(record: StoredDraft, key: CryptoKey): Promise<DraftPayload> {
  const text = await decryptData(base64ToArrayBuffer(record.ciphertext!), key, base64ToArrayBuffer(record.iv!));
  const parsed = JSON.parse(text);
  // Drafts written before the fingerprint was kept hold the content alone.
  return parsed && typeof parsed.content === 'object' && parsed.content !== null
    ? { content: parsed.content, baseSignature: parsed.baseSignature ?? null }
    : { content: parsed, baseSignature: null };
}

const plainPayload = (record: StoredDraft): DraftPayload => ({
  content: record.content!,
  baseSignature: record.baseSignature ?? null,
});

const isEncrypted = (record: StoredDraft) => typeof record.ciphertext === 'string' && typeof record.iv === 'string';

/**
 * Stores the draft for one editor. Returns false when nothing was stored:
 * no signed-in user, or an encrypted journal without its key.
 */
export async function saveEditorDraft(
  kind: DraftKind,
  entryId: string | null,
  baseVersion: number | null,
  content: EditorDraftContent,
  key: CryptoKey | null,
  e2e: boolean,
  baseSignature: string | null = null,
): Promise<boolean> {
  // Never stored unencrypted in an encrypted journal, and never outside the
  // signed-in user's own database.
  const userId = getCurrentUserId();
  if ((e2e && !key) || !userId) return false;
  try {
    const base = { key: editorDraftKey(kind, entryId), kind, entryId, baseVersion, savedAt: Date.now() };
    const payload: DraftPayload = { content, baseSignature };
    const record = e2e ? { ...base, ...(await encryptPayload(payload, key!)) } : { ...base, ...payload };
    // Signed out (or switched user) while encrypting: not written anywhere.
    if (getCurrentUserId() !== userId) return false;
    await writeRaw(record);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads one stored record. Undefined when it cannot be read with this key; it
 * is then left alone rather than deleted, in case the key comes back.
 */
async function readRecord(record: StoredDraft, key: CryptoKey | null, e2e: boolean): Promise<EditorDraft | undefined> {
  try {
    let payload: DraftPayload;
    if (isEncrypted(record)) {
      if (!key) return undefined;
      payload = await decryptPayload(record, key);
    } else {
      payload = plainPayload(record);
      // Left in the clear from before the journal was encrypted: encrypted
      // where it lies now that the key is there.
      if (e2e && key && payload.content) {
        await writeRaw({ ...recordBase(record), ...(await encryptPayload(payload, key)) });
      }
    }
    const { content, baseSignature } = payload;
    if (!content || typeof content.body !== 'string') return undefined;
    return {
      kind: record.kind,
      entryId: record.entryId,
      baseVersion: record.baseVersion ?? null,
      baseSignature,
      content,
      savedAt: record.savedAt,
    };
  } catch {
    return undefined;
  }
}

const recordBase = (record: StoredDraft) => ({
  key: record.key,
  kind: record.kind,
  entryId: record.entryId,
  baseVersion: record.baseVersion ?? null,
  savedAt: record.savedAt,
});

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
    const draft = await readRecord(record, key, e2e);
    if (draft) drafts.push(draft);
  }
  return drafts.sort((a, b) => b.savedAt - a.savedAt);
}

/**
 * The draft of one editor. Null when there is none (or it cannot be read with
 * this key); 'locked' when an encrypted journal's key is not there yet.
 */
export async function loadEditorDraft(
  kind: DraftKind,
  entryId: string | null,
  key: CryptoKey | null,
  e2e: boolean,
): Promise<EditorDraft | null | 'locked'> {
  if (!getCurrentUserId()) return 'locked';
  let record: StoredDraft | undefined;
  try {
    record = await withStore<StoredDraft | undefined>('readonly', (s) => s.get(editorDraftKey(kind, entryId)));
  } catch {
    return null;
  }
  if (!record) return null;
  if (e2e && !key) return 'locked';
  return (await readRecord(record, key, e2e)) ?? null;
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
      const base = recordBase(record);
      if (toEncrypted && !isEncrypted(record) && record.content) {
        await writeRaw({ ...base, ...(await encryptPayload(plainPayload(record), key)) });
      } else if (!toEncrypted && isEncrypted(record)) {
        await writeRaw({ ...base, ...(await decryptPayload(record, key)) });
      }
    }
  } catch {
    // Not converted: an unencrypted draft is encrypted the next time it is
    // read, and an encrypted one can no longer be read once the key is gone.
  }
}

/**
 * Follows the journal when its key is replaced (the cloud's key adopted in
 * place of this device's): drafts encrypted with the old key are encrypted
 * again with the new one, like the entries.
 */
export async function reEncryptEditorDrafts(oldKey: CryptoKey, newKey: CryptoKey): Promise<void> {
  let records: StoredDraft[];
  try {
    records = await readAllRaw();
  } catch {
    return;
  }
  for (const record of records) {
    if (!isEncrypted(record)) continue;
    try {
      const payload = await decryptPayload(record, oldKey);
      await writeRaw({ ...recordBase(record), ...(await encryptPayload(payload, newKey)) });
    } catch {
      // Not readable with the old key either: left as it is.
    }
  }
}
