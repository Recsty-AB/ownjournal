import { useEffect, useState, type RefObject } from "react";

/**
 * Whether an open editor should show a floating Save button: the editor is on
 * screen but its own Save button is not (scrolled below a long text, or under
 * the keyboard). Works whatever element does the scrolling.
 */
export function useFloatingSave(
  editorRef: RefObject<HTMLElement>,
  saveBarRef: RefObject<HTMLElement>,
  active: boolean,
): boolean {
  const [editorVisible, setEditorVisible] = useState(false);
  const [saveBarVisible, setSaveBarVisible] = useState(true);

  useEffect(() => {
    if (!active || typeof IntersectionObserver === "undefined") return;
    const editor = editorRef.current;
    const saveBar = saveBarRef.current;
    if (!editor || !saveBar) return;
    const observer = new IntersectionObserver((records) => {
      for (const record of records) {
        if (record.target === editor) setEditorVisible(record.isIntersecting);
        else setSaveBarVisible(record.isIntersecting);
      }
    });
    observer.observe(editor);
    observer.observe(saveBar);
    return () => {
      observer.disconnect();
      setEditorVisible(false);
      setSaveBarVisible(true);
    };
  }, [active, editorRef, saveBarRef]);

  return active && editorVisible && !saveBarVisible;
}
