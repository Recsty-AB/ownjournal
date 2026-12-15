import type { DropboxCredentials } from '@/utils/cloudCredentialStorage';
import { dropboxSession, revokeDropboxToken } from '@/utils/dropboxAccount';
import { getEncryptionMode } from '@/utils/encryptionModeStorage';
import { openDB } from '@/utils/pwa';
import { journalPointer, journalScope, scopedKey } from '@/utils/userScope';

type Session = ReturnType<typeof dropboxSession>;
type Choice = 'switch' | 'move' | 'link';

export class DropboxAccountChange extends Error {
  constructor(
    readonly owner: string | null,
    readonly selected: string,
    readonly canMove: boolean,
    readonly select: (choice: Choice) => Promise<void>,
    readonly cancel: () => void,
    // A server-only mismatch warrants a warning without claiming local ownership.
    readonly mismatch: boolean,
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
  const { error } = await change.select('account_id').single();
  // A concurrent link or a lost response may have already saved this ID.
  // Never overwrite another selection to make a retry succeed.
  if (error && (await remoteOwner(user)) !== accountId) throw new Error('Cannot save Dropbox journal');
}

// A saved, verified token identifies this installation even if another device
// uses a different account. Seed the new-device hint without delaying restore
// or replacing another device's hint. Retry on the next restore after failure.
async function seedRemoteOwner(session: Session, id: string, pendingKey: string) {
  try {
    const owner = await remoteOwner(session.user);
    session.check();
    if (!owner) await remember(session.user, id, null);
    session.check();
    localStorage.removeItem(pendingKey);
  } catch { /* The local binding is authoritative for this journal. */ }
}

async function defaultOwner(user: string) {
  const db = await openDB(`JournalDB_${user}`);
  try {
    const record = await read(db.transaction('settings').objectStore('settings').get('dropboxOwner'));
    return record?.value ?? localStorage.getItem(`u:${user}:dropboxOwner`);
  } finally {
    db.close();
  }
}

export async function checkDropboxJournal(
  session: Session, credentials: DropboxCredentials, restoring: boolean,
  label: string, checkDestination: (key?: string) => Promise<void>,
  onBound: () => Promise<void>,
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
    session.check();
    const local = record?.value ?? localStorage.getItem(scopedKey('dropboxOwner')) ?? (session.slot || null);
    let remote = local || restoring ? null : await remoteOwner(session.user);
    const owner = local ?? remote;
    const mismatch = !!owner && owner !== id;
    session.check();
    const cancel = () => {
      if (!restoring) void revokeDropboxToken(credentials.accessToken);
      if (mismatch) sessionStorage.setItem('dropbox-choose-account', 'true');
    };

    const link = async () => {
      session.check();
      if (!restoring && !local && remote !== id) {
        await remember(session.user, id, remote);
        remote = id; // A credential save can fail and leave the dialog open.
      }
      session.check();
      // Confirmation may come after the original read connection was closed.
      const current = await openDB();
      try {
        session.check();
        await bind(current, id);
      } finally {
        current.close();
      }
      session.check();
      localStorage.setItem(scopedKey('dropboxOwner'), id);
      localStorage.setItem(scopedKey('dropboxLabel'), label);
      const pendingKey = scopedKey('dropboxPendingOwner');
      if (restoring && (!local || localStorage.getItem(pendingKey))) {
        localStorage.setItem(pendingKey, id);
        void seedRemoteOwner(session, id, pendingKey);
      }
      await onBound();
    };

    // A server hint cannot identify the local database. Even an empty
    // journal can have drafts or receive writes from another open tab.
    const onboarding = sessionStorage.getItem('onboarding-oauth-in-progress') === 'dropbox';
    if (!local && !restoring && (count || (cached?.value && !onboarding) ||
        pending?.value?.length || queue?.value?.length || snapshot?.value?.length || mismatch)) {
      throw new DropboxAccountChange(null, label, false, async choice => {
        if (choice !== 'link') throw new Error('Unbound journal');
        await link();
      }, cancel, mismatch);
    }
    if (local && mismatch) {
      const ownerLabel = localStorage.getItem(scopedKey('dropboxLabel'));
      throw new DropboxAccountChange(ownerLabel || local, label, count > 0, async choice => {
        if (choice === 'link') throw new Error('Journal already linked');
        await chooseJournal(session, credentials, label, choice, checkDestination);
      }, cancel, mismatch);
    }
    await link();
  } finally {
    db.close();
  }
}

