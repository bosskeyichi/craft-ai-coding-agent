import { createContext, useCallback, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from './icons';
import type { IconName } from './icons';

type ToastKind = 'info' | 'ok' | 'error';
interface ToastItem { id: number; kind: ToastKind; text: string }

const ToastContext = createContext<(text: string, kind?: ToastKind) => void>(() => {});
export const useToast = () => useContext(ToastContext);

const ICONS: Record<ToastKind, IconName> = { info: 'panel', ok: 'check', error: 'error' };

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((text: string, kind: ToastKind = 'info') => {
    const id = Date.now() + Math.random();
    setItems((prev) => [...prev, { id, kind, text }]);
    window.setTimeout(() => setItems((prev) => prev.filter((item) => item.id !== id)), 3200);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="wb-toast-stack" role="status" aria-live="polite" aria-atomic="false">
        {items.map((item) => (
          <div key={item.id} className={'wb-toast ' + item.kind}>
            <Icon name={ICONS[item.kind]} size={ICON_SIZES.md} />
            <span>{item.text}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
