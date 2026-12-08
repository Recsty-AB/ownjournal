/**
 * Unsaved editor drafts follow their entries through the storage service: they
 * go when an entry is deleted on another device, follow the journal to a new
 * key when the cloud's key replaces this device's, and can go as soon as a
 * saved entry is stored on this device, before its upload.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  stores: new Map<string, Map<string, any>>(),
  e2e: { value: false },
  features: { CLOUD_CRYPTO_V2_WRITE: false } as Record<string, boolean>,
}));

function store(name: string): Map<string, any> {
  if (!h.stores.has(name)) h.stores.set(name, new Map());
  return h.stores.get(name)!;
}

vi.mock('@/utils/pwa', () => {
  const getStore = (name: string) => {
    if (!h.stores.has(name)) h.stores.set(name, new Map());
    return h.stores.get(name)!;
  };
  return {
    openDB: vi.fn(async () => ({
      transaction: () => ({
        objectStore: (name: string) => ({
          getAll: () => {
            const req: any = {};
            setTimeout(() => {
              req.result = Array.from(getStore(name).values()).map((v) => structuredClone(v));
              req.onsuccess?.();
            }, 0);
            return req;
          },
          clear: () => {
            const req: any = {};
            getStore(name).clear();
            setTimeout(() => req.onsuccess?.(), 0);
            return req;
          },
          delete: (key: string) => {
            const req: any = {};
            getStore(name).delete(key);
            setTimeout(() => req.onsuccess?.(), 0);
            return req;
          },
        }),
      }),
    })),
    saveToIndexedDB: vi.fn(async (name: string, value: any) => {
      getStore(name).set(value.id ?? value.key, structuredClone(value));
    }),
    getFromIndexedDB: vi.fn(async (name: string, key: string) => {
      const v = getStore(name).get(key);
      return v === undefined ? undefined : structuredClone(v);
    }),
  };
});

vi.mock('@/utils/encryption', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/encryption')>();
  const toBase64 = (buf: ArrayBuffer) => Buffer.from(new Uint8Array(buf)).toString('base64');
  const fromBase64 = (s: string) => {
    const b = Buffer.from(s, 'base64');
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  return {
    ...actual,
    arrayBufferToBase64: vi.fn(toBase64),
    base64ToArrayBuffer: vi.fn(fromBase64),
    encryptData: vi.fn(async (text: string) => {
      const bytes = new TextEncoder().encode('ENC:' + text);
      return { encrypted: bytes.buffer.slice(0), iv: new Uint8Array([1, 2, 3, 4]).buffer };
    }),
    decryptData: vi.fn(async (buf: ArrayBuffer) => {
      const text = new TextDecoder().decode(new Uint8Array(buf));
      if (!text.startsWith('ENC:')) throw new Error('bad ciphertext');
      return text.slice(4);
    }),
  };
});

vi.mock('@/utils/encryptionModeStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/encryptionModeStorage')>();
  return { ...actual, isE2EEnabled: () => h.e2e.value };
});

vi.mock('@/config/features', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/features')>();
  return { ...actual, FEATURES: h.features };
});

vi.mock('../cloudStorageService', () => ({
  cloudStorageService: {
    uploadToAll: vi.fn(),
    downloadFromPrimary: vi.fn(),
    listFromPrimary: vi.fn(),
    deleteFromAll: vi.fn(),
    getConnectedProviderNames: vi.fn(() => []),
    getPrimaryProvider: vi.fn(() => null),
  },
}));

vi.mock('../aiMetadataService', () => ({
  aiMetadataService: {
    getMetadata: vi.fn(async () => null),
    setMetadata: vi.fn(async () => undefined),
  },
}));

vi.mock('../connectionStateManager', () => ({
  connectionStateManager: {
    ensureConnections: vi.fn().mockResolvedValue(undefined),
    getConnectedProviderNames: vi.fn(() => []),
    getPrimaryProvider: vi.fn(() => null),
    subscribe: vi.fn(() => () => {}),
  },
}));

const drafts = vi.hoisted(() => ({
  convertEditorDrafts: vi.fn(async () => {}),
  deleteAllEditorDrafts: vi.fn(async () => {}),
  deleteEditorDraftsForEntry: vi.fn(async (_id: string) => {}),
  reEncryptEditorDrafts: vi.fn(async (_oldKey: unknown, _newKey: unknown) => {}),
}));
vi.mock('../editorDraftStore', () => drafts);

import { storageServiceV2 } from '../storageServiceV2';
import { cloudStorageService } from '../cloudStorageService';
import { setCurrentUserId } from '@/utils/userScope';

const service = storageServiceV2 as any;

beforeEach(() => {
  vi.clearAllMocks();
  h.stores.clear();
  setCurrentUserId('u1');
});

describe('storageServiceV2 and editor drafts', () => {
  it('removes the drafts of entries deleted on another device', async () => {
    store('entries').set('e1', { id: 'e1', encryptedData: '{}', iv: '', metadata: {} });
    store('entries').set('e2', { id: 'e2', encryptedData: '{}', iv: '', metadata: {} });
    const local = new Map(Array.from(store('entries').values()).map((e: any) => [e.id, e]));

    await service.doReconcileEntries([], local, { lastSync: null }, new Set(['e1']));

    expect(store('entries').has('e1')).toBe(false);
    expect(drafts.deleteEditorDraftsForEntry).toHaveBeenCalledWith('e1');
    expect(drafts.deleteEditorDraftsForEntry).not.toHaveBeenCalledWith('e2');
  });

  it('re-encrypts drafts with the cloud key when it replaces the local key', async () => {
    const oldKey = { k: 'old' };
    const newKey = { k: 'new' };
    const previous = service.masterKey;
    service.masterKey = newKey;
    try {
      await service.reEncryptAllEntries(oldKey);
    } finally {
      service.masterKey = previous;
    }

    expect(drafts.reEncryptEditorDrafts).toHaveBeenCalledWith(oldKey, newKey);
  });

  it('reports a saved entry as stored on this device before its upload ends', async () => {
    vi.mocked(cloudStorageService.getPrimaryProvider).mockReturnValue({ name: 'cloud' } as never);
    // Every upload (the operation log first, then the entry) hangs until released.
    const pending: (() => void)[] = [];
    vi.mocked(cloudStorageService.uploadToAll).mockImplementation(
      () => new Promise<void>((resolve) => { pending.push(resolve); }),
    );
    const wasOnline = service.isOnline;
    service.isOnline = true;
    const now = new Date();
    const onStored = vi.fn(() => {
      expect(store('entries').has('e1')).toBe(true);
    });
    try {
      const saving = storageServiceV2.saveEntry(
        { id: 'e1', date: now, title: 'T', body: 'B', tags: [], mood: 'okay', createdAt: now, updatedAt: now },
        { onStored },
      );
      await vi.waitFor(() => expect(cloudStorageService.uploadToAll).toHaveBeenCalled());
      expect(onStored).toHaveBeenCalledTimes(1);
      while (pending.length) {
        pending.shift()!();
        await new Promise((r) => setTimeout(r, 0));
      }
      await saving;
    } finally {
      service.isOnline = wasOnline;
      vi.mocked(cloudStorageService.getPrimaryProvider).mockReturnValue(null);
    }
  });
});
