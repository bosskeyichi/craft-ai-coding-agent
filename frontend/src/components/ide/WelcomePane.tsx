/**
 * 空工作台欢迎页（照 VS Code 关闭全部编辑器后的 Welcome 语义）：
 * 所有标签都关掉时，主区不再显示"最后一个视图"，而是这块可操作的空态：
 * 上面是重新打开视图的入口（活动栏同样常驻），下面是命令历史与快捷键说明。
 *
 * 只读组件：不自己恢复标签、不读存储，所有动作通过回调交给上层。
 */
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';
import { CommandHistory } from './CommandHistory';
import type { CommandHistoryEntry } from './CommandHistory';
import '../../styles/ide.css';

export interface WelcomeShortcut {
  id: string;
  keys: string;
  label: string;
}

export interface WelcomePaneProps {
  /** 可重新打开的视图入口：点一下即重新挂一个标签。 */
  views: readonly { id: string; label: string; icon: IconName }[];
  onOpenView?: (id: string) => void;
  /** 命令历史（复用创新件）；不传则整块不渲染。 */
  history?: readonly CommandHistoryEntry[];
  onRunCommand?: (entry: CommandHistoryEntry) => void;
  onClearHistory?: () => void;
  /** 快捷键说明，默认给四条。 */
  shortcuts?: readonly WelcomeShortcut[];
  /** 新建会话入口。 */
  onNewSession?: () => void;
  /** 标题右侧补充说明。 */
  note?: ReactNode;
  className?: string;
}

const DEFAULT_SHORTCUTS: readonly WelcomeShortcut[] = [
  { id: 'palette', keys: 'Ctrl+K', label: '打开命令面板' },
  { id: 'view', keys: 'Ctrl+1…9', label: '按序号切视图' },
  { id: 'mode', keys: 'Alt+I', label: '循环对话模式' },
  { id: 'help', keys: '?', label: '快捷键帮助' },
];

export function WelcomePane(props: WelcomePaneProps) {
  const shortcuts = props.shortcuts ?? DEFAULT_SHORTCUTS;
  const history = props.history ?? [];
  return (
    <div className={'ide-welcome' + (props.className ? ' ' + props.className : '')}>
      {/*
        视觉顺序按「用户最想做什么」排：标题 → 主操作 → 视图入口 → 快捷键 → 历史。
        原来主按钮排在 11 个视图按钮之后，等于把最重要的动作埋在最下面。
      */}
      <header className="ide-welcome-head">
        <span className="ide-welcome-title">开始一个新的工作</span>
        {props.note ? <span className="ide-welcome-note">{props.note}</span> : null}
      </header>
      <p className="ide-welcome-hint">
        新建一个会话直接对话，或从下面的视图入口打开工作区、编辑器和运行结果。
      </p>

      {props.onNewSession ? (
        <div className="ide-welcome-actions">
          <button type="button" className="ide-btn primary" onClick={props.onNewSession}>
            新建会话
          </button>
        </div>
      ) : null}

      <div className="ide-welcome-views" role="group" aria-label="重新打开视图">
        {props.views.map((view) => (
          <button
            key={view.id}
            type="button"
            className="ide-welcome-view"
            title={'打开' + view.label}
            onClick={() => props.onOpenView?.(view.id)}
          >
            <Icon name={view.icon} size={ICON_SIZES.md} />
            <span>{view.label}</span>
          </button>
        ))}
      </div>

      <section className="ide-welcome-keys" aria-label="常用快捷键">
        <span className="ide-welcome-subtitle">常用快捷键</span>
        <ul className="ide-welcome-key-list">
          {shortcuts.map((item) => (
            <li key={item.id} className="ide-welcome-key">
              <kbd>{item.keys}</kbd>
              <span>{item.label}</span>
            </li>
          ))}
        </ul>
      </section>

      {history.length > 0 || props.onRunCommand ? (
        <CommandHistory
          entries={history}
          onRun={props.onRunCommand}
          onClear={props.onClearHistory}
          title="命令历史"
          className="ide-welcome-history"
        />
      ) : null}
    </div>
  );
}
