import { useCallback, useEffect, useRef, useState } from "react";

export type ToastTone = "info" | "ok" | "warn";

export interface ToastMessage {
  id: string;
  title: string;
  detail?: string;
  tone?: ToastTone;
}

export interface ToastListProps {
  items: readonly ToastMessage[];
  onDismiss?: (id: string) => void;
}

export function ToastList({ items, onDismiss }: ToastListProps) {
  if (items.length === 0) return null;

  return (
    <div className="toasts">
      {items.map((t) => (
        <div
          key={t.id}
          className={`toast is-enter ${t.tone || ""}`}
          onClick={onDismiss ? () => onDismiss(t.id) : undefined}
        >
          <b>{t.title}</b>
          {t.detail && <span>{t.detail}</span>}
        </div>
      ))}
    </div>
  );
}

/**
 * Lightweight window-local toast queue for standalone windows (e.g. MQTT workbench)
 * that do not subscribe to the main window Zustand store.
 */
export function useLocalToasts(ttlMs = 2800) {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const seqRef = useRef(1);
  const timersRef = useRef<Map<string, number>>(new Map());

  const dismissToast = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const toast = useCallback(
    (title: string, detail?: string, tone: ToastTone = "info") => {
      const id = `local-toast-${seqRef.current++}`;
      setToasts((prev) => [...prev.slice(-3), { id, title, detail, tone }]);
      const timer = window.setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, ttlMs);
      timersRef.current.set(id, timer);
    },
    [ttlMs],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  return { toasts, toast, dismissToast };
}
