import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const provider = (accountId: string) => ({
  name: 'Dropbox', accountId, upload: vi.fn().mockResolvedValue(undefined),
});
let primary = provider('a');
let notify: () => void;
vi.mock('../connectionStateManager', () => ({
  connectionStateManager: {
    subscribe: (listener: () => void) => { notify = listener; return () => {}; },
    isConnected: () => true,
    getPrimaryProvider: () => primary,
    shouldDelaySync: () => false,
  },
}));
vi.mock('@/utils/connectionMonitor', () => ({
  connectionMonitor: { recordSuccess: vi.fn(), recordFailure: vi.fn() },
}));

async function start() {
  vi.resetModules();
  const { uploadQueue } = await import('../uploadQueue');
  const { setCurrentUserId } = await import('@/utils/userScope');
  setCurrentUserId('queue-user');
  return uploadQueue;
}

describe('Dropbox upload destinations', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    primary = provider('a');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('restores a paused upload only for A, even if B queues the same path first', async () => {
    const queue = await start();
    const { getFromIndexedDB } = await import('@/utils/pwa');
    void queue.queueUpload('same', 'only-a');
    await vi.waitFor(async () => {
      expect((await getFromIndexedDB('settings', 'uploadQueue'))?.value).toHaveLength(1);
    });
    queue.destroy();
    primary = provider('b');
    const restarted = await start();
    await restarted.forceProcess();
    expect(primary.upload).not.toHaveBeenCalled();
    expect(restarted.getQueueSize()).toBe(0);
    const sent = restarted.queueUpload('same', 'only-b');
    await restarted.forceProcess();
    await sent;
    expect(primary.upload).toHaveBeenCalledExactlyOnceWith('/OwnJournal/same', 'only-b');
    primary = provider('a');
    await restarted.forceProcess();
    expect(primary.upload).toHaveBeenCalledExactlyOnceWith('/OwnJournal/same', 'only-a');
    restarted.destroy();
  });

  it('automatically resumes a parked write when its original account returns', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const queue = await start();
    const a = primary;
    try {
      const sent = queue.queueUpload('pending', 'only-a');
      primary = provider('b');
      await queue.forceProcess();
      expect(queue.getPendingFiles()).toEqual(['pending']);
      expect(queue.getQueueSize()).toBe(0);
      expect(primary.upload).not.toHaveBeenCalled();
      primary = a;
      notify();
      await vi.advanceTimersByTimeAsync(1000);
      expect(a.upload).toHaveBeenCalledExactlyOnceWith('/OwnJournal/pending', 'only-a');
      await sent;
    } finally {
      queue.destroy();
    }
  });

  it('checks the destination again after an in-flight upload yields', async () => {
    const queue = await start();
    const a = primary;
    const b = provider('b');
    a.upload.mockImplementationOnce(async () => { primary = b; });
    const first = queue.queueUpload('first', 'a');
    const second = queue.queueUpload('second', 'a');
    await queue.forceProcess();
    await first;
    expect(b.upload).not.toHaveBeenCalled();
    expect(queue.getPendingFiles()).toEqual(['second']);
    primary = a;
    await queue.forceProcess();
    await second;
    expect(a.upload).toHaveBeenCalledTimes(2);
    queue.destroy();
  });

  it('recovers after a provider without a verified destination interrupts processing', async () => {
    const queue = await start();
    const a = primary;
    const sent = queue.queueUpload('pending', 'a');
    primary = provider('');
    await expect(queue.forceProcess()).rejects.toThrow('Unverified Dropbox destination');
    primary = a;
    await queue.forceProcess();
    expect(a.upload).toHaveBeenCalledOnce();
    await sent;
    queue.destroy();
  });

  it('never sends an unowned legacy upload to the next primary', async () => {
    const queue = await start();
    const { saveToIndexedDB } = await import('@/utils/pwa');
    await saveToIndexedDB('settings', { key: 'uploadQueue', value: [{ filePath: 'old', content: 'a' }] });
    primary = provider('b');
    await queue.forceProcess();
    expect(primary.upload).not.toHaveBeenCalled();
    queue.destroy();
  });
});
