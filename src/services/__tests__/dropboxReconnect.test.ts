import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scopedKey, setCurrentUserId } from '@/utils/userScope';
import { getFromIndexedDB, saveToIndexedDB } from '@/utils/pwa';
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

it('does not retry a rejected refresh while holding the write queue', async () => {
  const api = await connectedDropbox();
  api.mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValue(new Response(null, { status: 400 }));
  const failed = expect(storage.quickSyncDelete('example')).rejects.toThrow('refresh failed');
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;
  expect(api).toHaveBeenCalledTimes(2);
});

it.each([429, 503])('retries account verification after HTTP %i during refresh', async status => {
  const api = await connectedDropbox();
  vi.setSystemTime(Date.now() + 3600_000);
  let checks = 0;
  api.mockImplementation(async (url: string) => {
    if (url.endsWith('/oauth2/token')) {
      return Response.json({ access_token: crypto.randomUUID(), expires_in: 3600 });
    }
    if (url.endsWith('/get_current_account')) {
      if (++checks === 1) return new Response(null, { status });
      return Response.json({ account_id: cloud.getPrimaryProvider().accountId });
    }
    return new Response();
  });
  const deletion = storage.quickSyncDelete('example').catch(error => error);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await deletion).toBeUndefined();
  expect(checks).toBe(2);
  expect(api.mock.calls.map(([url]) => url).filter(url => url.endsWith('/delete_v2'))).toHaveLength(1);
});

it('stops immediately when the journal changes', async () => {
  const api = await connectedDropbox();
  localStorage.setItem(scopedKey('dropboxGeneration'), crypto.randomUUID());
  const check = vi.spyOn(cloud.getPrimaryProvider(), 'assertCurrentAccount');
  const failed = expect(storage.quickSyncDelete('example')).rejects.toThrow('connection changed');
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;
  expect(check).toHaveBeenCalledOnce();
  expect(api).not.toHaveBeenCalled();
});

let syncTime = Date.now();
function mockSync() {
  // The singleton skips reconciliation for five seconds after a previous run.
  syncTime += 60_000;
  vi.spyOn(Date, 'now').mockReturnValue(syncTime);
  const primary = vi.spyOn(cloud, 'getPrimaryProvider').mockReturnValue(new DropboxService());
  const list = vi.spyOn(cloud, 'listFiles').mockResolvedValue([]);
  const download = vi.spyOn(cloud, 'downloadFromPrimary').mockResolvedValue(null);
  const upload = vi.spyOn(cloud, 'uploadToAll').mockResolvedValue(undefined);
  const remove = vi.spyOn(cloud, 'deleteFromAll').mockResolvedValue(undefined);
  return { primary, list, download, upload, remove };
}

function file(name: string) {
  return { name, path: 'entries/' + name, modifiedAt: new Date(0) };
}

it.each(['performQuickSync', 'performFullSync'] as const)(
  '%s reconciles unrelated entries and retries only failed operations', async sync => {
    const { primary, upload } = mockSync();
    primary.mockReturnValue(null);
    await storage.deleteEntry('failed');
    await storage.deleteEntry('ok');
    await saveToIndexedDB('entries', { id: 'unrelated' });
    primary.mockReturnValue(new DropboxService());
    const attempts: string[] = [];
    upload.mockImplementation(async (path, body) => {
      if (!path.startsWith('operations/')) return;
      const op = JSON.parse(body);
      attempts.push(op.entryId);
      if (op.entryId === 'failed' && attempts.length === 1) throw new Error('Write rejected');
    });

    await storage[sync]();
    expect(storage.getSyncStatus().status).toBe('error');
    expect(upload).toHaveBeenCalledWith('entries/entry-unrelated.json', expect.any(String));
    expect(upload).toHaveBeenCalledWith('sync-state.json', expect.any(String));
    expect((await getFromIndexedDB('settings', 'pendingOperations')).value)
      .toMatchObject([{ entryId: 'failed' }]);

    await storage.performQuickSync();
    expect(attempts).toEqual(['failed', 'ok', 'failed']);
    expect(storage.getSyncStatus().status).toBe('success');
    expect((await getFromIndexedDB('settings', 'pendingOperations')).value).toEqual([]);
  },
);

