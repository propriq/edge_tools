import {
  useEffect,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { usePresence } from "./usePresence";

export interface ModalDialogProps {
  /** Whether the dialog is open. */
  open: boolean;
  /** Optional Escape-key close callback (backdrop clicks NEVER dismiss dialogs). */
  onClose?: () => void;
  /** Guard Escape dismissal while an async action is in progress. Defaults to true. */
  canDismiss?: boolean;
  /** Exit transition duration on GPU-accelerated hosts. */
  exitMs?: number;
  /** Render into document.body via React Portal (useful when triggered inside sheets/overflow containers). */
  portal?: boolean;
  /** Render the dialog surface as a `<form>` element. */
  asForm?: boolean;
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
  /** Extra CSS classes appended to `.modal` (e.g. `"settings"`, `"web-modal"`). */
  className?: string;
  /** Optional inline styles for `.modal` (e.g. custom width / maxWidth). */
  style?: CSSProperties;
  /** Accessible label for screen readers. */
  ariaLabel?: string;
  children: ReactNode;
}

/**
 * Single foundational modal dialog container for the entire workbench.
 *
 * Guarantees across every modal in the app:
 * 1. Unified presence lifecycle (smooth GPU transition on macOS/Windows, instant zero-lag on Linux SW).
 * 2. Strict manual-close contract: clicking or drag-releasing outside the modal NEVER dismisses it.
 * 3. Consistent dialog semantics (`role="dialog"`, `aria-modal="true"`) and non-conflicting Escape support.
 */
export function ModalDialog({
  open,
  onClose,
  canDismiss = true,
  exitMs = 170,
  portal = false,
  asForm = false,
  onSubmit,
  className,
  style,
  ariaLabel,
  children,
}: ModalDialogProps) {
  const presence = usePresence(open, exitMs);

  useEffect(() => {
    if (!open || !onClose || !canDismiss) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, canDismiss]);

  if (!presence.mounted) return null;

  const modalClass = className ? `modal ${className}` : "modal";
  const content = (
    <div className={`layer ${presence.className}`}>
      {asForm ? (
        <form
          className={modalClass}
          style={style}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          onSubmit={onSubmit}
        >
          {children}
        </form>
      ) : (
        <div
          className={modalClass}
          style={style}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
        >
          {children}
        </div>
      )}
    </div>
  );

  return portal && typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}
