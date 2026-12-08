import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";

interface FloatingSaveButtonProps {
  onSave: () => void;
  children: ReactNode;
}

/**
 * Save, docked at the bottom of the screen while the editor's own Save is out
 * of view. Rendered into the body: an animated (transformed) ancestor would
 * otherwise pin the fixed position to itself.
 */
export const FloatingSaveButton = ({ onSave, children }: FloatingSaveButtonProps) => createPortal(
  <div
    className="pointer-events-none fixed inset-x-0 z-40 flex justify-center px-4"
    style={{ bottom: "calc(1rem + var(--safe-area-inset-bottom, 0px))" }}
  >
    <Button onClick={onSave} className="pointer-events-auto h-11 rounded-full px-6 bg-gradient-primary shadow-large">
      {children}
    </Button>
  </div>,
  document.body,
);
