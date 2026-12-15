import { currentJournal, getCurrentUserId, journalPointer, scopedKey } from './userScope';

// The owner survives Disconnect. The generation does not. Guard both sides of
// every await that can outlive a sign-out, reconnect or change in another tab.
export function dropboxSession() {
  const user = getCurrentUserId();
  if (!user) throw new Error('Dropbox requires a signed-in user');
  const slot = currentJournal();
  const key = scopedKey('dropboxGeneration');
  const generation = localStorage.getItem(key);

  function check() {
    if (getCurrentUserId() !== user || currentJournal() !== slot ||
        (localStorage.getItem(journalPointer(user)) ?? '') !== slot ||
        localStorage.getItem(key) !== generation) {
      throw new Error('Dropbox connection changed');
    }
  }

  check();
  return { user, slot, generation, check };
}

export function invalidateDropboxSession() {
  localStorage.setItem(scopedKey('dropboxGeneration'), crypto.randomUUID());
}

export function assertDropboxOwner(accountId?: string) {
  dropboxSession().check();
  if (!accountId || localStorage.getItem(scopedKey('dropboxOwner')) !== accountId) {
    throw new Error('Dropbox account does not match this journal');
  }
}

export async function verifyDropboxAccount(accessToken: string, expected?: string): Promise<string> {
  const response = await fetch('https://api.dropboxapi.com/2/users/get_current_account', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error('Dropbox account verification failed');
  const { account_id: id } = await response.json();
  if (typeof id !== 'string' || !id.trim() || (expected !== undefined && expected !== id)) {
    throw new Error('Dropbox account verification failed');
  }
  return id;
}
