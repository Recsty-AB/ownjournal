import { useCallback, useEffect, useRef, useState } from "react";
import { storageServiceV2 } from "@/services/storageServiceV2";
import { isE2EEnabled } from "@/utils/encryptionModeStorage";
import {
  deleteEditorDraft,
  loadEditorDraft,
  loadEditorDrafts,
  saveEditorDraft,
  type DraftKind,
  type EditorDraft,
  type EditorDraftContent,
} from "@/services/editorDraftStore";

export const DRAFT_SAVE_DELAY_MS = 800;

export const sameStringArrays = (a: string[], b: string[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

interface UseEditorDraftOptions {
  kind: DraftKind;
  /** The entry being edited, or null for a new one. */
  entryId: string | null;
  /** The entry's updatedAt (ms) that the edit started from; null for a new entry. */
  baseVersion: number | null;
  /** Fingerprint of the entry's writing that the edit started from; null for a new entry. */
  baseSignature: string | null;
  /** The editor is open. */
  active: boolean;
  /** The content differs from what the editor opened with (for a new entry: holds something). */
  dirty: boolean;
  content: EditorDraftContent;
  /** A draft stored for this editor was found when it opened (and nothing was typed yet). */
  onRestore: (draft: EditorDraft) => void;
  /** No drafts at all (demo). */
  disabled?: boolean;
}

interface DraftBase {
  baseVersion: number | null;
  baseSignature: string | null;
}

const storeDraft = (kind: DraftKind, entryId: string | null, base: DraftBase, content: EditorDraftContent) =>
  saveEditorDraft(kind, entryId, base.baseVersion, content, storageServiceV2.getMasterKey(), isE2EEnabled(), base.baseSignature);

/**
 * Keeps an editor's unsaved content as a local draft while the user types
 * (debounced), and writes it at once when the app is hidden, the page is
 * closed or the editor unmounts. When the editor opens, a draft stored for it
 * (app closed mid-edit, a save that failed) is handed to `onRestore`. The
 * draft goes once the edit is saved or discarded. A draft the editor did not
 * load or write is never deleted or overwritten by it.
 */
export function useEditorDraft({ kind, entryId, baseVersion, baseSignature, active, dirty, content, onRestore, disabled = false }: UseEditorDraftOptions) {
  const enabled = active && !disabled;
  const latest = useRef({ kind, entryId, base: { baseVersion, baseSignature }, content, dirty, enabled });
  latest.current = { kind, entryId, base: { baseVersion, baseSignature }, content, dirty, enabled };
  const onRestoreRef = useRef(onRestore);
  onRestoreRef.current = onRestore;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The stored draft for this editor has been looked up since it opened.
  const checked = useRef(false);
  // The stored draft is this editor's own (loaded into it or written by it).
  const owned = useRef(false);

  const cancelPending = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const flush = useCallback(() => {
    cancelPending();
    const { kind, entryId, base, content, dirty, enabled } = latest.current;
    if (!enabled || !checked.current) return;
    if (dirty) {
      owned.current = true;
      void storeDraft(kind, entryId, base, content);
    } else if (owned.current) {
      owned.current = false;
      void deleteEditorDraft(kind, entryId);
    }
  }, [cancelPending]);

  const schedule = useCallback(() => {
    cancelPending();
    timer.current = setTimeout(flush, DRAFT_SAVE_DELAY_MS);
  }, [cancelPending, flush]);

  // On opening, look for a draft kept for this editor before writing anything.
  useEffect(() => {
    if (!enabled) return;
    checked.current = false;
    owned.current = false;
    let cancelled = false;
    void loadEditorDraft(kind, entryId, storageServiceV2.getMasterKey(), isE2EEnabled()).then((draft) => {
      if (cancelled) return;
      checked.current = true;
      if (draft && draft !== 'locked') {
        owned.current = true;
        if (!latest.current.dirty) onRestoreRef.current(draft);
      }
      if (latest.current.dirty) schedule();
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, kind, entryId, schedule]);

  useEffect(() => {
    if (!enabled) return;
    schedule();
  }, [enabled, dirty, content, schedule]);

  // Backgrounded, closed or navigated away: write what is pending now, since
  // the page may not get another chance.
  useEffect(() => {
    const flushPending = () => {
      if (timer.current !== null) flush();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushPending();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushPending);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushPending);
      flushPending();
    };
  }, [flush]);

  /** Drops the draft: the edit was discarded or left unchanged. */
  const discard = useCallback(() => {
    cancelPending();
    const wasOwned = owned.current;
    owned.current = false;
    const { kind, entryId } = latest.current;
    if (wasOwned && !disabled) void deleteEditorDraft(kind, entryId);
  }, [cancelPending, disabled]);

  /**
   * Call when the editor hands its content to onSave. The draft goes once the
   * save resolves, which it does as soon as the entry is stored on this device
   * (unless typed into again since); if it fails, the content
   * is kept as a draft, offered again the next time this editor opens.
   */
  const settleSave = useCallback(
    (result: unknown, savedContent: EditorDraftContent) => {
      cancelPending();
      const wasOwned = owned.current;
      owned.current = false;
      if (disabled) return;
      const { kind, entryId, base } = latest.current;
      const startedAt = Date.now();
      void Promise.resolve(result)
        .catch(() => false)
        .then((ok) => {
          if (ok === false) void storeDraft(kind, entryId, base, savedContent);
          else if (wasOwned) void deleteEditorDraft(kind, entryId, startedAt);
        });
    },
    [cancelPending, disabled],
  );

  return { flush, discard, settleSave };
}

/**
 * The drafts of one kind kept on this device, read once. In an encrypted
 * journal they can only be read after it is unlocked, so the read is retried
 * whenever `retryKey` changes (e.g. the entries once decrypted) until it works.
 * Null until read.
 */
export function useStoredDrafts(kind: DraftKind, retryKey: unknown, disabled = false): EditorDraft[] | null {
  const [drafts, setDrafts] = useState<EditorDraft[] | null>(null);
  const done = useRef(false);
  useEffect(() => {
    if (disabled || done.current) return;
    let cancelled = false;
    void loadEditorDrafts(kind, storageServiceV2.getMasterKey(), isE2EEnabled()).then((result) => {
      if (cancelled || result === null || done.current) return;
      done.current = true;
      setDrafts(result);
    });
    return () => {
      cancelled = true;
    };
  }, [kind, retryKey, disabled]);
  return drafts;
}