async function chooseJournal(
  session: Session, credentials: DropboxCredentials, label: string, choice: 'switch' | 'move',
  checkDestination: (key?: string) => Promise<void>,
) {
  session.check();
  const { user } = session;
  const id = credentials.accountId;
  // The original journal retains its pre-upgrade database name.
  const slot = await defaultOwner(user) === id ? '' : id;
  const scope = journalScope(user, slot);
  const prefix = `u:${scope}:`;
  const previous = await remoteOwner(user);
  const target = await openDB(`JournalDB_${scope}`);
  try {
    session.check();
    // A browser can evict localStorage while retaining the encrypted DB.
    // In that case the source journal's mode cannot describe the target.
    const settings = target.transaction('settings').objectStore('settings');
    const cachedKey = await read(settings.get('cachedEncryptionKeyData'));
    const existingMode = localStorage.getItem(prefix + 'journalEncryptionMode') ??
      (cachedKey?.value ? 'e2e' : null);
    session.check();
    if (choice === 'move' && existingMode && existingMode !== getEncryptionMode()) {
      throw new Error('Different journal encryption modes');
    }
    await bind(target, id);
    const copy = choice === 'move' ? await prepareMove(target, session, checkDestination) : null;
    const mode = existingMode ?? getEncryptionMode();
    const updates = new Map([
      [prefix + 'dropboxOwner', id],
      [prefix + 'dropboxLabel', label],
      [prefix + 'preferred_primary_provider', 'Dropbox'],
      [prefix + 'journalEncryptionMode', mode],
    ]);
    // Never carry a password or a Simple token into an encrypted journal.
    if (mode === 'simple') {
      updates.set(prefix + 'dropbox_simple_credentials', JSON.stringify(credentials));
      const key = prefix + 'disabled_cloud_providers';
      const disabled: string[] = JSON.parse(localStorage.getItem(key) ?? '[]');
      updates.set(key, JSON.stringify(disabled.filter(name => name !== 'Dropbox')));
    }
    updates.set(scopedKey('dropboxGeneration'), crypto.randomUUID());
    updates.set(journalPointer(user), slot);

    session.check();
    if (previous !== id) await remember(user, id, previous);
    session.check();

    // Apply local keys last, with the pointer last of all. Keep the copy
    // transaction open so even a storage quota failure can still abort it.
    const originals = new Map<string, string | null>();
    const activate = () => {
      session.check();
      for (const [key, value] of updates) {
        originals.set(key, localStorage.getItem(key));
        localStorage.setItem(key, value);
      }
    };
    try {
      if (copy) await copy(activate);
      else activate();
    } catch (error) {
      for (const [key, original] of [...originals].reverse()) {
        if (localStorage.getItem(key) !== updates.get(key)) continue;
        if (original === null) localStorage.removeItem(key);
        else localStorage.setItem(key, original);
      }
      throw error;
    }
  } finally {
    target.close();
  }
}

// Only the user's entries travel. Never replay the old journal's writes,
// tombstones, snapshots, sync cursor or device identity against the new one.
async function prepareMove(target: IDBDatabase, session: Session, checkDestination: (key?: string) => Promise<void>) {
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
    const check = target.transaction(['settings', 'entries']);
    const [existing, ids] = await Promise.all([
      read(check.objectStore('settings').get('cachedEncryptionKeyData')),
      read(check.objectStore('entries').getAllKeys()),
    ]);
    const taken = new Set(ids);
    if (entries.some(entry => taken.has(entry.id))) throw new Error('Journal entry already exists');
    if (existing?.value && (!encrypted || existing.value !== key.value)) {
      throw new Error('Different journal encryption key');
    }

    return async (activate: () => void) => {
      const write = target.transaction(['settings', 'entries'], 'readwrite');
      const done = committed(write);
      const store = write.objectStore('entries');
      const settings = write.objectStore('settings');
      // Recheck the key under the write lock. add() also rejects an ID
      // concurrently created after the preflight, aborting the entire copy.
      const current = settings.get('cachedEncryptionKeyData');
      current.onsuccess = () => {
        if (current.result?.value !== existing?.value) {
          write.abort();
          return;
        }
        if (encrypted) {
          settings.put(key);
          if (salt) settings.put(salt);
          settings.put({ key: 'keyNeedsCloudUpload', value: true });
        }
        for (const entry of entries) store.add(entry);
        // IDB requests run in order. This callback runs after the last
        // successful insert and before the browser commits the transaction.
        settings.get('dropboxOwner').onsuccess = () => {
          try {
            activate();
          } catch {
            write.abort();
          }
        };
      };
      await done;
    };
  } finally {
    source.close();
  }
}
