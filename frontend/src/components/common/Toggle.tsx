import type { CSSProperties, ReactNode } from 'react';
import { useState } from 'react';

/**
 * 自绘 toggle（设计规范 §4.4）：22×14 轨道、4px 圆角、10×10 白色滑块、120ms 位移。
 * 语义仍是原生 checkbox：label htmlFor 关联、空格切换、Tab 聚焦都由浏览器负责，轨道只是外观。
 */
export interface ToggleProps {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
  disabled?: boolean;
}

const labelStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 8,
  margin: 0,
  fontSize: 'var(--font-sm)',
  color: 'var(--text-body)',
  cursor: 'pointer',
};

const inputStyle: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  border: 0,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
};

function trackStyle(checked: boolean, focused: boolean, disabled: boolean): CSSProperties {
  return {
    position: 'relative',
    flex: '0 0 auto',
    width: 22,
    height: 14,
    borderRadius: 4,
    border: '1px solid ' + (checked ? 'transparent' : 'var(--border-strong)'),
    background: checked ? 'var(--accent)' : 'var(--surface-sunken)',
    opacity: disabled ? 0.5 : 1,
    transition: 'background 120ms ease, border-color 120ms ease',
    outline: focused ? '2px solid var(--accent)' : 'none',
    outlineOffset: 1,
  };
}

function thumbStyle(checked: boolean): CSSProperties {
  return {
    position: 'absolute',
    top: 2,
    left: checked ? 10 : 1,
    width: 10,
    height: 10,
    borderRadius: 2,
    background: '#ffffff',
    transition: 'left 120ms ease',
  };
}

export default function Toggle({ id, checked, onChange, children, disabled = false }: ToggleProps) {
  const [focused, setFocused] = useState(false);
  return (
    <label className="wb-toggle" htmlFor={id} style={labelStyle}>
      <input
        id={id}
        className="wb-toggle-input"
        type="checkbox"
        role="switch"
        aria-checked={checked}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={inputStyle}
      />
      <span className="wb-toggle-track" aria-hidden="true" style={trackStyle(checked, focused, disabled)}>
        <span className="wb-toggle-thumb" style={thumbStyle(checked)} />
      </span>
      <span className="wb-toggle-label">{children}</span>
    </label>
  );
}
