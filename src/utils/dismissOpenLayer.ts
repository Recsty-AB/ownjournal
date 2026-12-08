const OPEN_LAYER = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

/**
 * Closes the topmost open dialog, drawer or popover the way Escape does, for
 * Android back. Returns whether one was open.
 */
export function dismissOpenLayer(): boolean {
  if (!document.querySelector(OPEN_LAYER)) return false;
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  return true;
}
