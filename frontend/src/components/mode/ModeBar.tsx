/**
 * 输入框下方的模式切换条：照 CodeBuddy 官方位置——对话输入区下方一排 Ask/Plan/Craft。
 *
 * 受控组件：模式值由上层持有，这里只回调意图。右侧常驻当前模式的一句话说明，
 * 让「现在按下去会发生什么」不用点开就知道。快捷键 Alt+I 的提示固定在最右。
 */
import Icon, { ICON_SIZES } from '../common/icons';
import type { ChatMode } from './chatMode';
import { CHAT_MODE_OPTIONS, modeOption } from './chatMode';
import './mode.css';

export interface ModeBarProps {
  mode: ChatMode;
  onChange: (mode: ChatMode) => void;
  /** 生成中/运行中：只显示不支持切换，避免半途换模式。 */
  disabled?: boolean;
  /** 覆盖右侧说明文字；不传则用当前模式的 hint。 */
  hint?: string;
  className?: string;
}

export default function ModeBar({ mode, onChange, disabled, hint, className }: ModeBarProps) {
  const current = modeOption(mode);
  return (
    <div className={'mode-bar' + (className ? ' ' + className : '')}>
      <div className="mode-bar-group" role="group" aria-label="对话模式">
        {CHAT_MODE_OPTIONS.map((item) => {
          const isActive = item.id === mode;
          return (
            <button
              key={item.id}
              type="button"
              className={'mode-bar-btn' + (isActive ? ' active' : '')}
              aria-pressed={isActive}
              disabled={disabled}
              title={item.label + '：' + item.hint}
              data-mode={item.id}
              onClick={() => onChange(item.id)}
            >
              <Icon name={item.icon} size={ICON_SIZES.md} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
      <span className="mode-bar-hint" title={hint ?? current.hint}>
        {hint ?? current.hint}
      </span>
      <span className="mode-bar-keys" aria-hidden="true">
        <kbd>Alt</kbd>
        <kbd>I</kbd>
      </span>
    </div>
  );
}
