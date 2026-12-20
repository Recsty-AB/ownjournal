import 'fake-indexeddb/auto';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as journal from '@/services/dropboxJournal';
import { IDBFactory } from 'fake-indexeddb';
import { buildAppLink } from '@/config/app';
import { DropboxSync } from '../DropboxSync';
import { connectionStateManager } from '@/services/connectionStateManager';
import { storageServiceV2 } from '@/services/storageServiceV2';
import { setCurrentUserId, scopedKey } from '@/utils/userScope';
import { dropboxAuthorizationParams, generateCodeVerifier, generateOAuthState, storePKCEVerifier } from '@/utils/oauth';
import { saveToIndexedDB } from '@/utils/pwa';
import { SimpleModeCredentialStorage } from '@/utils/simpleModeCredentialStorage';

vi.mock('@/config/oauth', () => ({
  oauthConfig: { dropbox: { clientId: 'test' } }, isDropboxConfigured: () => true,
}));
const remembered = vi.hoisted(() => ({ id: null as string | null }));
vi.mock('@/integrations/supabase/client', () => ({
  supabase: { from: () => ({
    select() { return this; },
    eq() { return this; },
    maybeSingle: async () => ({ data: remembered.id && { account_id: remembered.id }, error: false }),
    insert() { return this; },
    single: async () => ({ error: false }),
  }) },
}));
vi.mock('@/services/cloudStorageService', () => ({ cloudStorageService: { getUploadQueueSize: () => 0 } }));
vi.mock('@/services/storageServiceV2', () => ({
  storageServiceV2: { enableSync: vi.fn(), disableSync: vi.fn(), getMasterKey: () => null },
}));
vi.mock('@/services/connectionStateManager', () => ({
  connectionStateManager: {
    isPrimaryProvider: () => false, isConnected: vi.fn(() => false), isExplicitlyDisabled: () => true, subscribe: () => () => {},
    registerProvider: vi.fn(), unregisterProvider: vi.fn(),
    getProvider: () => ({ disconnect: async () => { throw new Error('Stale session'); } }),
    getConnectedProviderNames: () => ['Google Drive'],
  },
}));

beforeEach(() => {
  remembered.id = null;
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('indexedDB', new IDBFactory());
  setCurrentUserId('choice-user');
});
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  setCurrentUserId(null);
  vi.unstubAllGlobals();
});

function renderDropbox() {
  const api = vi.fn(async (url: string, _request: RequestInit) => {
    if (url.endsWith('get_current_account')) return Response.json({ account_id: 'dbid:b' });
    return Response.json({
      account_id: 'dbid:b', access_token: crypto.randomUUID(),
      refresh_token: crypto.randomUUID(), expires_in: 3600,
    });
  });
  vi.stubGlobal('fetch', api);
  const onConfigChange = vi.fn();
  render(<DropboxSync masterKey={null} onConfigChange={onConfigChange} />);
  return { api, onConfigChange };
}

function callback() {
  const state = generateOAuthState('dropbox');
  storePKCEVerifier('dropbox', generateCodeVerifier(), state);
  window.history.replaceState({}, '', '/?state=' + state + '&code=' + crypto.randomUUID());
  return renderDropbox();
}

it.each([true, false])('finishes desktop authorization only for matching state (matches: %s)', async matches => {
  const store = vi.spyOn(await import('@/utils/oauth'), 'storePKCEVerifier');
  const redirect = buildAppLink('/storage-callback');
  const code = crypto.randomUUID();
  const startOAuth = vi.fn(async (url: string) => {
    const state = new URL(url).searchParams.get('state');
    return redirect + '?' + new URLSearchParams({ code, state: matches ? state : 'wrong' });
  });
  vi.stubGlobal('electronAPI', { isElectron: true, startOAuth });
  const { api, onConfigChange } = renderDropbox();
  fireEvent.click(screen.getByText('storage.connectDropbox'));
  await waitFor(() => expect(startOAuth).toHaveBeenCalledOnce());
  expect(sessionStorage.getItem('pkce_dropbox')).toBeNull();

  if (!matches) {
    expect(await screen.findByText('storage.connectDropbox')).toBeEnabled();
    expect(api).not.toHaveBeenCalled();
    expect(connectionStateManager.registerProvider).not.toHaveBeenCalled();
    return;
  }

  await waitFor(() => expect(onConfigChange).toHaveBeenCalledWith(true, true));
  const [endpoint, request] = api.mock.calls[0];
  const body = new URLSearchParams(String(request.body));
  expect(endpoint).toBe('https://api.dropboxapi.com/oauth2/token');
  expect(body.get('code')).toBe(code);
  expect(body.get('redirect_uri')).toBe(redirect);
  expect(body.get('code_verifier')).toBe(store.mock.calls[0][1]);
  expect(connectionStateManager.registerProvider).toHaveBeenCalledOnce();
  expect(storageServiceV2.enableSync).toHaveBeenCalledOnce();
});

