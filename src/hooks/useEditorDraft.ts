import { useCallback, useEffect, useRef, useState } from "react";
import { storageServiceV2 } from "@/services/storageServiceV2";
import { isE2EEnabled } from "@/utils/encryptionModeStorage";
import {
  deleteEditorDraft,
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
  /** The editor is open. */
  active: boolean;
  /** The content differs from what is saved (for a new entry: holds something). */
  dirty: boolean;
  content: EditorDraftContent;
  /** No drafts at all (demo). */
  disabled?: boolean;
}

const storeDraft = (kind: DraftKind, entryId: string | null, content: EditorDraftContent) =>
  saveEditorDraft(kind, entryId, content, storageServiceV2.getMasterKey(), isE2EEnabled());

/**
 * Keeps an editor's unsaved content as a local draft while the user types
 * (debounced), and writes it at once when the app is hidden, the page is
 * closed or the editor unmounts. The draft goes once the edit is saved or
 * discarded.
 */
export function useEditorDraft({ kind, entryId, active, dirty, content, disabled = false }: UseEditorDraftOptions) {
  const latest = useRef({ kind, entryId, content, dirty, enabled: active && !disabled });
  latest.current = { kind, entryId, content, dirty, enabled: active && !disabled };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether this editor may have a draft stored, so an edit undone back to the
  // saved text removes it.
  const stored = useRef(false);

  const cancelPending = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const flush = useCallback(() => {
    cancelPending();
    const { kind, entryId, content, dirty, enabled } = latest.current;
    if (!enabled) return;
    if (dirty) {
      stored.current = true;
      void storeDraft(kind, entryId, content);
    } else if (stored.current) {
      stored.current = false;
      void deleteEditorDraft(kind, entryId);
    }
  }, [cancelPending]);

  useEffect(() => {
    if (!active || disabled) return;
    cancelPending();
    timer.current = setTimeout(flush, DRAFT_SAVE_DELAY_MS);
  }, [active, disabled, dirty, content, flush, cancelPending]);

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
    stored.current = false;
    const { kind, entryId } = latest.current;
    if (!disabled) void deleteEditorDraft(kind, entryId);
  }, [cancelPending, disabled]);

  /**
   * Call when the editor hands its content to onSave. The draft goes once the
   * save succeeds (unless typed into again since); if it fails, the content
   * is kept as a draft to restore.
   */
  const settleSave = useCallback(
    (result: unknown, savedContent: EditorDraftContent) => {
      cancelPending();
      stored.current = false;
      if (disabled) return;
      const { kind, entryId } = latest.current;
      const startedAt = Date.now();
      void Promise.resolve(result)
        .catch(() => false)
        .then((ok) => {
          if (ok === false) void storeDraft(kind, entryId, savedContent);
          else void deleteEditorDraft(kind, entryId, startedAt);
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
