import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import main from '../../../electron/main.js?raw';
import preload from '../../../electron/preload.js?raw';
import { buildAppLink } from '@/config/app';

it.each(['will-redirect', 'did-navigate'])('intercepts only the exact Dropbox callback on %s', async event => {
  const events = new EventEmitter();
  const close = vi.fn();
  const handlers = new Map();
  let startOAuth: (url: string) => Promise<string>;
  const electron = {
    app: { whenReady: () => new Promise(() => {}), on: vi.fn(), setAsDefaultProtocolClient: vi.fn() },
    ipcMain: { handle: (name: string, handler: unknown) => handlers.set(name, handler) },
    ipcRenderer: { invoke: (name: string, url: string) => handlers.get(name)({}, url) },
    contextBridge: { exposeInMainWorld: (_: string, api: typeof window.electronAPI) => { startOAuth = api.startOAuth; } },
    BrowserWindow: class extends EventEmitter {
      webContents = events;
      loadURL = vi.fn();
      close = close;
    },
  };
  for (const script of [main, preload]) {
    runInNewContext(script, {
      require: (name: string) => name === 'electron' ? electron : {},
      process: { env: {} }, URL,
    });
  }
  const redirect = buildAppLink('/storage-callback');
  const result = startOAuth('https://example.invalid/?redirect_uri=' + encodeURIComponent(redirect));
  const navigation = { preventDefault: vi.fn() };
  events.emit(event, navigation, redirect + '-other');
  events.emit(event, navigation, 'ownjournal://unrelated');
  events.emit(event, navigation, 'https://example.invalid/storage-callback');
  expect(close).not.toHaveBeenCalled();
  const callback = redirect + '?state=synthetic';
  events.emit(event, navigation, callback);
  expect(await result).toBe(callback);
  expect(close).toHaveBeenCalledOnce();
  if (event === 'will-redirect') expect(navigation.preventDefault).toHaveBeenCalledOnce();
});
