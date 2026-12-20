import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Browser } from '@capacitor/browser';
import { buildAppLink } from '@/config/app';

vi.mock('@/config/oauth', () => ({
  oauthConfig: { dropbox: { clientId: 'test' } },
  isDropboxConfigured: () => true,
}));
vi.mock('@/services/storageServiceV2', () => ({ storageServiceV2: {} }));
vi.mock('@/services/cloudStorageService', () => ({ cloudStorageService: {} }));
vi.mock('@/services/connectionStateManager', () => ({
  connectionStateManager: {
    isConnected: () => false, isPrimaryProvider: () => false,
    isExplicitlyDisabled: () => true, subscribe: () => () => {},
  },
}));
vi.mock('@capacitor/app', () => ({
  App: { addListener: async () => ({ remove: vi.fn() }) },
}));
vi.mock('@capacitor/browser', () => ({
  Browser: { open: vi.fn().mockRejectedValue(new Error('Cancelled')) },
}));

const origin = 'https://journal.example/';
const authorize = 'https://www.dropbox.com/oauth2/authorize';

beforeEach(() => {
  // Platform detection is cached for the lifetime of a page.
  vi.resetModules();
  vi.stubGlobal('location', new URL(origin));
});

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function clickConnect() {
  const { setCurrentUserId } = await import('@/utils/userScope');
  setCurrentUserId('test-user');
  const { DropboxSync } = await import('../DropboxSync');
  render(<DropboxSync masterKey={null} />);
  fireEvent.click(screen.getByRole('button', { name: 'storage.connectDropbox' }));
}

it.each([
  { browser: 'Chrome', bridge: undefined },
  { browser: 'Chrome Electron', bridge: undefined },
  { browser: 'Chrome Electron', bridge: { isElectron: true } },
])('uses a web redirect in $browser with bridge $bridge', async ({ browser, bridge }) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(browser);
  vi.stubGlobal('electronAPI', bridge);
  await clickConnect();
  await waitFor(() => expect(window.location.origin + window.location.pathname).toBe(authorize));
  expect(new URL(window.location.href).searchParams.get('redirect_uri')).toBe(origin);
  expect(sessionStorage.getItem('pkce_dropbox')).toBeTruthy();
});

function expectNativeAuthorization(destination: string) {
  const url = new URL(destination);
  expect(url.origin + url.pathname).toBe(authorize);
  expect(url.searchParams.get('redirect_uri')).toBe(buildAppLink('/storage-callback'));
  expect(window.location.href).toBe(origin);
  expect(sessionStorage.getItem('pkce_dropbox')).toBeNull();
}

it('opens Dropbox through the desktop bridge', async () => {
  const startOAuth = vi.fn().mockRejectedValue(new Error('Cancelled'));
  vi.stubGlobal('electronAPI', { isElectron: true, startOAuth });
  await clickConnect();
  await waitFor(() => expect(startOAuth).toHaveBeenCalledOnce());
  expectNativeAuthorization(startOAuth.mock.calls[0][0]);
});

it.each(['ios', 'android'])('uses the Capacitor browser on %s', async platform => {
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => platform });
  await clickConnect();
  await waitFor(() => expect(Browser.open).toHaveBeenCalledOnce());
  expectNativeAuthorization(vi.mocked(Browser.open).mock.calls[0][0].url);
});
