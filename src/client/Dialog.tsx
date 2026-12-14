import { X } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

export default function Dialog({ title, close, busy = false, wide = false, children }: {
  title: string;
  close: () => void;
  busy?: boolean;
  wide?: boolean;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    // Opening a dialog focuses its first control, which is Close. Prefer the marked field.
    dialog.current?.querySelector<HTMLElement>("[data-first-field]")?.focus();
  }, []);
  return (
    <dialog ref={dialog} className="import-dialog" data-wide={wide} aria-label={title}
      onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}
      onClick={(event) => { if (event.target === dialog.current && !busy) close(); }}>
      <div className="dialog-body">
        <header className="dialog-heading">
          <h2>{title}</h2>
          <button type="button" className="icon-action" aria-label="Close" disabled={busy} onClick={close}><X size={18} /></button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
