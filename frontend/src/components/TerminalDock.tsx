import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { TerminalViewState } from '../lib/sessionState';

/** 一个终端标签：各标签自带一份终端状态，命令与输出互不串。 */
export interface TerminalTabView {
  id: string;
  title: string;
  terminal: TerminalViewState;
}

/** 终端 dock 的 props：tabs 省略时组件内部自管标签（默认单标签，兼容既有接法）。 */
export interface TerminalDockProps {
  terminal: TerminalViewState;
  running: boolean;
  onChange: (patch: Partial<TerminalViewState>) => void;
  onRun: () => void;
  /** 受控标签列表：传入后组件不再自建标签，切换 / 新增 / 关闭全部回调给上层。 */
  tabs?: TerminalTabView[];
  activeTabId?: string;
  onSelectTab?: (tabId: string) => void;
  onAddTab?: () => void;
  onCloseTab?: (tabId: string) => void;
  /** 标签数上限，默认 6。 */
  maxTabs?: number;
  /** 关闭整个终端 dock（VS Code 面板关闭按钮）。 */
  onCloseDock?: () => void;
  /**
   * 会话标识：变化即把自管标签重置为单标签。
   * 非受控模式下应由上层传入当前宿主会话 id，避免切会话后标签内容串到新会话。
   */
  resetKey?: string;
}

const FIRST_TAB_ID = 'terminal-tab-1';
const DEFAULT_MAX_TABS = 6;

/** 新标签的初始状态：沿用当前 cwd / 超时，输出与退出码清空。 */
function blankTerminal(base: TerminalViewState): TerminalViewState {
  return { ...base, exit: '—', exitKind: 'idle', status: '待执行 · Ctrl+Enter', stdout: '', stderr: '' };
}

/** cwd 摘要：取末段目录名（绝对路径与相对路径同一规则），空值回落到 `.`。 */
function cwdSummary(cwd: string): string {
  const raw = cwd.trim();
  if (!raw) return '.';
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : raw;
}

/** 逐字段比较，避免父侧写回与本地状态无意义互刷。 */
function sameTerminal(a: TerminalViewState, b: TerminalViewState): boolean {
  return (
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.timeout === b.timeout &&
    a.exit === b.exit &&
    a.exitKind === b.exitKind &&
    a.status === b.status &&
    a.stdout === b.stdout &&
    a.stderr === b.stderr
  );
}

