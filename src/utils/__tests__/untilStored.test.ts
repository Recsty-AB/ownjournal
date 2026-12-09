import { describe, it, expect } from 'vitest';
import { untilStored } from '../untilStored';

describe('untilStored', () => {
  it('resolves once the data is stored, without waiting for the rest of the save', async () => {
    let finish: () => void = () => {};
    const result = untilStored(async (onStored) => {
      onStored();
      await new Promise<void>((resolve) => { finish = resolve; });
      return true;
    });
    await expect(result).resolves.toBe(true);
    finish();
  });

  it('resolves with the save’s result when it ends without storing', async () => {
    await expect(untilStored(async () => false)).resolves.toBe(false);
  });

  it('rejects when the save throws before storing', async () => {
    await expect(untilStored(async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
  });
});
