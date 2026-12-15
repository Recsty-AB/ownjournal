import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DropboxService, restoreDropbox } from '../dropboxService';
import { loadEditorDraft, saveEditorDraft } from '../editorDraftStore';
import { DropboxAccountChange } from '../dropboxJournal';
import { setCurrentUserId, scopedKey, userScopedDBName, journalPointer, currentJournal, journalScope } from '@/utils/userScope';
import { SimpleModeCredentialStorage as simple } from '@/utils/simpleModeCredentialStorage';
import { CloudCredentialStorage as encrypted, type DropboxCredentials } from '@/utils/cloudCredentialStorage';
import { openDB, getFromIndexedDB, saveToIndexedDB } from '@/utils/pwa';
import { dropboxSession } from '@/utils/dropboxAccount';
import { retrievePassword, storePassword } from '@/utils/passwordStorage';
import { setEncryptionMode } from '@/utils/encryptionModeStorage';
import { arrayBufferToBase64, encryptData, generateMasterKey } from '@/utils/encryption';
import { validateTokenResponse } from '@/utils/oauth';

const A = 'dbid:one';
const B = 'dbid:two';
const remote = vi.hoisted(() => ({
  id: null as string | null, offline: false, failWrite: false, writes: [] as string[][],
}));
vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    from: () => {
      let next: string | null = null;
      let expected: string | null = null;
      return {
        select() { return this; },
        eq(key: string, value: string) { if (key === 'account_id') expected = value; return this; },
        insert(row: { account_id: string }) { remote.writes.push(Object.keys(row).sort()); next = row.account_id; return this; },
        update(row: { account_id: string }) { remote.writes.push(Object.keys(row).sort()); next = row.account_id; return this; },
        maybeSingle: async () => ({ data: remote.id && { account_id: remote.id }, error: remote.offline }),
        single: async () => {
          if (remote.id !== expected || remote.offline || remote.failWrite) return { error: true };
          remote.id = next;
          return { error: false };
        },
      };
    },
  },
}));
vi.mock('@/config/oauth', () => ({
  oauthConfig: { dropbox: {} }, isDropboxConfigured: () => true,
}));
vi.mock('@/utils/cloudRetry', () => ({
  retryWithBackoff: (operation: () => Promise<Response>) => operation(),
  sanitizeFileName: (name: string) => name,
}));

function credentials(accountId?: string): DropboxCredentials {
  return {
    provider: 'dropbox', accountId, accessToken: crypto.randomUUID(),
    refreshToken: crypto.randomUUID(), expiresAt: Date.now() + 3600000,
  };
}

let identity: string;
const api = vi.fn(async (url: string) => {
  if (url.endsWith('get_current_account')) {
    return Response.json({ account_id: identity, email: 'shared@example.invalid' });
  }
  if (url.endsWith('/oauth2/token')) {
    return Response.json({ access_token: crypto.randomUUID(), expires_in: 3600 });
  }
  if (url.endsWith('/files/download')) return new Response('not_found', { status: 409 });
  return Response.json({});
});

function reload() {
  setCurrentUserId(null);
  setCurrentUserId('journal-user');
}

async function authorize(id: string) {
  identity = id;
  const service = new DropboxService();
  await service.connect(credentials(id), null, false);
  return service;
}

async function mismatch(id: string) {
  const change = await authorize(id).catch(error => error);
  expect(change).toBeInstanceOf(DropboxAccountChange);
  expect(change.selected).toBe(id);
  return change as DropboxAccountChange;
}