/** 底部终端：标签行 + 命令输入 + exit code 徽标，输出按激活标签取用。 */
export default function TerminalDock({
  terminal,
  running,
  onChange,
  onRun,
  tabs,
  activeTabId,
  onSelectTab,
  onAddTab,
  onCloseTab,
  maxTabs = DEFAULT_MAX_TABS,
  onCloseDock,
  resetKey,
}: TerminalDockProps) {
  const controlled = tabs !== undefined;
  const [ownTabs, setOwnTabs] = useState<TerminalTabView[]>(() => [{ id: FIRST_TAB_ID, title: 'bash', terminal }]);
  const [ownActiveId, setOwnActiveId] = useState(FIRST_TAB_ID);
  const seq = useRef(1);
  const prevParent = useRef<TerminalViewState>(terminal);

  // 非受控：父侧写回的结果（执行完成）只落到激活标签，其余标签输出原样保留。
  useEffect(() => {
    if (controlled) {
      prevParent.current = terminal;
      return;
    }
    const prev = prevParent.current;
    prevParent.current = terminal;
    if (sameTerminal(prev, terminal)) return;
    setOwnTabs((list) => {
      const target = list.find((tab) => tab.id === ownActiveId);
      if (!target || sameTerminal(target.terminal, terminal)) return list;
      return list.map((tab) => (tab.id === ownActiveId ? { ...tab, terminal: { ...terminal } } : tab));
    });
  }, [controlled, terminal, ownActiveId]);

  // 会话切换：整体重置为单标签，避免上一会话的命令与输出留在新会话里。
  useEffect(() => {
    if (controlled || resetKey === undefined) return;
    seq.current = 1;
    prevParent.current = terminal;
    setOwnTabs([{ id: FIRST_TAB_ID, title: 'bash', terminal }]);
    setOwnActiveId(FIRST_TAB_ID);
    // 只在会话标识变化时重置；terminal 的普通变化交给上一个 effect，不进依赖。
  }, [controlled, resetKey]);

  const source: TerminalTabView[] = controlled ? (tabs as TerminalTabView[]) : ownTabs;
  // 受控侧尚未给出标签时退回单标签视图，保证终端始终有一屏输出。
  const items: TerminalTabView[] = source.length ? source : [{ id: FIRST_TAB_ID, title: 'bash', terminal }];
  const currentId = controlled ? (activeTabId ?? items[0].id) : ownActiveId;
  const canClose = items.length > 1;

  /** 输入框改动：写回父侧（父侧 terminal 即激活标签视图）并同步本标签快照。 */
  function updateField(patch: Partial<TerminalViewState>) {
    if (!controlled) {
      setOwnTabs((list) => list.map((tab) => (tab.id === ownActiveId ? { ...tab, terminal: { ...tab.terminal, ...patch } } : tab)));
      // 预期父值：这次 patch 由下面的 onChange 落地，避免 effect 把旧父值反向覆盖回来。
      prevParent.current = { ...terminal, ...patch };
    }
    onChange(patch);
  }

  function selectTab(tabId: string) {
    if (controlled) {
      onSelectTab?.(tabId);
      return;
    }
    if (tabId === ownActiveId) return;
    setOwnActiveId(tabId);
    const next = ownTabs.find((tab) => tab.id === tabId);
    if (next) onChange({ ...next.terminal });
  }

  function addTab() {
    if (items.length >= maxTabs) return;
    if (controlled) {
      onAddTab?.();
      return;
    }
    seq.current += 1;
    const id = `terminal-tab-${seq.current}`;
    const fresh: TerminalTabView = {
      id,
      title: `bash ${items.length + 1}`,
      terminal: blankTerminal(terminal),
    };
    setOwnTabs((list) => [...list, fresh]);
    setOwnActiveId(id);
    onChange({ ...fresh.terminal });
  }

  function closeTab(tabId: string) {
    if (items.length <= 1) return;
    if (controlled) {
      onCloseTab?.(tabId);
      return;
    }
    const index = ownTabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const rest = ownTabs.filter((tab) => tab.id !== tabId);
    setOwnTabs(rest);
    if (tabId === ownActiveId) {
      const next = rest[Math.max(0, index - 1)] ?? rest[0];
      setOwnActiveId(next.id);
      onChange({ ...next.terminal });
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!running) onRun();
    }
  }

  return (
    <section
      id="section-terminal"
      className={`terminal-dock${running ? ' busy' : ''}`}
      aria-label="终端"
      aria-busy={running || undefined}
    >
      {/* S9 多标签：每个 tab 自带 exit code 徽标，命令与输出按激活标签取用，互不串。 */}
      <div className="terminal-tabbar" role="tablist" aria-label="终端标签">
        {items.map((tab) => {
          const active = tab.id === currentId;
          return (
            <div key={tab.id} className={`terminal-tab-slot${active ? ' active' : ''}`}>
              <button
                type="button"
                role="tab"
                aria-selected={active}
                className={`terminal-tab${active ? ' active' : ''}`}
                title={tab.title}
                onClick={() => selectTab(tab.id)}
              >
                <span className="terminal-tab-title">{tab.title}</span>
                <span
                  className={`terminal-tab-badge mono${
                    tab.terminal.exitKind === 'ok' ? ' good' : tab.terminal.exitKind === 'bad' ? ' bad' : ''
                  }`}
                >
                  {tab.terminal.exit}
                </span>
              </button>
              {canClose ? (
                <button
                  type="button"
                  className="terminal-tab-close"
                  aria-label={`关闭 ${tab.title}`}
                  onClick={() => closeTab(tab.id)}
                >
                  ×
                </button>
              ) : null}
            </div>
          );
        })}
        <button
          type="button"
          className="terminal-tab-add"
          aria-label="新建终端标签"
          title={`新建终端标签（上限 ${maxTabs}）`}
          disabled={items.length >= maxTabs}
          onClick={addTab}
        >
          +
        </button>
      </div>
      <div className="terminal-head">
        {/* S15（G18）：端点与外壳降级为 title 提示，头部改显本次执行的 cwd 摘要。 */}
        <h2 title="接口：POST /api/terminal · 外壳：bash">终端</h2>
        <span className="muted" title={terminal.cwd}>
          {cwdSummary(terminal.cwd)}
        </span>
        <span className="spacer" />
        <span>exit code</span>
        <span
          className={`mono${terminal.exitKind === 'ok' ? ' good' : terminal.exitKind === 'bad' ? ' bad' : ''}`}
        >
          {terminal.exit}
        </span>
        {/* 面板关闭按钮：固定在头部最右侧，命中区 20×20；关闭后可用工具栏终端按钮或 Ctrl+` 重开。 */}
        {onCloseDock ? (
          <button
            type="button"
            className="terminal-dock-close"
            aria-label="关闭终端面板"
            title="关闭终端面板（Ctrl+`）"
            onClick={onCloseDock}
          >
            <span aria-hidden="true">×</span>
          </button>
        ) : null}
      </div>
      <div className="terminal-controls">
        <label className="sr-only" htmlFor="terminal-command">
          命令
        </label>
        <input
          id="terminal-command"
          type="text"
          spellCheck={false}
          autoComplete="off"
          placeholder={running ? '执行中，等本次命令结束再输入' : '命令，例如 node app.js'}
          value={terminal.command}
          readOnly={running}
          aria-busy={running || undefined}
          onChange={(event) => updateField({ command: event.target.value })}
          onKeyDown={onKeyDown}
        />
        <label className="sr-only" htmlFor="terminal-cwd">
          cwd
        </label>
        <input
          id="terminal-cwd"
          type="text"
          spellCheck={false}
          aria-label="工作目录"
          value={terminal.cwd}
          readOnly={running}
          onChange={(event) => updateField({ cwd: event.target.value })}
        />
        <label className="sr-only" htmlFor="terminal-timeout">
          超时毫秒
        </label>
        <input
          id="terminal-timeout"
          type="text"
          spellCheck={false}
          aria-label="超时毫秒"
          value={terminal.timeout}
          readOnly={running}
          onChange={(event) => updateField({ timeout: event.target.value })}
        />
        <button
          id="terminal-run"
          type="button"
          className="primary"
          onClick={onRun}
          disabled={running}
          title={running ? '执行中，等结果返回后可再次执行' : '执行命令（Ctrl+Enter）'}
        >
          执行
        </button>
      </div>
      <div className="terminal-grid">
        <div className="terminal-pane">
          <div className="terminal-label">
            <span>stdout</span>
            <span className={terminal.exitKind === 'bad' ? 'err' : undefined}>{terminal.status}</span>
          </div>
          <pre className="mono">{terminal.stdout}</pre>
        </div>
        <div className="terminal-pane">
          <div className="terminal-label">
            <span>stderr</span>
            <span>原始输出</span>
          </div>
          <pre className="mono">{terminal.stderr}</pre>
        </div>
      </div>
    </section>
  );
}
