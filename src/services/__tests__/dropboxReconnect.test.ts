import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { scopedKey, setCurrentUserId } from '@/utils/userScope';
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
  storage.stopAutoSync();
  manager.clearAll();
  setCurrentUserId(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
