import 'fake-indexeddb/auto';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DropboxSync } from '../DropboxSync';
import { connectionStateManager } from '@/services/connectionStateManager';
import { storageServiceV2 } from '@/services/storageServiceV2';
import { setCurrentUserId, scopedKey } from '@/utils/userScope';
import { generateCodeVerifier, generateOAuthState, storePKCEVerifier } from '@/utils/oauth';
import { saveToIndexedDB } from '@/utils/pwa';
import { SimpleModeCredentialStorage } from '@/utils/simpleModeCredentialStorage';

vi.mock('@/config/oauth', () => ({
  oauthConfig: { dropbox: {} }, isDropboxConfigured: () => true,
}));
vi.mock('@/services/cloudStorageService', () => ({ cloudStorageService: {} }));
vi.mock('@/services/storageServiceV2', () => ({ storageServiceV2: { enableSync: vi.fn() } }));
vi.mock('@/services/connectionStateManager', () => ({
  connectionStateManager: {
    isPrimaryProvider: () => false, isConnected: () => false, isExplicitlyDisabled: () => true, subscribe: () => () => {},
    registerProvider: vi.fn(),
  },
}));

afterEach(() => {
  setCurrentUserId(null);
  vi.unstubAllGlobals();
});

it('stops a web callback before registration, saving or sync and allows cancellation', async () => {
  setCurrentUserId('choice-user');
  localStorage.setItem(scopedKey('dropboxOwner'), 'dbid:a');
  await saveToIndexedDB('entries', { id: 'only-a' });
  const state = generateOAuthState('dropbox');
  storePKCEVerifier('dropbox', generateCodeVerifier(), state);
  window.history.replaceState({}, '', '/?state=' + state + '&code=' + crypto.randomUUID());
  const api = vi.fn(async (url: string) => {
    if (url.endsWith('get_current_account')) return Response.json({ account_id: 'dbid:b' });
    return Response.json({
      account_id: 'dbid:b', access_token: crypto.randomUUID(),
      refresh_token: crypto.randomUUID(), expires_in: 3600,
    });
  });
  vi.stubGlobal('fetch', api);
  const onConfigChange = vi.fn();
  render(<DropboxSync masterKey={null} onConfigChange={onConfigChange} />);
  expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
  expect(screen.getByText('storage.dropboxAccount.switchLabel')).toBeInTheDocument();
  expect(screen.getByText('storage.dropboxAccount.moveLabel')).toBeInTheDocument();
  fireEvent.click(screen.getByText('common.cancel'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(localStorage.getItem(scopedKey('dropboxOwner'))).toBe('dbid:a');
  expect(SimpleModeCredentialStorage.hasDropboxCredentials()).toBe(false);
  expect(api).toHaveBeenCalledTimes(2);
  expect(connectionStateManager.registerProvider).not.toHaveBeenCalled();
  expect(storageServiceV2.enableSync).not.toHaveBeenCalled();
  expect(onConfigChange).not.toHaveBeenCalled();
});