it('preserves a replacement queued for the same entry during an upload', async () => {
  const { primary, upload } = mockSync();
  primary.mockReturnValue(null);
  await storage.deleteEntry('example');
  primary.mockReturnValue(new DropboxService());
  const first = (await getFromIndexedDB('settings', 'pendingOperations')).value[0];
  upload.mockImplementationOnce(async () => {
    upload.mockRejectedValueOnce(new Error('Write rejected'));
    await storage.deleteEntry('example');
  });
  await storage.performQuickSync();
  const pending = (await getFromIndexedDB('settings', 'pendingOperations')).value;
  expect(pending).toMatchObject([{ type: 'delete', entryId: 'example' }]);
  expect(pending[0].id).not.toBe(first.id);
});

it('keeps a durable delete successful and retries only listed leftovers on the next sync', async () => {
  const { list, download, upload, remove } = mockSync();
  remove.mockRejectedValueOnce(new Error('Cleanup exhausted'));
  await expect(storage.deleteEntry('example')).resolves.toBeUndefined();
  const [path, body] = upload.mock.calls[0];
  list.mockImplementation(async directory => directory === 'operations'
    ? [{ ...file(path.split('/').pop()), path }] : [file('entry-example.json')]);
  download.mockImplementation(async target => {
    if (target === path) return body;
    if (target.endsWith('state-snapshot.json')) return JSON.stringify({
      version: 1, deletedEntryIds: Array.from({ length: 1000 }, (_, i) => String(i)),
    });
    return null;
  });

  await storage.performQuickSync();
  expect(remove.mock.calls).toEqual([['entries/entry-example.json'], ['entries/entry-example.json']]);
  expect(download).not.toHaveBeenCalledWith('entries/entry-example.json');
});

it('does not download an offline deletion on the first sync and removes its file', async () => {
  const { primary, list, download, remove } = mockSync();
  primary.mockReturnValue(null);
  await storage.deleteEntry('offline');
  primary.mockReturnValue(new DropboxService());
  list.mockImplementation(async directory => directory === 'entries' ? [file('entry-offline.json')] : []);
  await storage.performQuickSync();
  expect(download).not.toHaveBeenCalledWith('entries/entry-offline.json');
  expect(remove).toHaveBeenCalledWith('entries/entry-offline.json');
});

it('keeps offline deletions out of reconciliation when the cloud log is unreadable', async () => {
  const { primary, list, download, remove } = mockSync();
  primary.mockReturnValue(null);
  await storage.deleteEntry('offline');
  primary.mockReturnValue(new DropboxService());
  list.mockImplementation(async directory => {
    if (directory === 'operations') throw new Error('Cannot list operations');
    return [file('entry-offline.json')];
  });
  await storage.performQuickSync();
  expect(download).not.toHaveBeenCalledWith('entries/entry-offline.json');
  expect(remove).not.toHaveBeenCalled();
});

it('does not send cleanup from an earlier listing to a replacement provider', async () => {
  const { primary, list, download, upload, remove } = mockSync();
  list.mockImplementation(async directory => directory === 'entries' ? [file('entry-old.json')] : []);
  download.mockImplementation(async path => path.endsWith('state-snapshot.json')
    ? JSON.stringify({ version: 1, deletedEntryIds: ['old'] }) : null);
  upload.mockImplementation(async () => { primary.mockReturnValue(new DropboxService()); });
  await storage.performQuickSync();
  expect(remove).not.toHaveBeenCalled();
});

it.each(['performQuickSync', 'performFullSync'] as const)(
  '%s skips a file conflict and cleans up the remaining files without a sync error', async sync => {
    const api = await connectedDropbox();
    vi.useRealTimers();
    const provider = cloud.getPrimaryProvider();
    const { primary, list, download, remove } = mockSync();
    primary.mockReturnValue(provider);
    remove.mockRestore();
    list.mockImplementation(async directory => directory === 'entries'
      ? [file('entry-locked.json'), file('entry-next.json')] : []);
    download.mockImplementation(async path => path.endsWith('state-snapshot.json')
      ? JSON.stringify({ version: 1, deletedEntryIds: ['locked', 'next'] }) : null);
    api.mockResolvedValueOnce(Response.json({ error_summary: 'path_write/no_write_permission/' }, { status: 409 }))
      .mockResolvedValueOnce(new Response());

    await storage[sync]();
    expect(api.mock.calls.map(([, request]) => JSON.parse(request.body).path))
      .toEqual(['/entries/entry-locked.json', '/entries/entry-next.json']);
    expect(storage.getSyncStatus().status).toBe('success');
  },
);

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
