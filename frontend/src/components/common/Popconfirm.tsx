import { cloneElement, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, ReactElement } from 'react';

/** 触发器按钮：把浮层开关挂到调用方自己的按钮上，按钮外观与文案仍由调用方决定。 */
type TriggerElement = ReactElement<{
  onClick?: (event: unknown) => void;
  'aria-haspopup'?: 'dialog';
  'aria-expanded'?: boolean;
}>;

export interface PopconfirmProps {
  /** 标题行，例：删除会话 alpha？ */
  title: string;
  /** 正文说明，默认「该操作不可撤销。」 */
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 焦点默认落在取消，确认后关闭再回调；回调里自己负责请求与忙碌态。 */
  onConfirm: () => void;
  children: TriggerElement;
}

const anchorStyle: CSSProperties = { position: 'relative', display: 'inline-flex' };

/** 浮层档阴影与 260px 宽度见设计规范 §4.3；灰阶底 + 深色文字，不做整卡红底。 */
const panelStyle: CSSProperties = {
  position: 'absolute',
  top: 'calc(100% + 6px)',
  right: 0,
  zIndex: 120,
  width: 260,
  padding: 12,
  border: '1px solid var(--border-strong)',
  borderRadius: 'var(--radius)',
  background: 'var(--surface)',
  boxShadow: '0 4px 16px rgba(0, 0, 0, 0.1)',
  textAlign: 'left',
};

const titleStyle: CSSProperties = {
  fontSize: 'var(--font-sm)',
  fontWeight: 600,
  color: 'var(--text)',
  lineHeight: 1.5,
};

const descStyle: CSSProperties = {
  marginTop: 4,
  fontSize: 'var(--font-sm)',
  color: 'var(--muted)',
};

const actionsStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'flex-end',
  gap: 8,
  marginTop: 10,
};

const confirmStyle: CSSProperties = {
  padding: '3px 10px',
  border: '1px solid var(--danger)',
  borderRadius: 'var(--radius-sm)',
  background: 'var(--danger)',
  color: '#ffffff',
  fontSize: 'var(--font-sm)',
  cursor: 'pointer',
};

const cancelStyle: CSSProperties = {
  padding: '3px 10px',
  border: '1px solid var(--border)',
  borderRadius: 'var(--radius-sm)',
  background: 'var(--surface)',
  color: 'var(--text)',
  fontSize: 'var(--font-sm)',
  cursor: 'pointer',
};

/**
 * 应用内删除确认：替换浏览器原生确认框，不改动下游请求语义。
 * 交互：点触发器打开；Esc 或点外部关闭；Tab / Shift+Tab 在「取消」「删除」之间循环；打开时焦点落在取消。
 */
export default function Popconfirm({
  title,
  description = '该操作不可撤销。',
  confirmLabel = '删除',
  cancelLabel = '取消',
  onConfirm,
  children,
}: PopconfirmProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const baseId = useId();
  const titleId = baseId + '-title';
  const descId = baseId + '-desc';

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const focusables = () => [cancelRef.current, confirmRef.current].filter((node): node is HTMLButtonElement => node !== null);

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== 'Tab') return;
      // 焦点锁在两个按钮上循环，不跑到背后的会话列表。
      const order = focusables();
      if (order.length === 0) return;
      event.preventDefault();
      const current = order.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.shiftKey
        ? current <= 0
          ? order.length - 1
          : current - 1
        : current === -1 || current === order.length - 1
          ? 0
          : current + 1;
      order[next].focus();
    }

    function onPointerDown(event: MouseEvent) {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) close();
    }

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    cancelRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, close]);

  const original = children.props.onClick;
  const trigger = cloneElement(children, {
    onClick: (event: unknown) => {
      if (typeof original === 'function') original(event);
      setOpen((prev) => !prev);
    },
    'aria-haspopup': 'dialog',
    'aria-expanded': open,
  });

  return (
    <div className="popconfirm-anchor" ref={anchorRef} style={anchorStyle}>
      {trigger}
      {open ? (
        <div className="wb-popconfirm" role="dialog" aria-labelledby={titleId} aria-describedby={descId} style={panelStyle}>
          <div id={titleId} style={titleStyle}>
            {title}
          </div>
          <div id={descId} style={descStyle}>
            {description}
          </div>
          <div style={actionsStyle}>
            <button ref={cancelRef} type="button" style={cancelStyle} onClick={close}>
              {cancelLabel}
            </button>
            <button
              ref={confirmRef}
              type="button"
              style={confirmStyle}
              onClick={() => {
                close();
                onConfirm();
              }}
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
