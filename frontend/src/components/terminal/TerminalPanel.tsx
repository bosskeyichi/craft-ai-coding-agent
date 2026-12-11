import { useCallback, useState } from 'react';
import PtyTerminal from './PtyTerminal';
import TerminalDock from '../TerminalDock';
import type { TerminalViewState } from '../../lib/sessionState';

/**
 * 终端面板：两个标签，两种语义，都保留。
 *
 * - 「PowerShell」—— 真 PTY（xterm.js + 后端 ConPTY）。有提示符、cd 会保持、
 *   能跑交互式程序、Ctrl+C 能中断。给人交互用。
 * - 「命令执行」—— 复用内核 bash（/api/terminal）。一次性、有超时、返回
 *   结构化 exit_code（0 通过 / 非 0 失败 / 124 超时）。给「跑一条命令看结果」用，
 *   也是 Agent 验证语义在界面上的手动入口。
 *
 * 为什么两个都要：它们的输出形态根本不同 —— PTY 是字节流（含 ANSI），
 * 执行器是 {exit_code, stdout, stderr, duration_ms}。把执行器塞进 xterm
 * 会丢掉退出码这个最关键的信息，把 PTY 塞进执行器则失去交互能力。
 */

export type TerminalTabKind = 'pty' | 'exec';

export interface TerminalPanelProps {
  /** 执行器标签的终端状态（命令 / cwd / 超时 / 输出）。 */
  terminal: TerminalViewState;
  running: boolean;
  onChange: (patch: Partial<TerminalViewState>) => void;
  onRun: () => void;
  onCloseDock?: () => void;
  resetKey?: string;
  /** 初始标签，默认 PTY。 */
  defaultTab?: TerminalTabKind;
}

export default function TerminalPanel({
  terminal,
  running,
  onChange,
  onRun,
  onCloseDock,
  resetKey,
  defaultTab = 'pty',
}: TerminalPanelProps) {
  const [tab, setTab] = useState<TerminalTabKind>(defaultTab);
  // PTY 连接状态由标签行显示：子组件回报，不再自己画一行标题。
  const [ptyStatus, setPtyStatus] = useState<'connecting' | 'ready' | 'closed' | 'failed'>('connecting');
  const [ptyShell, setPtyShell] = useState('');
  const onPtyStatus = useCallback((status: typeof ptyStatus, shell: string) => {
    setPtyStatus(status);
    setPtyShell(shell);
  }, []);
  const ptyBadge =
    ptyStatus === 'ready'
      ? { text: (ptyShell === 'pwsh' ? 'PowerShell 7' : 'PowerShell 5.1') + ' · 已连接', tone: 'ok' }
      : ptyStatus === 'connecting'
        ? { text: '连接中…', tone: 'idle' }
        : ptyStatus === 'failed'
          ? { text: '连接失败', tone: 'bad' }
          : { text: '已关闭', tone: 'idle' };

  return (
    <div className="terminal-panel" id="section-terminal">
      <div className="terminal-panel-tabs" role="tablist" aria-label="终端标签">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'pty'}
          className={'terminal-panel-tab' + (tab === 'pty' ? ' active' : '')}
          onClick={() => setTab('pty')}
          title="交互式 PowerShell：有提示符、cd 保持、可跑交互式程序"
        >
          PowerShell
        </button>
        <span className={'pty-badge ' + ptyBadge.tone} aria-live="polite">
          {ptyBadge.text}
        </span>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'exec'}
          className={'terminal-panel-tab' + (tab === 'exec' ? ' active' : '')}
          onClick={() => setTab('exec')}
          title="一次性执行：返回退出码与 stdout/stderr，适合验证命令"
        >
          命令执行
        </button>
        <span className="terminal-panel-spacer" />
        {onCloseDock ? (
          <button type="button" className="ide-btn" title="关闭终端面板" onClick={onCloseDock}>
            关闭
          </button>
        ) : null}
      </div>
      <div className="terminal-panel-body">
        {/*
         * 两个标签都保持挂载、只切换可见性：
         * PTY 一旦卸载就会断开 WebSocket 并杀掉 shell，切回去要重连、历史全丢；
         * 执行器的输出也会清空。用 display 切换而不是条件渲染。
         */}
        <div className="terminal-panel-pane" style={{ display: tab === 'pty' ? 'flex' : 'none' }}>
          <PtyTerminal cwd="" resetKey={resetKey} embedded onStatus={onPtyStatus} />
        </div>
        <div className="terminal-panel-pane" style={{ display: tab === 'exec' ? 'flex' : 'none' }}>
          <TerminalDock
            terminal={terminal}
            running={running}
            onChange={onChange}
            onRun={onRun}
            resetKey={resetKey}
          />
        </div>
      </div>
    </div>
  );
}
