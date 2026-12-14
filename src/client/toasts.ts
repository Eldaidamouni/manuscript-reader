import { useSyncExternalStore } from "react";

export interface Toast {
  id: string;
  title: string;
  detail?: string;
  source?: string;
  tone?: "answer" | "problem";
  href?: string;
  action?: { label: string; run: () => void };
}

let toasts: readonly Toast[] = [];
const listeners = new Set<() => void>();

function change(next: readonly Toast[]) {
  toasts = next;
  listeners.forEach((listener) => listener());
}

export function dismissToast(id: string) {
  change(toasts.filter((toast) => toast.id !== id));
}

/** Show a notice on every screen. One with a time limit leaves by itself. */
export function showToast(toast: Omit<Toast, "id"> & { id?: string }, milliseconds?: number) {
  const id = toast.id ?? crypto.randomUUID();
  const shown = { ...toast, id };
  change([...toasts.filter((known) => known.id !== id), shown].slice(-3));
  // A newer notice with the same id keeps its own time.
  if (milliseconds) setTimeout(() => change(toasts.filter((known) => known !== shown)), milliseconds);
}

export function useToasts() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => toasts);
}
