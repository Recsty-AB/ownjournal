import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scopedKey, setCurrentUserId } from '@/utils/userScope';
import { getFromIndexedDB } from '@/utils/pwa';
import { SimpleModeCredentialStorage } from '@/utils/simpleModeCredentialStorage';
import { connectionStateManager as manager } from '../connectionStateManager';
import { cloudStorageService as cloud } from '../cloudStorageService';
import { storageServiceV2 as storage } from '../storageServiceV2';
import { DropboxService } from '../dropboxService';

vi.mock('@/config/oauth', () => ({ oauthConfig: { dropbox: {} }, isDropboxConfigured: () => true }));

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  localStorage.clear();
  setCurrentUserId('online-user');
  localStorage.setItem(scopedKey('disabled_cloud_providers'), JSON.stringify(['Google Drive', 'Nextcloud', 'iCloud']));
  await storage.initialize();
});

afterEach(() => {
  vi.useRealTimers();
  storage.stopAutoSync();
  manager.clearAll();
  setCurrentUserId(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function connectedDropbox() {
  const accountId = crypto.randomUUID();
  localStorage.setItem(scopedKey('dropboxOwner'), accountId);
  const api = vi.fn().mockResolvedValueOnce(Response.json({ account_id: accountId }));
  vi.stubGlobal('fetch', api);
  const provider = new DropboxService();
  await provider.connect({
    provider: 'dropbox', accountId, accessToken: crypto.randomUUID(),
    refreshToken: crypto.randomUUID(), expiresAt: Date.now() + 3600000,
  });
  vi.spyOn(cloud, 'getPrimaryProvider').mockReturnValue(provider);
  api.mockClear();
  vi.useFakeTimers();
  return api;
}

it('retries a rejected Dropbox delete and write contention, accepting an already removed file', async () => {
  const api = await connectedDropbox();
  api.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(Response.json({ error_summary: 'too_many_write_operations/' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ error_summary: 'path_lookup/not_found/' }, { status: 409 }));

  const deletion = storage.quickSyncDelete('example');
  await vi.advanceTimersByTimeAsync(30_000);
  await deletion;
  expect(api).toHaveBeenCalledTimes(3);
  for (const [url, request] of api.mock.calls) {
    expect(url).toBe('https://api.dropboxapi.com/2/files/delete_v2');
    expect(request.method).toBe('POST');
    expect(Object.keys(request.headers).sort()).toEqual(['Authorization', 'Content-Type']);
    expect(request.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(request.body)).toEqual({ path: '/entries/entry-example.json' });
  }
});

it('finishes retrying a throttled delete before starting the next one', async () => {
  const api = await connectedDropbox();
  api.mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValue(new Response());
  const deletions = Promise.all([storage.quickSyncDelete('first'), storage.quickSyncDelete('second')]);
  await vi.advanceTimersByTimeAsync(30_000);
  await deletions;
  expect(api.mock.calls.map(([, request]) => JSON.parse(request.body).path)).toEqual([
    ...Array(3).fill('/entries/entry-first.json'), '/entries/entry-second.json',
  ]);
});

it('surfaces exhausted Dropbox deletes without restarting on another primary', async () => {
  const api = await connectedDropbox();
  const replacement = new DropboxService();
  const otherDelete = vi.spyOn(replacement, 'delete').mockResolvedValue(undefined);
  api.mockImplementation(async () => {
    vi.mocked(cloud.getPrimaryProvider).mockReturnValue(replacement);
    throw new TypeError('Failed to fetch');
  });
  const failed = expect(storage.quickSyncDelete('example')).rejects.toThrow('Failed to fetch');
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;
  expect(api).toHaveBeenCalledTimes(4);
  expect(otherDelete).not.toHaveBeenCalled();
});

it('retains a pending deletion when its operation upload fails and retries on the next sync', async () => {
  const primary = vi.spyOn(cloud, 'getPrimaryProvider').mockReturnValue(null);
  await storage.deleteEntry('example');
  primary.mockReturnValue(new DropboxService());
  vi.spyOn(cloud, 'listFiles').mockResolvedValue([]);
  vi.spyOn(cloud, 'downloadFromPrimary').mockResolvedValue(null);
  const upload = vi.spyOn(cloud, 'uploadToAll').mockResolvedValue(undefined)
    .mockRejectedValueOnce(new Error('Write rejected'));
  await expect(storage.performQuickSync()).rejects.toThrow('Write rejected');
  const pending = await getFromIndexedDB('settings', 'pendingOperations');
  expect(pending.value).toMatchObject([{ type: 'delete', entryId: 'example' }]);

  await storage.performQuickSync();
  expect(upload.mock.calls[1]).toEqual(upload.mock.calls[0]);
  expect((await getFromIndexedDB('settings', 'pendingOperations')).value).toEqual([]);
});

it('restores a bound token and starts syncing on the online event after an offline launch', async () => {
  localStorage.setItem(scopedKey('dropboxOwner'), 'dbid:a');
  SimpleModeCredentialStorage.saveDropboxCredentials({
    provider: 'dropbox', accountId: 'dbid:a', accessToken: crypto.randomUUID(),
    refreshToken: crypto.randomUUID(), expiresAt: Date.now() + 3600000,
  });
  const api = vi.fn().mockRejectedValueOnce(new TypeError('Offline'))
    .mockResolvedValueOnce(Response.json({ account_id: 'dbid:a' }));
  vi.stubGlobal('fetch', api);
  const sync = vi.spyOn(storage, 'performFullSync').mockResolvedValue(undefined);
  window.dispatchEvent(new Event('offline'));
  await manager.ensureConnections(null);
  expect(manager.getPrimaryProvider()).toBeNull();
  expect(sync).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('online'));
  await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
  expect(manager.getPrimaryProvider()?.accountId).toBe('dbid:a');
  expect(api).toHaveBeenCalledTimes(2);
});

it('does not retry the same entry upload on a replacement primary', async () => {
  let primary = new DropboxService();
  vi.spyOn(cloud, 'getPrimaryProvider').mockImplementation(() => primary);
  const entryAttempts: string[] = [];
  vi.spyOn(cloud, 'uploadToAll').mockImplementation(async path => {
    if (!path.startsWith('entries/')) return;
    entryAttempts.push(path);
    if (entryAttempts.length === 1) {
      primary = new DropboxService();
      throw new TypeError('Failed to fetch');
    }
  });
  await storage.saveEntry({
    id: 'a', title: 'Entry', body: 'Only A', tags: [], mood: 'good', activities: [], images: [],
    createdAt: new Date(), updatedAt: new Date(), date: new Date(),
  });
  expect(entryAttempts).toEqual(['entries/entry-a.json']);
});
