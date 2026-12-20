import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAppLink } from '@/config/app';

const mobile = vi.hoisted(() => ({ callback: null as null | ((data: { url: string }) => void) }));
vi.mock('@capacitor/app', () => ({
  App: { addListener: async (_: string, handler: typeof mobile.callback) => {
    mobile.callback = handler;
    return { remove: vi.fn() };
  } },
}));
vi.mock('@capacitor/browser', () => ({
  Browser: {
    close: vi.fn(),
    open: async ({ url }: { url: string }) => {
      // Unrelated app links must not consume the pending authorization.
      await mobile.callback({ url: 'ownjournal://unrelated' });
      await mobile.callback({ url: callback(url) });
    },
  },
}));

function callback(url: string) {
  const request = new URL(url).searchParams;
  const redirect = new URL(request.get('redirect_uri'));
  redirect.searchParams.set('state', request.get('state'));
  redirect.searchParams.set('code', crypto.randomUUID());
  return redirect.href;
}

describe('Dropbox PKCE round trips', () => {
  afterEach(() => {
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('uses the web flow for a direct AuthService call in an Electron browser without a bridge', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Chrome Electron');
    vi.stubGlobal('location', new URL('https://journal.example/'));
    const { AuthService } = await import('../authService');
    await AuthService.getInstance().authenticate({
      provider: 'dropbox', clientId: 'test', scopes: [],
      authUrl: 'https://example.invalid/authorize', tokenUrl: 'https://example.invalid/exchange',
    });
    const destination = new URL(window.location.href);
    expect(destination.origin + destination.pathname).toBe('https://example.invalid/authorize');
    expect(destination.searchParams.get('redirect_uri')).toBe('https://journal.example/');
    expect(sessionStorage.getItem('pkce_dropbox')).toBeTruthy();
  });

  it.each(['ios', 'android', 'electron'])('keeps the account ID on %s', async platform => {
    if (platform === 'electron') {
      vi.stubGlobal('electronAPI', { isElectron: true, startOAuth: callback });
    } else {
      vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => platform });
    }
    const { AuthService } = await import('../authService');
    const { getOAuthRedirectUri } = await import('@/utils/oauth');
    let destination: string;
    vi.stubGlobal('fetch', async (_: string, request: RequestInit) => {
      destination = new URLSearchParams(String(request.body)).get('redirect_uri');
      return Response.json({
        account_id: 'dbid:one', expires_in: 3600,
        access_token: crypto.randomUUID(), refresh_token: crypto.randomUUID(),
      });
    });
    const result = await AuthService.getInstance().authenticate({
      provider: 'dropbox', clientId: crypto.randomUUID(), scopes: [],
      authUrl: 'https://example.invalid/authorize', tokenUrl: 'https://example.invalid/exchange',
      redirectUri: getOAuthRedirectUri('dropbox'),
    });
    expect(result.tokens?.account_id).toBe('dbid:one');
    expect(destination).toBe(buildAppLink('/storage-callback'));
  });

  it('rejects an Electron callback for another origin even with valid state', async () => {
    vi.stubGlobal('electronAPI', {
      isElectron: true,
      startOAuth: (url: string) => callback(url).replace(buildAppLink(''), 'https://example.invalid'),
    });
    const exchange = vi.fn();
    vi.stubGlobal('fetch', exchange);
    const { AuthService } = await import('../authService');
    const result = await AuthService.getInstance().authenticate({
      provider: 'dropbox', clientId: crypto.randomUUID(), scopes: [],
      authUrl: 'https://example.invalid/authorize', tokenUrl: 'https://example.invalid/exchange',
      redirectUri: buildAppLink('/storage-callback'),
    });
    expect(result.success).toBe(false);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('rejects a web authorization started in another journal', async () => {
    const { storePKCEVerifier, retrievePKCEVerifier } = await import('@/utils/oauth');
    const { setCurrentUserId: setUser } = await import('@/utils/userScope');
    setUser('first');
    const state = crypto.randomUUID();
    storePKCEVerifier('dropbox', crypto.randomUUID(), state);
    setUser('second');
    expect(retrievePKCEVerifier('dropbox', state)).toBeNull();
    setUser(null);
  });
});
