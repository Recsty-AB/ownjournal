/**
 * Runs a save that reports when its data is stored on this device (before a
 * slower cloud upload, say). Resolves true at that point, or with the save's
 * own result if it ends first, e.g. false when it failed before storing.
 */
export function untilStored(run: (onStored: () => void) => Promise<boolean>): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    run(() => resolve(true)).then(resolve, reject);
  });
}