it('stops a web callback before registration and revokes the unused token on cancel without switching', async () => {
  localStorage.setItem(scopedKey('dropboxOwner'), 'dbid:a');
  await saveToIndexedDB('entries', { id: 'only-a' });
  const check = vi.spyOn(journal, 'checkDropboxJournal');
  const { api, onConfigChange } = callback();
  expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
  const decision = await check.mock.results[0].value.catch(error => error);
  const select = vi.spyOn(decision, 'select');
  expect(screen.getByText('storage.dropboxAccount.switchLabel')).toBeInTheDocument();
  expect(screen.getByText('storage.dropboxAccount.moveLabel')).toBeInTheDocument();
  fireEvent.click(screen.getByText('common.cancel'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(localStorage.getItem(scopedKey('dropboxOwner'))).toBe('dbid:a');
  expect(SimpleModeCredentialStorage.hasDropboxCredentials()).toBe(false);
  expect(select).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledTimes(3);
  expect(api.mock.calls[2][0]).toMatch(/token\/revoke$/);
  expect(dropboxAuthorizationParams().get('force_reauthentication')).toBe('true');
  expect(dropboxAuthorizationParams().has('force_reauthentication')).toBe(false);
  expect(connectionStateManager.registerProvider).not.toHaveBeenCalled();
  expect(storageServiceV2.enableSync).not.toHaveBeenCalled();
  expect(onConfigChange).not.toHaveBeenCalled();
});

it('warns about a different remembered account on a new device but offers only Link and Cancel', async () => {
  remembered.id = 'dbid:a';
  callback();
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toHaveAccessibleName('storage.dropboxAccount.title');
  expect(within(dialog).getByText('storage.dropboxAccount.linkHint')).toBeInTheDocument();
  expect(within(dialog).queryByText('storage.dropboxAccount.owner')).toBeNull();
  expect(within(dialog).getAllByRole('button')).toHaveLength(2);
  expect(within(dialog).getByText('storage.dropboxAccount.linkLabel')).toBeInTheDocument();
  fireEvent.click(within(dialog).getByText('common.cancel'));
  expect(connectionStateManager.registerProvider).not.toHaveBeenCalled();
  expect(dropboxAuthorizationParams().get('force_reauthentication')).toBe('true');
});

it.each([null, 'dbid:b'])('does not force a new sign-in after cancelling Link with remembered account %s', async id => {
  remembered.id = id;
  await saveToIndexedDB('entries', { id: 'existing' });
  callback();
  expect(await screen.findByRole('alertdialog')).toHaveAccessibleName('storage.dropboxAccount.linkTitle');
  fireEvent.click(screen.getByText('common.cancel'));
  expect(dropboxAuthorizationParams().has('force_reauthentication')).toBe(false);
  expect(connectionStateManager.registerProvider).not.toHaveBeenCalled();
});

it('asks before linking a populated journal and registers in place only after confirmation', async () => {
  await saveToIndexedDB('entries', { id: 'existing' });
  const { onConfigChange } = callback();
  await screen.findByText('storage.dropboxAccount.linkTitle');
  expect(screen.queryByText('storage.dropboxAccount.switchLabel')).toBeNull();
  expect(screen.queryByText('storage.dropboxAccount.moveLabel')).toBeNull();
  expect(connectionStateManager.registerProvider).not.toHaveBeenCalled();
  expect(SimpleModeCredentialStorage.hasDropboxCredentials()).toBe(false);
  fireEvent.click(screen.getByText('storage.dropboxAccount.linkLabel'));
  await waitFor(() => expect(connectionStateManager.registerProvider).toHaveBeenCalledOnce());
  expect(localStorage.getItem(scopedKey('dropboxOwner'))).toBe('dbid:b');
  expect(storageServiceV2.enableSync).toHaveBeenCalledOnce();
  expect(onConfigChange).toHaveBeenCalledWith(true, true);
});

it('can retry Link in the same dialog after saving credentials fails', async () => {
  await saveToIndexedDB('entries', { id: 'existing' });
  vi.spyOn(SimpleModeCredentialStorage, 'saveDropboxCredentials').mockImplementationOnce(() => {
    throw new Error('Storage full');
  });
  const { api } = callback();
  const link = await screen.findByText('storage.dropboxAccount.linkLabel');
  fireEvent.click(link);
  await waitFor(() => {
    expect(localStorage.getItem(scopedKey('dropboxOwner'))).toBe('dbid:b');
    expect(link).toBeEnabled();
  });
  expect(connectionStateManager.registerProvider).not.toHaveBeenCalled();
  fireEvent.click(link);
  await waitFor(() => expect(connectionStateManager.registerProvider).toHaveBeenCalledOnce());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(SimpleModeCredentialStorage.hasDropboxCredentials()).toBe(true);
  expect(api).toHaveBeenCalledTimes(2);
});

it('offers only Switch and Cancel on an empty bound journal', async () => {
  localStorage.setItem(scopedKey('dropboxOwner'), 'dbid:a');
  callback();
  await screen.findByText('storage.dropboxAccount.switchLabel');
  expect(screen.getByRole('alertdialog')).toHaveAccessibleName('storage.dropboxAccount.title');
  expect(screen.queryByText('storage.dropboxAccount.moveLabel')).toBeNull();
  expect(screen.queryByText('storage.dropboxAccount.linkLabel')).toBeNull();
});

it('finishes disconnect cleanup after a stale tab rejection', async () => {
  vi.mocked(connectionStateManager.isConnected).mockReturnValue(true);
  render(<DropboxSync masterKey={null} />);
  fireEvent.click(screen.getByText('storage.disconnect'));
  await waitFor(() => expect(storageServiceV2.enableSync).toHaveBeenCalledOnce());
  expect(connectionStateManager.unregisterProvider).toHaveBeenCalledWith('Dropbox');
});
