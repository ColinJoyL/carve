// Async drop-in replacement for window.confirm().
//
// Why: native confirm() blocks the tab, can't be styled, can't be themed,
// and on some browsers persists across navigations. This module emits a
// "confirm requested" event that the ConfirmDialog component (mounted
// once in Providers) renders into the React tree. Callers stay simple:
//
//   if (!(await confirmAction({ title: "Delete plate?" }))) return;
//   await deletePlate(id);

export interface ConfirmRequest {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

type Resolver = (ok: boolean) => void;

interface PendingConfirm extends ConfirmRequest {
  resolve: Resolver;
}

type Listener = (pending: PendingConfirm | null) => void;

let current: PendingConfirm | null = null;
const listeners = new Set<Listener>();

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}

function emit(): void {
  for (const l of listeners) l(current);
}

export function confirmAction(req: ConfirmRequest): Promise<boolean> {
  // Reject any in-flight prompt — a second confirm request supersedes the
  // first. In practice this should be rare (one delete affordance at a
  // time), but matches the "latest call wins" expectation.
  if (current) {
    current.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    current = { ...req, resolve };
    emit();
  });
}

export function resolveCurrent(ok: boolean): void {
  if (!current) return;
  const c = current;
  current = null;
  emit();
  c.resolve(ok);
}
