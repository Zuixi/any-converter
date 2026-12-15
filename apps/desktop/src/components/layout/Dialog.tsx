import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "@any-converter/ui";

export interface DialogProps {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  /** Disable ESC when another dialog is stacked above this one. */
  escape?: boolean;
  /** Higher z-index when stacked over another dialog. */
  stacked?: boolean;
}

/**
 * Unified portal modal for the desktop console: focus trap, ESC handling,
 * backdrop click, entrance animations, and consistent 12px card chrome.
 */
export function Dialog({
  title,
  onClose,
  children,
  wide,
  escape = true,
  stacked = false,
}: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const panel = panelRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (escape) {
          event.stopPropagation();
          onClose();
        }
        return;
      }
      if (event.key !== "Tab" || !panel) {
        return;
      }
      const focusables = panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      );
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) {
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      previous?.focus?.();
    };
  }, [onClose, escape]);

  return createPortal(
    <div
      className={`ac-dialog-overlay fixed inset-0 grid place-items-center overflow-y-auto bg-black/50 p-4 ${
        stacked ? "z-[60]" : "z-50"
      }`}
      role="dialog"
      aria-modal="true"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`ac-dialog-panel grid max-h-[88vh] w-full gap-4 overflow-y-auto rounded-xl border bg-background p-5 text-foreground shadow-2xl focus-visible:outline-none ${
          wide ? "max-w-3xl" : "max-w-lg"
        }`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b pb-3">
          <div className="min-w-0 text-[15px] font-semibold leading-snug">{title}</div>
          <button
            type="button"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            onClick={onClose}
            aria-label="close"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export interface ConfirmDialogProps {
  title: ReactNode;
  description: ReactNode;
  detail?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** Unified confirmation dialog replacing browser native `window.confirm()`. */
export function ConfirmDialog({
  title,
  description,
  detail,
  confirmLabel,
  cancelLabel,
  destructive = false,
  busy = false,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <Dialog title={title} onClose={busy ? () => undefined : onCancel} escape={!busy}>
      <p className="text-[13px] leading-relaxed text-muted-foreground">{description}</p>
      {detail}
      <div className="flex justify-end gap-2 pt-1">
        <Button size="sm" variant="outline" disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button
          size="sm"
          variant={destructive ? "destructive" : "default"}
          disabled={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
