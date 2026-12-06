import { ToastList, type ToastMessage } from "../../core/ToastList";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";

export { ToastList, type ToastMessage };

export interface ToastStackProps {
  items?: readonly ToastMessage[];
  onDismiss?: (id: string) => void;
}

function StoreToastStack() {
  const toasts = useWorkbenchStore((s) => s.toasts);
  const dismissToast = useWorkbenchStore((s) => s.dismissToast);
  return <ToastList items={toasts} onDismiss={dismissToast} />;
}

export function ToastStack({ items, onDismiss }: ToastStackProps = {}) {
  if (items !== undefined) {
    return <ToastList items={items} onDismiss={onDismiss} />;
  }
  return <StoreToastStack />;
}
