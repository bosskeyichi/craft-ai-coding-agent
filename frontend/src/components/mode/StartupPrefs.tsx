/**
 * 启动偏好卡片：一个显式开关 + 一句「关掉不会删缓存」的说明 + 主动清除动作。
 *
 * 照需求方 19:35 反馈落地：默认干净启动（只显示空态），要恢复上次会话得自己开。
 * 受控组件：值从上层来、变更回调出去；清除快照是显式二次确认的动作，不静默执行。
 */
import { useState } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import { STARTUP_PREF_COPY } from './startup';
import type { StartupPrefs } from './startup';
import './mode.css';

export interface StartupPrefsCardProps {
  prefs: StartupPrefs;
  onChange: (prefs: StartupPrefs) => void;
  /** 用户主动清除本地快照；不传则不显示该动作。 */
  onClearSnapshot?: () => void;
  /** 清除完成后上层回传的提示文案。 */
  clearNote?: string;
  className?: string;
}

export default function StartupPrefsCard({ prefs, onChange, onClearSnapshot, clearNote, className }: StartupPrefsCardProps) {
  const [confirming, setConfirming] = useState(false);
  const on = prefs.restoreSnapshot;
  return (
    <section className={'mode-startup' + (className ? ' ' + className : '')} aria-label="启动偏好">
      <header className="mode-startup-head">
        <span className="mode-startup-title">启动</span>
        <span className={'mode-startup-state' + (on ? ' on' : '')}>{on ? '恢复上次会话' : '干净启动'}</span>
      </header>

      <label className="mode-startup-row">
        <input
          type="checkbox"
          checked={on}
          onChange={(event) => onChange({ ...prefs, restoreSnapshot: event.target.checked })}
        />
        <span className="mode-startup-label">{STARTUP_PREF_COPY.title}</span>
      </label>

      <p className="mode-startup-note">{on ? STARTUP_PREF_COPY.on : STARTUP_PREF_COPY.off}</p>
      {on ? null : <p className="mode-startup-keep">{STARTUP_PREF_COPY.keepNote}</p>}

      {onClearSnapshot ? (
        <div className="mode-startup-clear">
          {confirming ? (
            <>
              <span className="mode-startup-warn">清除后本次会话无法恢复，确定？</span>
              <button
                type="button"
                className="mode-startup-danger"
                onClick={() => { onClearSnapshot(); setConfirming(false); }}
              >
                确认清除
              </button>
              <button type="button" className="mode-startup-cancel" onClick={() => setConfirming(false)}>取消</button>
            </>
          ) : (
            <button type="button" className="mode-startup-clear-btn" onClick={() => setConfirming(true)}>
              <Icon name="close" size={ICON_SIZES.md} />
              清除本地快照
            </button>
          )}
          {clearNote ? <span className="mode-startup-done">{clearNote}</span> : null}
        </div>
      ) : null}
    </section>
  );
}