describe('Dropbox accounts sharing an email', () => {
  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('fetch', api);
    localStorage.clear();
    api.mockClear();
    sessionStorage.clear();
    remote.failWrite = false;
    remote.writes.length = 0;
    remote.id = null;
    remote.offline = false;
    identity = A;
    reload();
  });
  afterEach(() => {
    setCurrentUserId(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retains the OAuth ID and refuses a successful response for another account', async () => {
    const tokens = validateTokenResponse({
      account_id: A, access_token: crypto.randomUUID(), refresh_token: crypto.randomUUID(), expires_in: 3600,
    });
    expect(tokens.account_id).toBe(A);
    identity = B;
    const service = new DropboxService();
    await expect(service.connect(credentials(A))).rejects.toThrow();
    expect(service.isConnected).toBe(false);
    expect(remote.id).toBeNull();
    expect(simple.hasDropboxCredentials()).toBe(false);
  });

  it('backfills a legacy Simple token once, then reconnects the same journal after Disconnect', async () => {
    localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify(credentials()));
    await saveToIndexedDB('entries', { id: 'a' });
    const [first, second] = await Promise.all([restoreDropbox(), restoreDropbox()]);
    expect(first === second).toBe(true);
    expect(api).toHaveBeenCalledTimes(1);
    expect(simple.loadDropboxCredentials().accountId).toBe(A);
    await first.disconnect();
    expect(simple.hasDropboxCredentials()).toBe(false);
    reload();
    expect((await authorize(A)).accountId).toBe(A);
    expect(await getFromIndexedDB('entries', 'a')).toBeDefined();
    expect(() => simple.saveDropboxCredentials(credentials(B))).toThrow();
    expect(simple.loadDropboxCredentials().accountId).toBe(A);
  });

  it('migrates the verified Simple fallback into E2E and prevents a mismatched encrypted save', async () => {
    setEncryptionMode('e2e');
    const master = await generateMasterKey();
    localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify(credentials()));
    await restoreDropbox(master);
    expect(simple.hasDropboxCredentials()).toBe(false);
    await expect(encrypted.saveCredentials(credentials(B), master)).rejects.toThrow();
    const restored = await encrypted.loadCredentials<DropboxCredentials>('dropbox', master);
    expect(restored.accountId).toBe(A);
    identity = B;
    await expect(new DropboxService().connect(restored, master)).rejects.toThrow();
  });

  it('backfills an expired legacy E2E token without downgrading it to Simple', async () => {
    setEncryptionMode('e2e');
    const master = await generateMasterKey();
    const legacy = { ...credentials(), expiresAt: 0 };
    const { encrypted: data, iv } = await encryptData(JSON.stringify(legacy), master);
    localStorage.setItem(scopedKey('cloud_credentials_dropbox_encrypted'), JSON.stringify({
      data: arrayBufferToBase64(data), iv: arrayBufferToBase64(iv),
    }));
    expect((await restoreDropbox(master)).accountId).toBe(A);
    const saved = await encrypted.loadCredentials<DropboxCredentials>('dropbox', master);
    expect(saved.accountId).toBe(A);
    expect(saved.expiresAt).toBeGreaterThan(Date.now());
    expect(simple.hasDropboxCredentials()).toBe(false);
    expect(api.mock.calls.filter(([url]) => url.endsWith('get_current_account'))).toHaveLength(1);
  });

  it('does not revoke a stored authorization on cancelling a restore mismatch', async () => {
    localStorage.setItem(scopedKey('dropboxOwner'), A);
    localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify(credentials(B)));
    identity = B;
    const change = await restoreDropbox().catch(error => error);
    expect(change).toBeInstanceOf(DropboxAccountChange);
    expect(change.owner).toBe(A);
    change.cancel();
    expect(api.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['get_current_account']);
    expect(simple.loadDropboxCredentials().accountId).toBe(B);
    expect(localStorage.getItem(scopedKey('dropboxOwner'))).toBe(A);
  });

  it('reports an unreadable encrypted credential instead of treating it as missing', async () => {
    setEncryptionMode('e2e');
    await new DropboxService().connect(credentials(A), await generateMasterKey(), false);
    await expect(restoreDropbox(await generateMasterKey())).rejects.toThrow('Cannot unlock');
    expect(encrypted.hasCredentials('dropbox')).toBe(true);
    expect(simple.hasDropboxCredentials()).toBe(false);
  });

  it('rejects an oversized Dropbox ID before binding or saving credentials', async () => {
    await expect(authorize('a'.repeat(129))).rejects.toThrow('verification failed');
    expect(remote.writes).toEqual([]);
    expect(simple.hasDropboxCredentials()).toBe(false);
  });

  it('does not auto-register a mismatched Simple fallback in E2E mode', async () => {
    const { connectionStateManager: manager } = await import('../connectionStateManager');
    localStorage.setItem(scopedKey('disabled_cloud_providers'), JSON.stringify(['iCloud', 'Google Drive', 'Nextcloud']));
    localStorage.setItem(scopedKey('dropboxOwner'), A);
    localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify(credentials(B)));
    setEncryptionMode('e2e');
    identity = B;
    const notify = vi.fn();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const key = await generateMasterKey();
    window.addEventListener('dropbox-restore-failed', notify);
    try {
      await manager.ensureConnections(key);
      expect(notify).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      await manager.ensureConnections(key);
      await manager.ensureConnections(key);
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener('dropbox-restore-failed', notify);
    }
    expect(api).toHaveBeenCalledTimes(3);
    expect(manager.getProvider('Dropbox')).toBeNull();
    expect(encrypted.hasCredentials('dropbox')).toBe(false);
    expect(localStorage.getItem(scopedKey('dropboxOwner'))).toBe(A);
  });

  it('blocks a stale tab even when the same account reconnects before refresh completes', async () => {
    const stale = await authorize(A);
    const active = await authorize(A);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    let release: (response: Response) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const refresh = stale.listFiles('');
    await active.disconnect();
    await authorize(A);
    const replacement = simple.loadDropboxCredentials();
    release(Response.json({ access_token: crypto.randomUUID(), expires_in: 3600 }));
    await expect(refresh).rejects.toThrow('Dropbox connection changed');
    expect(simple.loadDropboxCredentials().accessToken === replacement.accessToken).toBe(true);
  });

  it('stops before any file access and keeps journals, pending writes, snapshots and keys isolated both ways', async () => {
    const first = await authorize(A);
    const original = userScopedDBName('JournalDB');
    const settings = ['cachedEntrySnapshot', 'cachedEncryptionKeyData', 'pendingOperations', 'uploadQueue'];
    for (const key of settings) await saveToIndexedDB('settings', { key, value: 'a' });
    await saveToIndexedDB('entries', { id: 'only-a' });
    await first.disconnect();
    api.mockClear();
    const change = await mismatch(B);
    expect(change.owner).toBe(A);
    expect(simple.hasDropboxCredentials()).toBe(false);
    expect(api).toHaveBeenCalledTimes(1);
    expect(remote.id).toBe(A);
    await change.select('switch');
    expect(remote.id).toBe(B);
    expect(userScopedDBName('JournalDB')).toBe(original); // open tab stays pinned
    reload();
    expect(userScopedDBName('JournalDB')).not.toBe(original);
    expect(simple.loadDropboxCredentials().accountId).toBe(B);
    expect(await getFromIndexedDB('entries', 'only-a')).toBeUndefined();
    for (const key of settings) expect(await getFromIndexedDB('settings', key)).toBeUndefined();
    await saveToIndexedDB('entries', { id: 'only-b' });
    await (await mismatch(A)).select('switch');
    reload();
    expect(userScopedDBName('JournalDB')).toBe(original);
    expect(await getFromIndexedDB('entries', 'only-a')).toBeDefined();
    expect(await getFromIndexedDB('entries', 'only-b')).toBeUndefined();
    expect((await getFromIndexedDB('settings', 'pendingOperations')).value).toBe('a');
  });

  it('checks ownership on a fresh device and fails closed if the lookup fails', async () => {
    await authorize(A);
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    reload();
    remote.offline = true;
    await expect(authorize(B)).rejects.toThrow('Cannot check');
    remote.offline = false;
    const change = await mismatch(B);
    expect(change.owner).toBeNull();
    change.cancel();
    expect(remote.id).toBe(A);
    expect(simple.hasDropboxCredentials()).toBe(false);
    expect(sessionStorage.getItem('dropbox-choose-account')).toBe('true');
  });

  it('links an apparently empty journal in place when only the server names another account', async () => {
    remote.id = A;
    const draft = { title: 'Draft', body: 'Unsaved', tags: [] };
    await saveEditorDraft('journal', null, null, draft, null, false);
    const original = userScopedDBName('JournalDB');
    const change = await mismatch(B);
    expect(change.owner).toBeNull();
    await expect(change.select('switch')).rejects.toThrow('Unbound journal');
    await expect(change.select('move')).rejects.toThrow('Unbound journal');
    expect(remote.id).toBe(A);
    await change.select('link');
    // A tab open before the decision still writes to the original database.
    await saveToIndexedDB('entries', { id: 'later' });
    reload();
    expect(userScopedDBName('JournalDB')).toBe(original);
    expect(await loadEditorDraft('journal', null, null, false)).toMatchObject({ content: draft });
    expect(await getFromIndexedDB('entries', 'later')).toBeDefined();
    expect(remote.id).toBe(B);
    expect(simple.loadDropboxCredentials().accountId).toBe(B);
  });

  it('keeps the link prompt when onboarding finds existing entries', async () => {
    sessionStorage.setItem('onboarding-oauth-in-progress', 'dropbox');
    await saveToIndexedDB('entries', { id: 'existing' });
    const change = await mismatch(B);
    expect(change.owner).toBeNull();
    expect(simple.hasDropboxCredentials()).toBe(false);
    expect(remote.writes).toEqual([]);
  });

  it.each([null, A])('retries Link after a credential save failure with prior server owner %s', async previous => {
    remote.id = previous;
    await saveToIndexedDB('entries', { id: 'existing' });
    const change = await mismatch(B);
    vi.spyOn(simple, 'saveDropboxCredentials').mockImplementationOnce(() => { throw new Error('Storage full'); });
    await expect(change.select('link')).rejects.toThrow('Storage full');
    expect(remote.id).toBe(B);
    await change.select('link');
    expect(simple.loadDropboxCredentials().accountId).toBe(B);
    expect(remote.writes).toHaveLength(1);
  });

  it('accepts a concurrent link to the same account but never overwrites a different selection', async () => {
    await saveToIndexedDB('entries', { id: 'existing' });
    const change = await mismatch(B);
    remote.id = A;
    await expect(change.select('link')).rejects.toThrow('Cannot save');
    expect(simple.hasDropboxCredentials()).toBe(false);
    expect(remote.id).toBe(A);
    remote.id = B;
    await change.select('link');
    expect(simple.loadDropboxCredentials().accountId).toBe(B);
  });

  it('moves local entries only by choice, without replaying old deletes or queued writes', async () => {
    await (await authorize(A)).disconnect();
    await saveToIndexedDB('entries', { id: 'a' });
    await saveToIndexedDB('settings', { key: 'pendingOperations', value: ['delete'] });
    await saveToIndexedDB('settings', { key: 'uploadQueue', value: ['stale'] });
    await (await mismatch(B)).select('move');
    reload();
    expect((await authorize(B)).accountId).toBe(B);
    expect(await getFromIndexedDB('entries', 'a')).toBeDefined();
    expect(await getFromIndexedDB('settings', 'pendingOperations')).toBeUndefined();
    expect(await getFromIndexedDB('settings', 'uploadQueue')).toBeUndefined();
  });

  it('does not overwrite a different destination encryption key during Move', async () => {
    await (await authorize(A)).disconnect();
    await saveToIndexedDB('entries', { id: 'a' });
    const change = await mismatch(B);
    api.mockResolvedValueOnce(Response.json({ encryptedKey: 'different' }));
    await expect(change.select('move')).rejects.toThrow('Different journal encryption key');
    reload();
    expect(remote.id).toBe(A);
    expect(await getFromIndexedDB('entries', 'a')).toBeDefined();
    expect(simple.hasDropboxCredentials()).toBe(false);
  });

  it('requires a decision for an unbound local journal with no legacy token', async () => {
    await saveToIndexedDB('entries', { id: 'legacy' });
    expect((await mismatch(B)).owner).toBeNull();
    expect(remote.id).toBeNull();
  });

  it('rejects a stale tab refresh after Disconnect and a switch', async () => {
    const stale = await authorize(A);
    const active = await authorize(A);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    let release: (response: Response) => void;
    api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const refresh = stale.listFiles('');
    await active.disconnect();
    await (await mismatch(B)).select('switch');
    release(Response.json({ access_token: crypto.randomUUID(), expires_in: 3600 }));
    await expect(refresh).rejects.toThrow('Dropbox connection changed');
    expect(simple.hasDropboxCredentials()).toBe(false);
    reload();
    expect(simple.loadDropboxCredentials().accountId).toBe(B);
  });

  it('checks the actual refreshed identity even when the response omits account_id', async () => {
    const service = await authorize(A);
    const saved = simple.loadDropboxCredentials();
    identity = B;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    await expect(service.listFiles('')).rejects.toThrow('verification failed');
    expect(simple.loadDropboxCredentials().accessToken === saved.accessToken).toBe(true);
  });

  it('uses the saved token on the second upgrading device without replacing the first device’s hint', async () => {
    remote.id = A;
    identity = B;
    localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify(credentials()));
    await saveToIndexedDB('entries', { id: 'b' });
    expect((await restoreDropbox()).accountId).toBe(B);
    expect(localStorage.getItem(scopedKey('dropboxOwner'))).toBe(B);
    expect(await getFromIndexedDB('entries', 'b')).toBeDefined();
    expect(remote.id).toBe(A);
    expect((await mismatch(A)).owner).toBe(B);
  });

  it('keeps syncing on upgrade without the table and retries seeding the hint on restore', async () => {
    remote.offline = true;
    localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify(credentials()));
    expect((await restoreDropbox()).accountId).toBe(A);
    expect(remote.id).toBeNull();
    remote.offline = false;
    reload();
    await restoreDropbox();
    await vi.waitFor(() => expect(remote.id).toBe(A));
  });

  it.each(['simple', 'e2e', 'empty encrypted', 'expired token'])('links an unbound %s journal in place', async scenario => {
    const e2e = scenario === 'e2e' || scenario === 'empty encrypted';
    const key = e2e ? await generateMasterKey() : null;
    if (e2e) {
      setEncryptionMode('e2e');
      await saveToIndexedDB('settings', { key: 'cachedEncryptionKeyData', value: 'wrapped' });
    }
    if (scenario !== 'empty encrypted') await saveToIndexedDB('entries', { id: 'local' });
    if (scenario === 'expired token') {
      localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify({ ...credentials(), expiresAt: 0 }));
      api.mockResolvedValueOnce(new Response(null, { status: 400 }));
      await expect(restoreDropbox()).rejects.toThrow();
    }
    const original = userScopedDBName('JournalDB');
    localStorage.setItem(scopedKey('preferred_primary_provider'), 'Google Drive');
    localStorage.setItem(scopedKey('ownjournal_name'), 'Local journal');
    const service = new DropboxService();
    const prompt = await service.connect(credentials(A), key, false).catch(error => error);
    expect(prompt).toBeInstanceOf(DropboxAccountChange);
    expect(prompt.owner).toBeNull();
    expect(prompt.canMove).toBe(false);
    await expect(prompt.select('switch')).rejects.toThrow();
    await expect(prompt.select('move')).rejects.toThrow();
    expect(service.isConnected).toBe(false);
    await prompt.select('link');
    expect(service.isConnected).toBe(true);
    expect(service.accountId).toBe(A);
    expect(remote.id).toBe(A);
    expect(userScopedDBName('JournalDB')).toBe(original);
    expect(localStorage.getItem(scopedKey('preferred_primary_provider'))).toBe('Google Drive');
    expect(localStorage.getItem(scopedKey('ownjournal_name'))).toBe('Local journal');
    if (scenario !== 'empty encrypted') expect(await getFromIndexedDB('entries', 'local')).toBeDefined();
    expect(simple.hasDropboxCredentials()).toBe(!e2e);
    expect(encrypted.hasCredentials('dropbox')).toBe(e2e);
  });

  it('does not interrupt new encrypted onboarding with an empty journal', async () => {
    sessionStorage.setItem('onboarding-oauth-in-progress', 'dropbox');
    setEncryptionMode('e2e');
    await saveToIndexedDB('settings', { key: 'cachedEncryptionKeyData', value: 'wrapped' });
    const service = await authorize(A);
    expect(simple.hasDropboxCredentials()).toBe(false);
    expect(encrypted.hasCredentials('dropbox')).toBe(false);
    await service.persist(await generateMasterKey());
    expect(encrypted.hasCredentials('dropbox')).toBe(true);
  });

  it('returns to the original database after localStorage eviction', async () => {
    await authorize(A);
    await saveToIndexedDB('entries', { id: 'only-a' });
    localStorage.clear();
    reload();
    await (await mismatch(B)).select('switch');
    reload();
    await (await mismatch(A)).select('switch');
    reload();
    expect(currentJournal()).toBe('');
    expect(await getFromIndexedDB('entries', 'only-a')).toBeDefined();
  });

  it('recovers the original encrypted mode from IndexedDB after localStorage eviction', async () => {
    setEncryptionMode('e2e');
    await new DropboxService().connect(credentials(A), await generateMasterKey(), false);
    await saveToIndexedDB('settings', { key: 'cachedEncryptionKeyData', value: 'wrapped' });
    localStorage.clear();
    reload();
    await (await mismatch(B)).select('switch');
    reload();
    expect(simple.hasDropboxCredentials()).toBe(true);
    await (await mismatch(A)).select('switch');
    reload();
    expect(currentJournal()).toBe('');
    expect(localStorage.getItem(scopedKey('journalEncryptionMode'))).toBe('e2e');
    expect(simple.hasDropboxCredentials()).toBe(false);
  });

  it('keeps a failed Move out of B even after Switch, then retries cleanly', async () => {
    await authorize(A);
    await saveToIndexedDB('entries', { id: 'only-a' });
    const change = await mismatch(B);
    remote.failWrite = true;
    await expect(change.select('move')).rejects.toThrow('Cannot save');
    remote.failWrite = false;
    await change.select('switch');
    reload();
    expect(await getFromIndexedDB('entries', 'only-a')).toBeUndefined();
    await (await mismatch(A)).select('switch');
    reload();
    await (await mismatch(B)).select('move');
    reload();
    expect(await getFromIndexedDB('entries', 'only-a')).toBeDefined();
  });

  it('aborts the copy if writing the final local pointer fails, then allows a retry', async () => {
    await authorize(A);
    await saveToIndexedDB('entries', { id: 'only-a' });
    const change = await mismatch(B);
    const set = localStorage.setItem.bind(localStorage);
    const fail = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === journalPointer('journal-user')) throw new Error('Storage full');
      set(key, value);
    });
    await expect(change.select('move')).rejects.toThrow();
    fail.mockRestore();
    expect(remote.id).toBe(B);
    expect(currentJournal()).toBe('');
    await change.select('move');
    reload();
    expect(await getFromIndexedDB('entries', 'only-a')).toBeDefined();
  });

  it('rejects a conflicting destination ID before updating the hint', async () => {
    await authorize(A);
    await saveToIndexedDB('entries', { id: 'shared' });
    await (await mismatch(B)).select('switch');
    reload();
    await saveToIndexedDB('entries', { id: 'shared' });
    await (await mismatch(A)).select('switch');
    reload();
    await expect((await mismatch(B)).select('move')).rejects.toThrow('already exists');
    expect(remote.id).toBe(A);
  });

  it('prevents a Simple move or credential write into an encrypted journal', async () => {
    await authorize(A);
    await saveToIndexedDB('entries', { id: 'a' });
    localStorage.setItem(`u:${journalScope('journal-user', B)}:journalEncryptionMode`, 'e2e');
    const change = await mismatch(B);
    await expect(change.select('move')).rejects.toThrow('Different journal encryption modes');
    await change.select('switch');
    reload();
    expect(simple.hasDropboxCredentials()).toBe(false);
    expect(await getFromIndexedDB('entries', 'a')).toBeUndefined();
  });

  it('never overwrites an existing destination owner', async () => {
    await authorize(A);
    const db = await openDB(`JournalDB_${journalScope('journal-user', B)}`);
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ key: 'dropboxOwner', value: 'other' });
    db.close();
    await expect((await mismatch(B)).select('switch')).rejects.toThrow();
    expect(remote.id).toBe(A);
  });

  it('pins the tab on repeated auth events and rejects a changed journal pointer alone', () => {
    const session = dropboxSession();
    localStorage.setItem(journalPointer(session.user), B);
    setCurrentUserId(session.user);
    expect(currentJournal()).toBe('');
    expect(session.check).toThrow('Dropbox connection changed');
  });

  it('checks the owner before file access and registry insertion', async () => {
    const { connectionStateManager: manager } = await import('../connectionStateManager');
    const service = await authorize(A);
    localStorage.setItem(scopedKey('dropboxOwner'), B);
    expect(() => manager.registerProvider('Dropbox', service)).toThrow('does not match');
    await expect(service.listFiles('')).rejects.toThrow('does not match');
    expect(manager.getProvider('Dropbox')).toBeNull();
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('rejects a conflicting refresh account ID before using the response', async () => {
    const service = await authorize(A);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    api.mockResolvedValueOnce(Response.json({ account_id: B, access_token: crypto.randomUUID(), expires_in: 3600 }));
    await expect(service.listFiles('')).rejects.toThrow('Invalid Dropbox refresh response');
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('does not borrow a legacy unscoped password in a separate journal', async () => {
    setCurrentUserId(null);
    const value = crypto.randomUUID();
    await storePassword(value);
    expect((await retrievePassword()) === value).toBe(true);
    localStorage.setItem(journalPointer('journal-user'), B);
    reload();
    expect((await retrievePassword()) === null).toBe(true);
  });

  it('uses local display and team labels while storing only the ID on the server', async () => {
    const current = (account_id: string, team: string) => Response.json({
      account_id, email: 'shared@example.invalid', name: { display_name: 'Sample' }, team: { name: team },
    });
    api.mockResolvedValueOnce(current(A, 'Personal'));
    await (await authorize(A)).disconnect();
    api.mockResolvedValueOnce(current(B, 'Work'));
    const choice = await authorize(B).catch(error => error);
    expect(choice.owner).toBe(`Sample · Personal (${A})`);
    expect(choice.selected).toBe(`Sample · Work (${B})`);
    expect(remote.id).toBe(A);
    await choice.select('switch');
    reload();
    expect(remote.id).toBe(B);
    expect(remote.writes).toEqual([['account_id', 'user_id'], ['account_id']]);
    expect(localStorage.getItem(scopedKey('dropboxLabel'))).toBe(choice.selected);
  });
});
