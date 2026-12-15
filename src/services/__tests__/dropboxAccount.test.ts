import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DropboxService, restoreDropbox } from '../dropboxService';
import { DropboxAccountChange } from '../dropboxJournal';
import { setCurrentUserId, scopedKey, userScopedDBName } from '@/utils/userScope';
import { SimpleModeCredentialStorage as simple } from '@/utils/simpleModeCredentialStorage';
import { CloudCredentialStorage as encrypted, type DropboxCredentials } from '@/utils/cloudCredentialStorage';
import { getFromIndexedDB, saveToIndexedDB } from '@/utils/pwa';
import { setEncryptionMode } from '@/utils/encryptionModeStorage';
import { arrayBufferToBase64, encryptData, generateMasterKey } from '@/utils/encryption';
import { validateTokenResponse } from '@/utils/oauth';

const A = 'dbid:one';
const B = 'dbid:two';
const remote = vi.hoisted(() => ({ id: null as string | null, offline: false }));
vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    from: () => {
      let next: string | null = null;
      let expected: string | null = null;
      return {
        select() { return this; },
        eq(key: string, value: string) { if (key === 'account_id') expected = value; return this; },
        insert(row: { account_id: string }) { next = row.account_id; return this; },
        update(row: { account_id: string }) { next = row.account_id; return this; },
        maybeSingle: async () => ({ data: remote.id && { account_id: remote.id }, error: remote.offline }),
        single: async () => {
          if (remote.id !== expected || remote.offline) return { error: true };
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

  it('does not auto-register a mismatched Simple fallback in E2E mode', async () => {
    const { connectionStateManager: manager } = await import('../connectionStateManager');
    localStorage.setItem(scopedKey('disabled_cloud_providers'), JSON.stringify(['iCloud', 'Google Drive', 'Nextcloud']));
    localStorage.setItem(scopedKey('dropboxOwner'), A);
    localStorage.setItem(scopedKey('dropbox_simple_credentials'), JSON.stringify(credentials(B)));
    setEncryptionMode('e2e');
    identity = B;
    await manager.ensureConnections(await generateMasterKey());
    expect(api).toHaveBeenCalledTimes(1);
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
    const refresh = stale.validateConnection();
    await active.disconnect();
    await authorize(A);
    const replacement = simple.loadDropboxCredentials();
    release(Response.json({ access_token: crypto.randomUUID(), expires_in: 3600 }));
    expect(await refresh).toBe(false);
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
    expect((await mismatch(B)).owner).toBe(A);
    expect(remote.id).toBe(A);
    expect(simple.hasDropboxCredentials()).toBe(false);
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
    const refresh = stale.validateConnection();
    await active.disconnect();
    await (await mismatch(B)).select('switch');
    release(Response.json({ access_token: crypto.randomUUID(), expires_in: 3600 }));
    expect(await refresh).toBe(false);
    expect(simple.hasDropboxCredentials()).toBe(false);
    reload();
    expect(simple.loadDropboxCredentials().accountId).toBe(B);
  });

  it('checks the actual refreshed identity even when the response omits account_id', async () => {
    const service = await authorize(A);
    const saved = simple.loadDropboxCredentials();
    identity = B;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
    expect(await service.validateConnection()).toBe(false);
    expect(simple.loadDropboxCredentials().accessToken === saved.accessToken).toBe(true);
    expect(service.isConnected).toBe(false);
  });
});
