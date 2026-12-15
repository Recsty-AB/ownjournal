import type { DropboxCredentials } from '@/utils/cloudCredentialStorage';
import { dropboxSession, invalidateDropboxSession } from '@/utils/dropboxAccount';
import { getEncryptionMode } from '@/utils/encryptionModeStorage';
import { openDB } from '@/utils/pwa';
import { journalPointer, journalScope, scopedKey } from '@/utils/userScope';

type Session = ReturnType<typeof dropboxSession>;
type Choice = 'switch' | 'move';

export class DropboxAccountChange extends Error {
  constructor(
    readonly owner: string | null,
    readonly selected: string,
    readonly canMove: boolean,
    readonly select: (choice: Choice) => Promise<void>,
  ) {
    super('Choose a Dropbox journal');
  }
}

function read<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('Journal transaction aborted'));
  });
}

// Keep the binding alongside the data, even if localStorage gets cleared.
// add (not put) makes competing first connections mutually exclusive.
async function bind(db: IDBDatabase, accountId: string) {
  const tx = db.transaction('settings', 'readwrite');
  const done = committed(tx);
  const settings = tx.objectStore('settings');
  const request = settings.get('dropboxOwner');
  request.onsuccess = () => {
    if (!request.result) settings.add({ key: 'dropboxOwner', value: accountId });
    else if (request.result.value !== accountId) tx.abort();
  };
  await done;
}

async function remoteOwner(user: string) {
  const { supabase } = await import('@/integrations/supabase/client');
  const { data, error } = await supabase.from('dropbox_journals')
    .select('account_id').eq('user_id', user).maybeSingle();
  if (error) throw new Error('Cannot check Dropbox journal');
  return data?.account_id ?? null;
}

async function remember(user: string, accountId: string, previous: string | null) {
  const { supabase } = await import('@/integrations/supabase/client');
  const journals = supabase.from('dropbox_journals');
  const change = previous === null
    ? journals.insert({ user_id: user, account_id: accountId })
    : journals.update({ account_id: accountId }).eq('user_id', user).eq('account_id', previous);
  // A concurrent first login or selection must start again with the new owner.
  const { error } = await change.select('account_id').single();
  if (error) throw new Error('Cannot save Dropbox journal');
}

export async function checkDropboxJournal(
  session: Session, credentials: DropboxCredentials, restoring: boolean,
  checkDestination: (key?: string) => Promise<void>,
) {
  session.check();
  const id = credentials.accountId;
  const db = await openDB();
  try {
    const tx = db.transaction(['settings', 'entries']);
    const settings = tx.objectStore('settings');
    const [record, count, cached, pending, queue, snapshot] = await Promise.all([
      read(settings.get('dropboxOwner')), read(tx.objectStore('entries').count()),
      read(settings.get('cachedEncryptionKeyData')), read(settings.get('pendingOperations')),
      read(settings.get('uploadQueue')), read(settings.get('cachedEntrySnapshot')),
    ]);
    const local = record?.value ?? localStorage.getItem(scopedKey('dropboxOwner')) ?? (session.slot || null);
    const remote = local ? null : await remoteOwner(session.user);
    const owner = local ?? remote;
    const unclaimed = !local && !restoring &&
      (count || (!remote && cached?.value) || pending?.value?.length || queue?.value?.length || snapshot?.value?.length);
    session.check();
    if ((owner && owner !== id) || unclaimed) {
      throw new DropboxAccountChange(owner === id ? null : owner, id, count > 0, choice =>
        chooseJournal(session, credentials, choice, checkDestination));
    }
    if (!owner) await remember(session.user, id, null);
    session.check();
    await bind(db, id);
    session.check();
    localStorage.setItem(scopedKey('dropboxOwner'), id);
  } finally {
    db.close();
  }
}

async function chooseJournal(
  session: Session, credentials: DropboxCredentials, choice: Choice,
  checkDestination: (key?: string) => Promise<void>,
) {
  session.check();
  const { user } = session;
  const id = credentials.accountId;
  // The original journal retains its pre-upgrade database name.
  const slot = localStorage.getItem(`u:${user}:dropboxOwner`) === id ? '' : id;
  const scope = journalScope(user, slot);
  const prefix = `u:${scope}:`;
  const previous = await remoteOwner(user);
  const target = await openDB(`JournalDB_${scope}`);
  try {
    session.check();
    const existingMode = localStorage.getItem(prefix + 'journalEncryptionMode');
    if (choice === 'move' && existingMode && existingMode !== getEncryptionMode()) {
      throw new Error('Different journal encryption modes');
    }
    await bind(target, id);
    if (choice === 'move') {
      await moveEntries(target, session, checkDestination);
    }
    session.check();
    if (previous !== id) await remember(user, id, previous);
    session.check();
    localStorage.setItem(prefix + 'dropboxOwner', id);
    const mode = existingMode ?? getEncryptionMode();
    localStorage.setItem(prefix + 'preferred_primary_provider', 'Dropbox');
    localStorage.setItem(prefix + 'journalEncryptionMode', mode);
    // Never carry a password, token encrypted with the old key or a Simple
    // fallback into a different E2E journal. Reauthorize there after reload.
    if (mode === 'simple') {
      localStorage.setItem(prefix + 'dropbox_simple_credentials', JSON.stringify(credentials));
      const key = prefix + 'disabled_cloud_providers';
      const disabled: string[] = JSON.parse(localStorage.getItem(key) ?? '[]');
      localStorage.setItem(key, JSON.stringify(disabled.filter(name => name !== 'Dropbox')));
    }
    invalidateDropboxSession();
    localStorage.setItem(journalPointer(user), slot);
  } finally {
    target.close();
  }
}

// Only the user's entries travel. Never replay the old journal's writes,
// tombstones, snapshots, sync cursor or device identity against the new one.
async function moveEntries(target: IDBDatabase, session: Session, checkDestination: (key?: string) => Promise<void>) {
  const source = await openDB();
  try {
    const tx = source.transaction(['settings', 'entries']);
    const [entries, key, salt] = await Promise.all([
      read(tx.objectStore('entries').getAll()),
      read(tx.objectStore('settings').get('cachedEncryptionKeyData')),
      read(tx.objectStore('settings').get('localKeySalt')),
    ]);
    const encrypted = getEncryptionMode() === 'e2e';
    if (!entries.length || entries.some(entry => !!entry.iv !== encrypted) || (encrypted && !key?.value)) {
      throw new Error('Cannot move a locked or incomplete journal');
    }
    await checkDestination(encrypted ? key.value : undefined);
    session.check();
    const write = target.transaction(['settings', 'entries'], 'readwrite');
    const done = committed(write);
    const store = write.objectStore('entries');
    const settings = write.objectStore('settings');
    const existing = settings.get('cachedEncryptionKeyData');
    existing.onsuccess = () => {
      if (existing.result?.value && (!encrypted || existing.result.value !== key.value)) {
        write.abort();
        return;
      }
      if (encrypted) {
        settings.put(key);
        if (salt) settings.put(salt);
        settings.put({ key: 'keyNeedsCloudUpload', value: true });
      }
      for (const entry of entries) store.add(entry);
    };
    await done;
  } finally {
    source.close();
  }
}
