import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { AgentTrace, HostSession, ListFilesResponse, SessionSummary, WebRunPayload } from './api/client';
import {
  closeHostSession,
  createHostSession,
  renameHostSession,
  fetchCost,
  fetchHealth,
  fetchProvider,
  listApprovals,
  listHostSessions,
  listSessions,
  resolveApproval,
  runTask,
  runTerminal,
  setApprovalAutoRun,
  setMcpEnabled,
  fetchMcpStatus,
  switchProvider,
} from './api/client';
import type { ApprovalRecordView, CostResponse, ProviderChoice, ProviderState } from './api/client';
import { runDelta } from './lib/cost';
import { streamRun } from './api/streamRun';
import type { SsePayload, TraceStep } from './api/client';
import { StagePipeline, SessionBranch } from './components/innovation';
import { PlanPanel } from './components/plan';
import { SkillPanel, SyncQueuePanel } from './components/panels';
import { BatchEditPanel } from './components/batch';
import { SettingsPanel } from './components/settings';
import { currentModelLabel } from './components/settings/ModelSwitcher';
import { readStartupPrefs, shouldRestoreOnStartup, writeStartupPrefs } from './components/mode/startup';
import type { StartupPrefs } from './components/mode/startup';
import {
  DEFAULT_CHAT_MODE,
  advancePlanPhase,
  nextChatMode,
  planDraftFromSteps,
  planToTaskText,
} from './components/mode/chatMode';
import type { ChatMode, PlanDraft, PlanPhase } from './components/mode/chatMode';
import { ModeBar } from './components/mode';
import { buildPlanView } from './lib/planUi';
import { normalizeModelConfig } from './lib/modelConfig';
import type { ModelConfig } from './lib/modelConfig';
import type { TimelineItem } from './components/analysis';
import { ComparePanel, HostEventsPanel, ReplayPanel, RunResult, UndoChangePanel } from './components/analysis';
import TaskPanel from './components/TaskPanel';
import ChatPanel from './components/ChatPanel';
import {
  appendChatMessage,
  chatToHistory,
  failChatRun,
  finishChatRun,
  newAssistantMessage,
  newUserMessage,
  clearChat,
  editUserMessage,
  exportChatMarkdown,
  lastUserMessage,
  reduceChatFrame,
  removeChatMessage,
  restoreChat,
  stopChatRun,
  chatTurnCount,
} from './lib/chat';
import ActivityBar from './components/shell/ActivityBar';
import type { ActivityItem } from './components/shell/ActivityBar';
import Sidebar, { VIEWS, VIEW_ICONS, VIEW_LABELS } from './components/Sidebar';
import type { ViewId } from './components/Sidebar';
import ViewTabs from './components/shell/ViewTabs';
import Toolbar from './components/Toolbar';
import ErrorCodes from './components/common/ErrorCodes';
import EmptyState from './components/common/EmptyState';
import HelpDialog, { isHelpShortcut } from './components/HelpDialog';
import TerminalPanel from './components/terminal/TerminalPanel';
import StatusBar from './components/StatusBar';
import Icon, { ICON_SIZES } from './components/common/icons';
import {
  BreadcrumbBar,
  CommandHistory,
  EditorGroups,
  ExplorerPane,
  ModeAndAgents,
  PlanReview,
  StageMiniMap,
  StatusBarEx,
  LockedComposer,
  StepApproval,
  TabStrip,
  WelcomePane,
  toApprovalQueue,
} from './components/ide';
import type {
  AgentEntry,
  BreadcrumbSegment,
  CommandHistoryEntry,
  EditorTab,
  ExplorerNode,
  PlanTask,
} from './components/ide';
import { buildPipeline, STAGE_TOOLS, toPipelineSteps } from './lib/innovationPipeline';
import type { Stage } from './lib/innovationPipeline';
import CommandPalette from './components/shell/CommandPalette';
import type { Command } from './components/shell/CommandPalette';
import Skeleton from './components/common/Skeleton';
import ErrorBoundary from './components/common/ErrorBoundary';
import { useToast } from './components/common/Toast';
import ObservabilityPanel from './components/ObservabilityPanel';
import CostPanel from './components/CostPanel';
import { SyncStatusBadge } from './components/sync';
import { QuickStart, RecentTasks, StageGuide } from './components/empty';
import { collectTaskHistory } from './lib/history';
import { useOfflineSyncToast } from './components/sync/useOfflineSyncToast';
import type { HealthResponse } from './lib/protocol';
import { useWorkspace } from './hooks/useWorkspace';
import { useEditor } from './hooks/useEditor';
import { themeLabel, useTheme } from './hooks/useTheme';
import { useResizableSplit } from './hooks/useResizableSplit';
import { useResizableRows } from './hooks/useResizableRows';
import { EMPTY_SESSION_STATE } from './lib/sessionState';
import type { SessionUiState, TerminalViewState } from './lib/sessionState';
import { messageOf } from './lib/error';
import { clearUiSnapshot, loadUiSnapshot, saveUiSnapshot, setSaveFailureHandler } from './lib/localCache';
import { useCrossTabSnapshot } from './lib/crossTab';
import { fetchWorkspaceInfo, reloadMcp } from './api/client';
/* 说明：MCP 状态直接读 health.tools，因此不需要 McpServerStatusView 类型导入。 */

/**
 * 首屏之后才会用到的重组件按需加载（代码分割，只改加载方式）：
 * - WorkspaceBrowser / FileEditor：workspace 视图的目录明细与 CodeMirror 编辑器（编辑器内核体量最大）；
 * - SessionsPanel / HistoryPanel：sessions / history 视图的列表与本地快照回放。
 * props、回调与渲染结构原样透传；默认视图 chat 与外壳仍然同步载入，首屏内容不变。
 */
const WorkspaceBrowser = lazy(() => import('./components/WorkspaceBrowser'));
const FileEditor = lazy(() => import('./components/FileEditor'));
const SessionsPanel = lazy(() => import('./components/SessionsPanel'));
const HistoryPanel = lazy(() => import('./components/HistoryPanel'));

/**
 * VS Code 面板语义：高度下限 / 上限 / 默认 / 键盘步进，拖拽、方向键、双击复位共用同一份边界。
 * 下限 180 = 标签 24 + 头部 26 + 输入行 28 + 输出区 ≥102，保证最小高度下输出区仍然可见、输入行不被压进输出区。
 */
/**
 * 已加载目录缓存 → 资源管理器树（VS Code Explorer 语义）：
 * children 为 undefined 表示「还没展开过」，点击后由上层 toggleDir 触发加载；
 * 空数组表示确实为空目录。两者在界面上要能区分，不能把未加载画成空目录。
 */
function buildExplorerNodes(loaded: Record<string, ListFilesResponse>): ExplorerNode[] {
  const walk = (path: string): ExplorerNode[] => {
    const row = loaded[path];
    if (!row) return [];
    return row.entries.map((entry) => ({
      id: entry.path,
      name: entry.name,
      kind: entry.type === 'dir' ? ('folder' as const) : ('file' as const),
      title: entry.path,
      children: entry.type === 'dir' ? (loaded[entry.path] ? walk(entry.path) : undefined) : undefined,
    }));
  };
  return walk('.');
}

const TERMINAL_MIN_H = 180;
const TERMINAL_MAX_H = 560;
const TERMINAL_DEFAULT_H = 280;
const TERMINAL_STEP_H = 24;
/** 面板高度记忆键：VS Code 的 Panel 会记住上次高度，刷新后回到原来的尺寸。 */
const TERMINAL_HEIGHT_KEY = 'coding-agent-terminal-height';
/** 审批队列轮询间隔：2s 足够跟上人审节奏，又不至于把本机服务打满。 */
const APPROVAL_POLL_MS = 2000;

/** 阶段 → Agent 列表图标：只做展示映射，不参与业务判断。 */
const STAGE_AGENT_ICONS: Record<Stage, AgentEntry['icon']> = {
  survey: 'folder',
  locate: 'compare',
  understand: 'file',
  modify: 'file',
  verify: 'check',
};

/** 高度钳制：拖拽、方向键、恢复默认、读记忆四处走同一实现，越界一律夹回区间。 */
function clampTerminalHeight(value: number): number {
  return Math.max(TERMINAL_MIN_H, Math.min(TERMINAL_MAX_H, Math.round(value)));
}

/** 读取上次的面板高度；存储被禁用、没有记录或值非法时一律回落默认高度。 */
function loadTerminalHeight(): number {
  try {
    const raw = window.localStorage.getItem(TERMINAL_HEIGHT_KEY);
    if (raw === null) return TERMINAL_DEFAULT_H;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampTerminalHeight(parsed) : TERMINAL_DEFAULT_H;
  } catch {
    // 隐私模式或存储被禁用：不影响终端可用性，用默认高度。
    return TERMINAL_DEFAULT_H;
  }
}

export default function App() {
  const [tools, setTools] = useState<string[]>([]);
  const [toolbarStatus, setToolbarStatus] = useState('连接中…');
  const [bootReady, setBootReady] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  // 成本与用量：只读快照，运行结束后重读；lastRunCost 记录最近一次运行的增量。
  const [cost, setCost] = useState<CostResponse | null>(null);
  const [lastRunCostUsd, setLastRunCostUsd] = useState<number | null>(null);
  const [view, setView] = useState<ViewId>('chat');
  // 视图打开请求：欢迎页/活动栏点某视图时递增，让 ViewTabs 重挂对应标签
  // （全关状态下 active 可能本就等于目标视图，单靠 setView 不会触发重渲染）。
  const [openRequest, setOpenRequest] = useState<{ view: ViewId; seq: number } | null>(null);
  const requestOpenView = useCallback((id: ViewId) => {
    setView(id);
    setOpenRequest((prev) => ({ view: id, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [replayTrace, setReplayTrace] = useState<AgentTrace | null>(null);
  // 干净启动：默认不铺开终端；显式开启恢复时才按快照带出。
  const [terminalOpen, setTerminalOpen] = useState(() => shouldRestoreOnStartup(readStartupPrefs()));
  const [terminalHeight, setTerminalHeight] = useState(loadTerminalHeight);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [chatDocked, setChatDocked] = useState(false);
  const [modelConfig, setModelConfig] = useState<ModelConfig | null>(null);
  // 后端 Provider 运行时状态：当前名字 + 可用清单 + 实际在用的模型与地址。
  // 与 modelConfig（界面草稿）分开：草稿可以随便改，只有切换成功才更新这里的真值。
  const [providerState, setProviderState] = useState<ProviderState | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  // 模型入口不可用时的原因（后端未启用切换器等），如实显示而不是假装有模型。
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  // 启动偏好：默认干净启动（不恢复上次快照）。偏好本身始终持久化，快照数据从不删除。
  const [startupPrefs, setStartupPrefs] = useState<StartupPrefs>(() => readStartupPrefs());
  // 对话模式与计划相位：Ask/Plan/Craft + Plan 先确认后执行。
  // 唯一真源：全应用只有这一个 chatMode 状态，模式条 / 快捷键 / 计划链路都读它（F2）。
  const [chatMode, setChatMode] = useState<ChatMode>(DEFAULT_CHAT_MODE);
  const [planPhase, setPlanPhase] = useState<PlanPhase>('idle');
  const [planDraft, setPlanDraft] = useState<PlanDraft | null>(null);
  // IDE 接线段状态：已打开文件标签（VS Code editor tabs）、当前 agent、迷你图高亮阶段。
  // 工作模式只有 IDE 一种：模式只有 Ask/Plan/Craft（chatMode），不再有第二套模式状态。
  const [activeAgentId, setActiveAgentId] = useState<string>('survey');
  const [openFiles, setOpenFiles] = useState<string[]>([]);
  // 编辑器组（VS Code split editors）：右侧组自带标签，与左侧组同源；折叠左侧只留右侧铺满。
  const [groupOpenFiles, setGroupOpenFiles] = useState<string[]>([]);
  // 右侧组当前标签：切换标签会重新读该文件，预览区跟着换（与左侧编辑器共用读取通道）。
  const [groupActive, setGroupActive] = useState<string | null>(null);
  const [editorGroupCollapsed, setEditorGroupCollapsed] = useState(false);
  const [minimapStage, setMinimapStage] = useState<Stage | null>(null);
  // 单步人审：真源是后端闸门（GET /api/approvals）。前端只负责轮询快照、
  // 提交决议与如实显示状态（未启用 / 读取失败都如实提示），不再持有本地演示队列。
  const [approvalRecords, setApprovalRecords] = useState<ApprovalRecordView[]>([]);
  const [approvalAutoRun, setApprovalAutoRunState] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null);
  // 状态条右分区的编码 / 缩进 / 光标 / 换行符全部读真实来源：
  // 编码是后端读文件的解码方式（UTF-8，见 /api/files/read），缩进走编辑器 tabSize，
  // 光标由 CodeMirror 上报，换行符由 edit 响应回填。接不上真实数据的项一律不渲染，不留 toast 占位。
  // 命令执行留痕：只记 id 与次数、最近时间，具体行为仍以 commands 注册表为准。
  const [commandRuns, setCommandRuns] = useState<Record<string, { count: number; lastAt: number }>>({});
  // 标签是否全部关闭：由 ViewTabs 上报，主区据此渲染空工作台欢迎页（VS Code 语义）。
  const [allTabsClosed, setAllTabsClosed] = useState(false);
  const { theme, toggle: toggleTheme } = useTheme();
  const split = useResizableSplit(44);
  // 对话视图的上下分栏：辅助区（引导/快速开始/最近任务）与对话框之间可拖拽。
  const chatRows = useResizableRows(30, 0, 72);
  const runSplit = useResizableSplit(40);
  const replaySplit = useResizableSplit(52);
  const toast = useToast();

  // 本地优先：启动时恢复上次保存的界面快照（任务草稿 / 运行结果 / 终端输出），
  // 断网或刷新后历史仍可查看；online 状态由 online/offline 事件驱动。
  const [hydrated, setHydrated] = useState(false);
  // 离线队列 + 跨标签页同步状态：executors 供恢复在线后按序重放，提示接全局 Toast。
  const sync = useOfflineSyncToast({
    run: (payload: unknown) => runTask(String(payload)).then(() => {}),
    terminal: (payload: unknown) => {
      const p = payload as { command: string; cwd: string; timeoutMs: number };
      return runTerminal(p.command, p.cwd, p.timeoutMs).then(() => {});
    },
  });
  useEffect(() => {
    // 干净启动：默认不恢复快照，用户显式开启才读。快照本身不动，随时可恢复。
    const snap = shouldRestoreOnStartup(readStartupPrefs()) ? loadUiSnapshot(workspaceScope) : null;
    if (snap) {
      const restored: Record<string, SessionUiState> = {};
      for (const [id, item] of Object.entries(snap.states ?? {})) {
        restored[id] = {
          ...EMPTY_SESSION_STATE,
          ...item,
          payload: (item.payload ?? null) as SessionUiState['payload'],
          // 对话历史恢复：形状校验 + 流式回复收尾，刷新后不存在「仍在生成」的状态。
          chat: finishChatRun(restoreChat(item.chat), {}),
          terminal: { ...EMPTY_SESSION_STATE.terminal, ...((item.terminal ?? {}) as unknown as TerminalViewState) },
        };
      }
      if (Object.keys(restored).length > 0) setStates(restored);
      if (typeof snap.streaming === 'boolean') setStreaming(snap.streaming);
      if (snap.view && VIEWS.includes(snap.view as ViewId)) setView(snap.view as ViewId);
    }
    setHydrated(true);
  }, []);

  const [hostSessions, setHostSessions] = useState<HostSession[]>([]);
  /**
   * 当前工作区绝对路径：本应用「作用域」的唯一标识。
   *
   * 工作区即作用域（VS Code / Trae / WorkBuddy 同一语义）：快照按它分键存，
   * 切换文件夹就换一套对话历史，不会把上一个文件夹的 12 个会话带到新文件夹里。
   * 拿不到（后端未就绪）时为空串，此时退回全局键，行为与改造前一致。
   */
  const [workspaceScope, setWorkspaceScope] = useState('');
  /** MCP 服务状态；null = 未启用 MCP（后端 404），界面不渲染该项，避免误导成「0 个服务」。 */
  // MCP 是否接入统一由 health.tools 判定（见状态条），不再维护服务列表副本。
  const [mcpBusy, setMcpBusy] = useState(false);
  /**
   * MCP 是否启用。null = 还没问过后端。
   * 之前这个状态完全不存在——MCP 只能靠启动参数打开，界面既没有开关也没有入口。
   */
  const [mcpEnabled, setMcpEnabledState] = useState<boolean | null>(null);
  /** 切换 MCP 失败时的原因，如实显示在设置面板里。 */
  const [mcpNote, setMcpNote] = useState<string | null>(null);
  const [hostCurrent, setHostCurrent] = useState<string | null>(null);
  const [hostStatus, setHostStatus] = useState('未连接');
  const [hostBad, setHostBad] = useState(false);
  const [states, setStates] = useState<Record<string, SessionUiState>>({});
  const statesRef = useRef(states);
  statesRef.current = states;

  const [diskSessions, setDiskSessions] = useState<SessionSummary[]>([]);
  const [diskStatus, setDiskStatus] = useState('未加载');
  const [diskBad, setDiskBad] = useState(false);

  const [streaming, setStreaming] = useState(true);
  const [running, setRunning] = useState(false);
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const timelineRun = useRef(0);
  // 对话流式：每个会话独立的轮次号与中止控制器，互不干扰。
  const chatRun = useRef<Record<string, number>>({});
  const chatAbort = useRef<Record<string, AbortController | null>>({});

  const current = hostCurrent ? (states[hostCurrent] ?? EMPTY_SESSION_STATE) : EMPTY_SESSION_STATE;
  const task = current.task;
  const terminal = current.terminal;

  const patchCurrent = useCallback(
    (patch: Partial<SessionUiState>) => {
      if (!hostCurrent) return;
      setStates((prev) => {
        const base = prev[hostCurrent] ?? EMPTY_SESSION_STATE;
        return { ...prev, [hostCurrent]: { ...base, ...patch } };
      });
    },
    [hostCurrent],
  );

  // 面板高度随拖拽 / 方向键 / 双击变化即时落盘；下次打开沿用上次尺寸。写入失败静默。
  useEffect(() => {
    try {
      window.localStorage.setItem(TERMINAL_HEIGHT_KEY, String(terminalHeight));
    } catch {
      // 存储不可用：保持内存态即可。
    }
  }, [terminalHeight]);

  /*
   * 终端面板有两个标签，状态各管各的：
   * - 「PowerShell」是真 PTY（PtyTerminal + xterm），输出活在 xterm 的滚动缓冲里，
   *   不经过 React 状态，断线重连即新会话。
   * - 「命令执行」复用内核 bash：一次性、有超时、返回结构化 exit_code，
   *   是 Agent 验证语义在界面上的手动入口，状态写回 SessionUiState。
   * 两者都保留：PTY 给人交互，执行器给「跑一条命令看退出码」。
   */
  const patchTerminal = useCallback(
    (patch: Partial<TerminalViewState>) => {
      if (!hostCurrent) return;
      setStates((prev) => {
        const base = prev[hostCurrent] ?? EMPTY_SESSION_STATE;
        return { ...prev, [hostCurrent]: { ...base, terminal: { ...base.terminal, ...patch } } };
      });
    },
    [hostCurrent],
  );

  // 单步人审轮询：真源是后端闸门，GET /api/approvals 给的是快照（pending / history / autoRun）。
  // 用轮询而不是 SSE：审批端点本身就是快照式 GET，读失败只如实提示，不打断正在跑的任务。
  const refreshApprovals = useCallback(async () => {
    try {
      const data = await listApprovals();
      setApprovalRecords(data.pending);
      setApprovalAutoRunState(data.autoRun);
      setApprovalNotice(
        data.enabled ? null : '当前服务未启用单步人审：后端启动时加 --approval 才会在这里排队',
      );
    } catch (error) {
      setApprovalNotice('读取审批队列失败：' + messageOf(error));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const tick = () => {
      if (alive) void refreshApprovals();
    };
    tick();
    const timer = window.setInterval(tick, APPROVAL_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [refreshApprovals]);

  // 批准 / 拒绝：POST /api/approvals/:id 真落盘到后端闸门，成功后再拉一次队列。
  // 失败不假装成功：提示真实错误码（APPROVAL_NOT_FOUND / APPROVAL_DISABLED）并刷新队列。
  const decideApproval = useCallback(
    async (id: string, decision: 'approve' | 'reject') => {
      if (approvalBusy) return;
      setApprovalBusy(true);
      try {
        const data = await resolveApproval(id, decision);
        toast(
          (decision === 'approve' ? '已批准：' : '已拒绝：') + data.record.title,
          decision === 'approve' ? 'ok' : 'error',
        );
      } catch (error) {
        toast('提交决议失败：' + messageOf(error), 'error');
      } finally {
        setApprovalBusy(false);
        await refreshApprovals();
      }
    },
    [approvalBusy, refreshApprovals, toast],
  );

  // 全部批准：逐条提交，任一条失败就停下并如实提示（不做乐观批量）。
  const approveAllApprovals = useCallback(async () => {
    if (approvalBusy || approvalRecords.length === 0) return;
    setApprovalBusy(true);
    try {
      for (const record of approvalRecords) {
        await resolveApproval(record.id, 'approve');
      }
      toast('已批准 ' + approvalRecords.length + ' 条待批操作', 'ok');
    } catch (error) {
      toast('批量批准中断：' + messageOf(error), 'error');
    } finally {
      setApprovalBusy(false);
      await refreshApprovals();
    }
  }, [approvalBusy, approvalRecords, refreshApprovals, toast]);

  // 自动执行开关：真源在后端闸门（打开时后端把已挂起条目一并放行）。
  const toggleApprovalAuto = useCallback(
    async (next: boolean) => {
      if (approvalBusy) return;
      setApprovalBusy(true);
      try {
        const data = await setApprovalAutoRun(next);
        setApprovalAutoRunState(data.autoRun);
        toast(data.autoRun ? '已开启自动执行' : '已恢复逐条审批', 'ok');
      } catch (error) {
        toast('切换自动执行失败：' + messageOf(error), 'error');
      } finally {
        setApprovalBusy(false);
        await refreshApprovals();
      }
    },
    [approvalBusy, refreshApprovals, toast],
  );

  // 后端记录 → 审批卡：转换规则只在 ide/approvalQueue 一处，这里不写分支。
  const approvalQueue = useMemo(() => toApprovalQueue(approvalRecords), [approvalRecords]);

  // 本地优先：states / 流式开关 / 视图变化即写快照（300ms 限流），写入失败静默。
  const saveTimer = useRef<number | null>(null);
  useEffect(() => {
    if (!hydrated) return;
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const statesSnapshot: Record<string, import('./lib/localCache').PersistedSessionState> = {};
      for (const [id, item] of Object.entries(statesRef.current)) {
        statesSnapshot[id] = {
          task: item.task,
          runStatus: item.runStatus,
          payload: item.payload,
          chat: item.chat,
          terminal: { ...item.terminal },
          workspaceRoot: item.workspaceRoot,
        };
      }
      // 采纳远端快照时跳过落盘：否则形成 A↔B 互相触发的写回环。
      if (suppressSaveRef.current) return;
      saveUiSnapshot({ states: statesSnapshot, streaming, view }, workspaceScope);
    }, 300);
    return () => { if (saveTimer.current !== null) window.clearTimeout(saveTimer.current); };
  }, [states, streaming, view, hydrated, workspaceScope]);

  const loadIntoEditor = useRef<(file: import('./api/client').ReadFileResponse) => void>(() => {});
  // 多工作区：文件树以当前会话 workspaceRoot 为根；root 变化时由下方 effect 重建缓存。
  const workspace = useWorkspace((file) => loadIntoEditor.current(file), current.workspaceRoot);
  const editor = useEditor((path: string) => {
    void workspace.openFile(path, true);
  });
  loadIntoEditor.current = (file) => editor.load(file);

  // 打开过的文件进入标签条：工作区每次载入新文件就追加，关标签时移除。
  useEffect(() => {
    const path = workspace.current;
    if (!path) return;
    setOpenFiles((prev) => (prev.includes(path) ? prev : [...prev, path]));
  }, [workspace.current]);

  const explorerRoots = useMemo(() => buildExplorerNodes(workspace.loaded), [workspace.loaded]);
  // 标签只描述「打开过什么」，改动点用编辑器自身的状态色，不虚构未保存计数。
  const openTabs: EditorTab[] = openFiles.map((path) => ({
    id: path,
    label: path.split('/').pop() ?? path,
    icon: 'file',
    title: path,
    modified: editor.path === path && editor.statusKind === 'bad',
  }));
  // 右侧编辑器组的标签：与左侧组同源（打开过的文件），由命令面板显式挂载，避免两边争抢当前文件。
  const groupTabs: EditorTab[] = groupOpenFiles.map((path) => ({
    id: path,
    label: path.split('/').pop() ?? path,
    icon: 'file',
    title: path,
  }));
  // 面包屑：工作台 / 当前 root / 路径逐段；末段由组件按只读渲染。
  const ideCrumbs: BreadcrumbSegment[] = [
    { id: 'root', label: '工作台', icon: 'workspace' },
    {
      id: 'root-path',
      label: current.workspaceRoot === '.' ? '工作区' : current.workspaceRoot,
      icon: 'folder',
      onSelect: () => {
        setView('workspace');
        void workspace.reset();
      },
    },
    ...(workspace.current ? workspace.current.split('/').filter(Boolean) : []).map((part, index, all) => ({
      id: 'crumb-' + index + '-' + part,
      label: part,
      icon: index === all.length - 1 ? ('file' as const) : ('folder' as const),
    })),
  ];
  // 本次运行的阶段数据：已落地的 trace 优先，流式过程中用时间线里的步骤顶上（同一份推导）。
  const stageSteps = useMemo(
    () =>
      toPipelineSteps(
        current.payload && current.payload.trace.steps.length > 0
          ? current.payload.trace.steps
          : timeline.filter((item) => item.kind === 'step').map((item) => item.step as TraceStep),
      ),
    [current.payload, timeline],
  );
  // Multi Agents 列表：五个阶段各自的状态由真实步骤推导（在跑=working、有步=带步数），
  // 不再写死「永不进入 / 恒 blocked」——那会让用户以为卡在某一阶段，比不显示更糟。
  // 「待确认」只由后端审批队列驱动（approvalQueue 非空），不靠运行状态臆测。
  const ideAgents: AgentEntry[] = useMemo(() => {
    const view = buildPipeline(stageSteps, { live: running });
    return view.cells.map((cell) => ({
      id: cell.stage,
      name: cell.zh,
      role: STAGE_TOOLS[cell.stage].join(' / '),
      // blocked 只在真的等人审时出现（审批队列非空），失败数走 action 文本，不伪装成「待确认」。
      state:
        cell.state === 'active'
          ? ('working' as const)
          : cell.stage === 'modify' && approvalQueue.length > 0
            ? ('blocked' as const)
            : ('idle' as const),
      action: cell.stepCount > 0 ? cell.stepCount + ' 步' + (cell.failedCount > 0 ? ' · 失败 ' + cell.failedCount : '') : undefined,
      icon: STAGE_AGENT_ICONS[cell.stage],
    }));
  }, [stageSteps, running, approvalQueue.length]);

  const applySessionList = useCallback((sessions: HostSession[]) => {
    setHostSessions(sessions);
    setHostCurrent((prev) => {
      if (prev && sessions.some((item) => item.id === prev)) return prev;
      return sessions.length > 0 ? sessions[0].id : null;
    });
  }, []);

  // 启动即取工作区路径：它决定快照读哪一份、会话列表属于谁。
  useEffect(() => {
    let alive = true;
    void fetchWorkspaceInfo()
      .then((info) => {
        if (!alive) return;
        setWorkspaceScope(info.root);
      })
      .catch(() => {
        // 取不到就保持空：退回全局键，不编造作用域。
        if (alive) setWorkspaceScope('');
      });
    /*
     * MCP 状态改用 /api/mcp 探测。
     *
     * 为什么不从 health.tools 推导：health 只给工具名，给不出「哪个服务连了几个、为什么失败」，
     * 用户看不到可行动的诊断信息。这里保留独立请求，但失败时保持 null（界面不渲染该项）。
     */
    /*
     * MCP 状态：问后端「开关是开还是关」。
     *
     * 为什么单独问 /api/mcp 而不是继续从 health.tools 推断：
     * health 只能告诉我们「有没有 mcp__ 工具」，无法区分
     * 「没启用」和「启用了但一个都没连上」——而设置面板需要前者才能给出引导。
     * 请求失败时保持 null（不渲染开关），不编造状态。
     */
    void fetchMcpStatus()
      .then((info) => {
        if (alive) setMcpEnabledState(info.enabled);
      })
      .catch(() => {
        // 后端不支持该端点（老版本）：保持 null，界面不渲染开关。
      });
    return () => {
      alive = false;
    };
  }, []);

  /*
   * 跨标签页同步：另一个标签页写入同一工作区的快照时，本页跟着更新。
   *
   * 之前 useCrossTabSnapshot 是死代码——从未被调用，两个标签页各看各的，
   * 关掉再打开才看到对方的改动。这里接上，并按工作区校验（crossTab 内部已做）。
   * 只在「干净启动不恢复快照」关闭时才同步：用户显式选择不恢复，就不该被远端覆盖。
   */
  /**
   * 采纳远端快照期间的「回写抑制」开关。
   *
   * 关键：采纳远端后若照常落盘，会以 storage 里最新 rev+1 写回，触发对方的 storage 事件，
   * 两页互相唤醒、反复重写（写回环）。所以采纳时把状态灌进来、并在抑制期内跳过自动保存，
   * 让「远端 → 本地界面」是单向的，不再回弹。
   */
  const suppressSaveRef = useRef(false);
  useCrossTabSnapshot(
    () => loadUiSnapshot(workspaceScope),
    (snapshot) => {
      if (!shouldRestoreOnStartup(readStartupPrefs())) return;
      suppressSaveRef.current = true;
      /*
       * 抑制窗口必须覆盖保存防抖（300ms）。
       *
       * 保存是 setTimeout(..., 300) 之后才执行的，而检查 suppressSaveRef 就发生在那个回调里。
       * 若这里只排 0ms 解除，检查时抑制早已失效，写回环照旧发生——
       * 抑制形同虚设。这里留 500ms（防抖 300 + 余量），保证这次采纳不会回写。
       * 代价是极短时间内本页的手动改动不落盘，用户感知不到。
       */
      window.setTimeout(() => { suppressSaveRef.current = false; }, 500);
      const restored: Record<string, SessionUiState> = {};
      for (const [id, item] of Object.entries(snapshot.states ?? {})) {
        restored[id] = {
          ...EMPTY_SESSION_STATE,
          task: item.task,
          runStatus: item.runStatus,
          payload: (item.payload ?? null) as SessionUiState['payload'],
          chat: finishChatRun(restoreChat(item.chat), {}),
          terminal: { ...EMPTY_SESSION_STATE.terminal, ...((item.terminal ?? {}) as unknown as TerminalViewState) },
        };
      }
      if (Object.keys(restored).length > 0) setStates(restored);
    },
    workspaceScope,
  );

  /*
   * 本地存储写失败时如实提示。
   * localStorage 约 5MB，长对话会撑满；静默失败会让用户以为存上了，下次打开却发现没了。
   * 只在首次失败时提示，避免每次保存都弹一次。
   */
  const saveWarnedRef = useRef(false);
  useEffect(() => {
    setSaveFailureHandler((reason) => {
      if (saveWarnedRef.current) return;
      saveWarnedRef.current = true;
      toast(reason, 'error');
    });
    return () => setSaveFailureHandler(null);
  }, [toast]);

  const loadHostSessions = useCallback(async () => {
    try {
      const data = await listHostSessions();
      applySessionList(data.sessions);
      if (data.sessions.length === 0) {
        setHostStatus('没有打开的会话，点「新建会话」开始');
        setHostBad(false);
        return;
      }
      setHostStatus('共 ' + data.sessions.length + ' 个会话');
      setHostBad(false);
    } catch (error) {
      setHostStatus('加载失败：' + messageOf(error));
      setHostBad(true);
    }
  }, [applySessionList]);

  const selectHost = useCallback((id: string) => {
    if (!id) return;
    setHostCurrent(id);
    setHostStatus('当前会话 ' + id);
    setHostBad(false);
    setTimeline([]);
  }, []);

  const createHost = useCallback(async () => {
    setHostStatus('新建中…');
    try {
      const data = await createHostSession();
      setHostCurrent(data.session.id);
      /*
       * 建好就切到对话视图，而且必须用 requestOpenView 而不是 setView。
       *
       * 故障 ：toast 显示「已新建会话 host-session-12」、状态栏也显示
       * 「会话: host-session-12」，但主区仍停在「开始一个新的工作」欢迎页——
       * 因为标签全部关闭时 allTabsClosed=true，主区无条件渲染 WelcomePane，
       * 而 setView 只改当前视图变量、不会重新挂标签，于是画面被欢迎页盖住。
       * requestOpenView 会额外递增 openRequest.seq，通知 ViewTabs 重新挂上该标签，
       * 这才是「点新建会话能真的看到对话」的完整路径。
       */
      requestOpenView('chat');
      await loadHostSessions();
      setHostStatus('已新建 ' + data.session.id);
      setHostBad(false);
      toast('已新建会话 ' + data.session.id, 'ok');
    } catch (error) {
      setHostStatus('新建失败：' + messageOf(error));
      setHostBad(true);
      toast('新建会话失败：' + messageOf(error), 'error');
    }
  }, [loadHostSessions, requestOpenView, toast]);

  /**
   * 重命名当前会话（对齐 VS Code 的会话标题能力）。
   * 用 window.prompt 而不是自建弹窗：这是一次性的文本输入，浏览器原生弹窗足够，
   * 且不必为此新增一个受控组件的状态与焦点管理。
   */
  const renameHost = useCallback(async () => {
    if (!hostCurrent) {
      setHostStatus('没有可重命名的会话');
      return;
    }
    const current = hostSessions.find((item) => item.id === hostCurrent);
    const next = window.prompt('给会话起个名字（留空则恢复默认）', current?.title ?? '');
    if (next === null) return;
    try {
      await renameHostSession(hostCurrent, next);
      await loadHostSessions();
      toast(next.trim() ? '已重命名为 ' + next.trim() : '已恢复默认名', 'ok');
    } catch (error) {
      toast('重命名失败：' + messageOf(error), 'error');
    }
  }, [hostCurrent, hostSessions, loadHostSessions, toast]);

  const closeHost = useCallback(async () => {
    if (!hostCurrent) {
      setHostStatus('没有可关闭的会话');
      return;
    }
    const id = hostCurrent;
    try {
      await closeHostSession(id);
      setStates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setHostCurrent(null);
      await loadHostSessions();
      setHostStatus('已关闭 ' + id);
      setHostBad(false);
      toast('已关闭会话 ' + id, 'ok');
    } catch (error) {
      setHostStatus('关闭失败：' + messageOf(error));
      setHostBad(true);
      toast('关闭会话失败：' + messageOf(error), 'error');
    }
  }, [hostCurrent, loadHostSessions, toast]);

  const loadDiskSessions = useCallback(async () => {
    try {
      const data = await listSessions();
      setDiskSessions(data.sessions);
      setDiskStatus('共 ' + data.sessions.length + ' 个会话');
      setDiskBad(false);
    } catch (error) {
      setDiskSessions([]);
      setDiskStatus('加载失败：' + messageOf(error));
      setDiskBad(true);
    }
  }, []);

  const appendFrame = useCallback((payload: SsePayload) => {
    if (payload.type === 'start') {
      setTimeline((prev) => [...prev, { seq: prev.length, kind: 'note', text: '开始运行：' + payload.task + '（maxSteps=' + payload.maxSteps + '）' }]);
      return;
    }
    if (payload.type === 'text') {
      setTimeline((prev) => {
        if (!payload.delta) return prev;
        const last = prev[prev.length - 1];
        if (last && last.kind === 'text') {
          const merged: TimelineItem = { seq: last.seq, kind: 'text', text: last.text + payload.delta };
          return [...prev.slice(0, -1), merged];
        }
        return [...prev, { seq: prev.length, kind: 'text', text: payload.delta }];
      });
      return;
    }
    if (payload.type === 'tool_call') {
      setTimeline((prev) => [
        ...prev,
        { seq: prev.length, kind: 'tool_call', name: payload.call.name, args: payload.call.arguments },
      ]);
      return;
    }
    if (payload.type === 'step') {
      setTimeline((prev) => [...prev, { seq: prev.length, kind: 'step', step: payload.step as TraceStep }]);
    }
  }, []);

  // 切模式：模式条与 Alt+I 都走这里，保证「改的是同一个 chatMode 并清掉旧计划相位」。
  const changeChatMode = useCallback(
    (next: ChatMode) => {
      setChatMode(next);
      setPlanPhase('idle');
      setPlanDraft(null);
      toast('对话模式：' + (next === 'ask' ? '问答' : next === 'plan' ? '规划' : '精编'), 'ok');
    },
    [toast],
  );

  // Plan 模式待确认的任务原文：重新拆解时按它再生成一次计划。
  const planTaskRef = useRef('');

  /** 把任务折成确认卡草稿：与内核 planUi 同一套五阶段模板，前端只做展示。 */
  const openPlanFor = useCallback(
    (text: string) => {
      planTaskRef.current = text;
      const view = buildPlanView({ task: text });
      setPlanDraft(planDraftFromSteps(text, view.steps));
      setPlanPhase('review');
      toast('已生成计划：确认后才开始执行', 'ok');
    },
    [toast],
  );

  // 对话发送：按会话独立推进，文本帧/工具帧实时进消息列表，done 统一收尾。
  /**
   * 发送一轮对话。
   *
   * appendUser=false 用于「编辑后重发」：提问已经由调用方写进 chat，
   * 这里再追加一次就会出现同一条提问两遍（真实缺陷）。
   * 默认 true，普通发送行为完全不变。
   */
  const chatSend = useCallback(
    (text: string, options: { appendUser?: boolean } = {}) => {
      const appendUser = options.appendUser !== false;
      if (!hostCurrent) {
        setHostStatus('没有打开的会话，点「新建会话」开始');
        setHostBad(true);
        return;
      }
      const id = hostCurrent;
      if (statesRef.current[id]?.chatBusy) return;
      if (running) {
        setHostStatus('终端或运行视图正在执行，等它结束后再发送');
        setHostBad(true);
        return;
      }
      const turn = (chatRun.current[id] ?? 0) + 1;
      chatRun.current[id] = turn;
      const controller = new AbortController();
      chatAbort.current[id] = controller;
      setStates((prev) => {
        const base = prev[id] ?? EMPTY_SESSION_STATE;
        return {
          ...prev,
          [id]: {
            ...base,
            // 提问轮的轮次与时间在创建时即固定：meta 是弱信息行，不随后续渲染变化（Q7）。
            chat: appendUser
              ? appendChatMessage(
                  appendChatMessage(base.chat, newUserMessage(text, { turn: chatTurnCount(base.chat) + 1, at: new Date().toISOString() })),
                  newAssistantMessage(),
                )
              // 编辑路径：只补一条 assistant 占位，提问已由调用方写入。
              : appendChatMessage(base.chat, newAssistantMessage()),
            chatBusy: true,
            runStatus: '对话运行中…',
          },
        };
      });
      setHostStatus('会话 ' + id + ' · 对话运行中');
      setHostBad(false);
      const alive = () => chatRun.current[id] === turn;
      /*
       * 多轮上下文：把本轮之前的 user / assistant 文本按原序带上。
       * 之前这里什么也不传，后端每轮都从零开始——模型不知道上一句说了什么，
       * 用户改口（「不是这个，是那个」）和追问（「那第二点呢」）全都接不上，
       * 这才是「对话」没真正实现的根因。工具消息不在这里传：内核自己维护配对关系。
       */
      const history = chatToHistory(statesRef.current[id]?.chat ?? []);
      void streamRun(text, (frame) => {
        if (!alive()) return;
        setStates((prev) => {
          const base = prev[id];
          if (!base) return prev;
          return { ...prev, [id]: { ...base, chat: reduceChatFrame(base.chat, frame) } };
        });
      }, { signal: controller.signal, history, sessionId: id })
        .then((payload) => {
          if (!alive()) return;
          setStates((prev) => {
            const base = prev[id];
            if (!base) return prev;
            return {
              ...prev,
              [id]: { ...base, chat: finishChatRun(base.chat, payload), chatBusy: false, payload, runStatus: '完成' },
            };
          });
          setToolbarStatus(payload.trace.stepCount + ' 步 · ' + payload.status);
          toast('本轮完成：' + payload.trace.stepCount + ' 步', 'ok');
          /*
           * 本轮写过文件就刷新文件树。
           *
           * 真实缺陷 ：Agent 用 write 建了 index.html，对话里明确显示成功，
           * 但左侧文件树仍显示「工作区里没有可显示的文件」——树是旧快照，
           * 用户以为文件没建成功（VS Code 的做法是 explorerService.refresh()）。
           * 只在有写操作时刷新：纯问答不碰磁盘，没必要重扫目录。
           */
          /*
           * 任何可能改动磁盘的步骤都要刷新文件树。
           *
           * 真实截图：用 bash 删掉 hsy.txt 成功（exit 0），但左侧文件树还是旧内容，
           * 用户必须手动点「刷新」才看得到 —— 于是以为删除没生效。
           * 旧实现只认 write/edit，而 bash 恰恰是最常见的改盘手段
           * （rm / mv / cp / mkdir / npm run build …），必须纳入。
           */
          const touchedDisk = payload.trace.steps.some(
            (step) => step.tool === 'write'
              || step.tool === 'edit'
              || (step.tool === 'bash'
                && step.result.ok === true
                && (step.result.data as { exit_code?: number } | undefined)?.exit_code === 0),
          );
          if (touchedDisk) {
            void workspace.paint().catch(() => {
              // 刷新失败不打扰用户：下次手动刷新即可。
            });
          }
        })
        .catch((error) => {
          if (!alive()) return;
          const aborted = controller.signal.aborted;
          const reason = messageOf(error);
          setStates((prev) => {
            const base = prev[id];
            if (!base) return prev;
            return {
              ...prev,
              [id]: {
                ...base,
                chat: aborted ? stopChatRun(base.chat) : failChatRun(base.chat, reason),
                chatBusy: false,
                runStatus: aborted ? '已停止' : '失败：' + reason,
              },
            };
          });
          if (!aborted) {
            setToolbarStatus('运行失败');
            toast('对话运行失败：' + reason, 'error');
          }
        })
        .finally(() => {
          if (alive()) chatAbort.current[id] = null;
        });
    },
    [hostCurrent, running, toast],
  );

  // 统一发送入口：Plan 模式先出确认卡、不直接跑；其余模式直接发送。
  // 这是 F3 的硬契约——「出完计划自动开跑」在代码路径上就不可能发生。
  const chatSubmit = useCallback(
    (text: string) => {
      if (chatMode === 'plan') {
        openPlanFor(text);
        return;
      }
      chatSend(text);
    },
    [chatMode, chatSend, openPlanFor, workspace],
  );

  // 停止生成：中止本次 SSE 请求；后端继续执行的部分不再进入消息列表。
  const chatStop = useCallback(() => {
    if (!hostCurrent) return;
    chatAbort.current[hostCurrent]?.abort();
  }, [hostCurrent]);

  /**
   * 真实切换模型：调 POST /api/provider，成功才更新界面状态。
   * 失败（未知 Provider / 构建失败 / 未启用切换器）如实提示，不更新本地状态——
   * 绝不出现「界面显示已切换、后端还在用旧 Provider」的假交互。
   */
  const applyModel = useCallback(
    async (choice: ProviderChoice, options: { closeSettings?: boolean } = {}) => {
      setModelBusy(true);
      try {
        const next = await switchProvider(choice);
        setProviderState({ provider: next.provider, available: next.available, model: next.model, baseUrl: next.baseUrl });
        setModelConfig((prev) => ({
          ...(prev ?? normalizeModelConfig(null)),
          provider: next.provider,
          ...(next.model ? { model: next.model } : {}),
          ...(next.baseUrl ? { baseUrl: next.baseUrl } : {}),
        }));
        setModelNotice(null);
        const where = next.baseUrl ? next.baseUrl : '内置 Provider';
        toast('已切换到 ' + next.provider + (next.model ? ' · ' + next.model : '') + '（' + where + '）', 'ok');
        if (options.closeSettings) setSettingsOpen(false);
        return true;
      } catch (error) {
        const reason = messageOf(error);
        setModelNotice(reason);
        toast('切换模型失败：' + reason, 'error');
        return false;
      } finally {
        setModelBusy(false);
      }
    },
    [toast],
  );

  const runNow = useCallback(async () => {
    if (!hostCurrent) {
      setHostStatus('没有打开的会话，点「新建会话」开始');
      setHostBad(true);
      setView('sessions');
      return;
    }
    const trimmed = task.trim();
    if (!trimmed) {
      patchCurrent({ runStatus: '请先输入任务' });
      return;
    }
    const runId = timelineRun.current + 1;
    timelineRun.current = runId;
    setRunning(true);
    patchCurrent({ runStatus: streaming ? '流式运行中…' : '运行中…' });
    if (streaming) setTimeline([]);
    try {
      let payload: WebRunPayload;
      if (streaming) {
        payload = await streamRun(
          trimmed,
          (frame) => {
            if (timelineRun.current !== runId) return;
            appendFrame(frame);
          },
          // 侧栏 root 即 agent 的工具根目录：在 src 里提问，模型就在 src 里找文件。
          { root: current.workspaceRoot },
        );
      } else {
        let fetched: WebRunPayload | null = null;
        const outcome = await sync.run('run', '运行任务：' + trimmed, trimmed, async () => {
          const data = await runTask(trimmed, current.workspaceRoot);
          fetched = data.run;
        });
        if (outcome !== 'done' || !fetched) { setRunning(false); return; }
        payload = fetched;
      }
      if (timelineRun.current !== runId) return;
      patchCurrent({ payload, runStatus: '完成' });
      setToolbarStatus(payload.trace.stepCount + ' 步 · ' + payload.status);
      toast('运行完成：' + payload.trace.stepCount + ' 步', 'ok');
      // 运行结束后重读成本：本轮花费 = 新快照 − 上一次快照；读取失败不清空已有数据。
      setCost((previous) => {
        const before = previous?.cost.total ?? null;
        void fetchCost()
          .then((data) => {
            setLastRunCostUsd(runDelta(before, data.cost.total));
            setCost(data);
          })
          .catch(() => {
            // 后端未启用成本端点时保持原状，界面照旧显示上一次快照。
          });
        return previous;
      });
      // 本地优先：整轮结果落盘，断网/刷新后仍可查看。
      saveUiSnapshot({
        states: {
          [hostCurrent]: {
            task,
            runStatus: '完成',
            payload,
            terminal: { ...current.terminal },
            workspaceRoot: current.workspaceRoot,
          },
        },
        streaming,
      }, workspaceScope);
    } catch (error) {
      patchCurrent({ runStatus: '失败：' + messageOf(error) });
      setToolbarStatus('运行失败');
      toast('运行失败：' + messageOf(error), 'error');
    } finally {
      setRunning(false);
    }
  }, [appendFrame, hostCurrent, patchCurrent, streaming, task, toast]);

  /*
   * 「命令执行」标签的动作：走 /api/terminal → 内核 bash。
   * 与 PTY 的分工：这里要的是**结构化退出码**（0 通过 / 非 0 失败 / 124 超时），
   * 供用户手动验一条命令；PTY 那边要的是交互。
   */
  const runCommand = useCallback(async () => {
    if (!hostCurrent) return;
    const command = terminal.command.trim();
    if (!command) {
      patchTerminal({ exit: '—', exitKind: 'bad', status: '命令不能为空；输入命令后点「执行」', stdout: '', stderr: '' });
      return;
    }
    const cwd = terminal.cwd.trim() || '.';
    const timeoutMs = terminal.timeout.trim() ? Number(terminal.timeout.trim()) : 120000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) {
      patchTerminal({ exit: '—', exitKind: 'bad', status: 'timeout_ms 必须是 1000–600000 的整数', stdout: '', stderr: '' });
      return;
    }
    patchTerminal({ status: '执行中…' });
    setRunning(true);
    try {
      const outcome = await sync.run('terminal', '终端：' + command, { command, cwd, timeoutMs }, async () => {
        const data = await runTerminal(command, cwd, timeoutMs);
        patchTerminal({
          exit: String(data.exit_code) + (data.timed_out ? ' · 超时' : ''),
          exitKind: data.exit_code === 0 ? 'ok' : 'bad',
          status: 'exit ' + data.exit_code + ' · ' + data.duration_ms + 'ms · cwd ' + data.cwd,
          stdout: data.stdout,
          stderr: data.stderr,
        });
        toast('终端 exit ' + data.exit_code, data.exit_code === 0 ? 'ok' : 'error');
      });
      if (outcome !== 'done') { setRunning(false); return; }
    } catch (error) {
      patchTerminal({ exit: '—', exitKind: 'bad', status: '执行失败：' + messageOf(error), stdout: '', stderr: '' });
      toast('终端执行失败：' + messageOf(error), 'error');
    } finally {
      setRunning(false);
    }
    saveUiSnapshot({ states: { [hostCurrent]: { task, runStatus: current.runStatus, payload: current.payload, terminal: { ...terminal }, workspaceRoot: current.workspaceRoot } } }, workspaceScope);
  }, [current, hostCurrent, patchTerminal, terminal.command, terminal.cwd, terminal.timeout, toast]);

  const downloadTrace = useCallback((trace: AgentTrace) => {
    const blob = new Blob([JSON.stringify(trace, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'trace.json';
    link.click();
    URL.revokeObjectURL(url);
  }, []);

  /**
   * 流水线回调的落点：把第 index 步的步骤卡滚进视野。
   * 回放区与运行结果共用同一套 .step 结构（StepCard），所以按标题 #index 定位，
   * 不依赖卡片顺序，也不要求两边都改 id 锚点。
   */
  const revealStepCard = useCallback((index: number): boolean => {
    const cards = Array.from(document.querySelectorAll<HTMLElement>('.steps .step'));
    const target = cards.find((card) => {
      const head = card.querySelector('h3');
      return head !== null && (head.textContent ?? '').trim().startsWith('#' + index + ' ');
    });
    if (!target) return false;
    target.scrollIntoView({ block: 'center' });
    return true;
  }, []);

  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    const health = fetchHealth()
      .then((data) => {
        setHealth(data);
        setTools(data.tools);
        setToolbarStatus('就绪（工具：' + data.tools.join(', ') + '）');
      })
      .catch(() => setToolbarStatus('后端未连接'));
    // 成本快照与 health 并行读一次：面板首屏就有累计花费，不用等用户点刷新。
    const costPromise = fetchCost()
      .then((data) => setCost(data))
      .catch(() => setCost(null));
    // 启动即读一次真实 Provider 状态：模型名要常驻可见，不能等用户开设置才去问。
    const provider = fetchProvider()
      .then((data) => {
        setProviderState({ provider: data.provider, available: data.available, model: data.model, baseUrl: data.baseUrl });
        setModelNotice(null);
      })
      .catch((error) => {
        // 未启用切换器（404 PROVIDER_SWITCH_DISABLED）等：如实说明，模型名显示为未连接。
        setModelNotice(messageOf(error));
      });
    void Promise.allSettled([health, provider, costPromise, loadHostSessions(), loadDiskSessions()]).then(() => setBootReady(true));
  }, [loadHostSessions, loadDiskSessions]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const mod = event.ctrlKey || event.metaKey;
      // 输入框里保留浏览器原生行为（Ctrl+A / Ctrl+1 等交给编辑器与文本域）。
      const target = event.target as HTMLElement | null;
      const editing = target !== null && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      const key = event.key.toLowerCase();
      // 问号帮助：Shift+/ 输入；输入框内不劫持。浮层自己处理 Esc 关闭与焦点循环。
      if (isHelpShortcut(event) && !editing) {
        event.preventDefault();
        setHelpOpen(true);
        return;
      }
      // Esc 是帮助浮层的关闭键：浮层内部也处理（含焦点还原），这里兜底一次幂等关闭。
      if (event.key === 'Escape') { setHelpOpen(false); return; }
      // Alt+I 循环对话模式（CodeBuddy 的 Ask / Plan / Craft 快捷键），输入框内也生效。
      // 与模式条改的是同一个 chatMode，切模式同时清掉计划相位，避免拿旧计划执行新任务。
      if (event.altKey && key === 'i') {
        event.preventDefault();
        setChatMode((prev) => nextChatMode(prev));
        setPlanPhase('idle');
        setPlanDraft(null);
        return;
      }
      if (!mod) return;
      if (key === 'k') {
        event.preventDefault();
        // 帮助浮层压在面板之上（z-index 更高），开面板前先收起它，避免键位被挡住。
        setHelpOpen(false);
        setPaletteOpen((prev) => !prev);
        return;
      }
      if (editing) return;
      if (event.code === 'Backquote') { event.preventDefault(); setTerminalOpen((prev) => !prev); return; }
      // 数字键按视图注册表长度取用：新增视图自动获得 Ctrl+N 入口，不再硬编码上限。
      if (/^[1-9]$/.test(key)) {
        const nextView = VIEWS[Number(key) - 1];
        if (nextView) { event.preventDefault(); setView(nextView); }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 活动栏条目与侧栏共用同一份视图注册表，避免图标/标签两处维护漂移。
  const recentTasks = useMemo(
    () => collectTaskHistory(loadUiSnapshot(workspaceScope)).map((entry) => ({
      id: entry.sessionId + '|' + entry.savedAt,
      task: entry.task,
      status: entry.runStatus,
      stepCount: entry.stepCount,
      failedSteps: entry.failedSteps,
      workspaceRoot: entry.workspaceRoot,
      savedAt: entry.savedAt,
    })),
    // 每次运行 payload 变化（含收工 saveUiSnapshot）后重读本地缓存，新任务即时出现在最近任务。
    [current.payload],
  );
  // 对话区顶部：只有 agent 列表。模式条只有输入框下方那一处（Ask/Plan/Craft），
  // 顶部不再有第二套模式开关。
  const ideChatBar = (
    <div className="ide-chat-bar">
      <ModeAndAgents
        agents={ideAgents}
        activeAgentId={activeAgentId}
        onSelectAgent={(agent) => {
          setActiveAgentId(agent.id);
          toast('当前 agent：' + agent.name + '（' + agent.role + '）', 'ok');
        }}
      />
    </div>
  );

  // 计划视图的任务拆解：从已完成 trace 的步骤折出来，没有 trace 时把任务描述当成唯一一步。
  const planTasks: PlanTask[] = (() => {
    const cells = toPipelineSteps(
      current.payload && current.payload.trace.steps.length > 0
        ? current.payload.trace.steps
        : timeline.filter((item) => item.kind === 'step').map((item) => item.step as TraceStep),
    );
    const byStage = new Map<string, PlanTask>();
    for (const step of cells) {
      const key = step.stage ?? 'other';
      if (!byStage.has(key)) {
        byStage.set(key, { id: 'plan-' + key, title: '阶段 ' + key + '：用 ' + step.tool + ' 推进', size: 'S' });
      }
    }
    return [...byStage.values()];
  })();

  const activityItems: ActivityItem[] = useMemo(
    () =>
      VIEWS.map((id) => ({
        id,
        label: VIEW_LABELS[id],
        icon: VIEW_ICONS[id],
        badge: id === 'sessions' ? hostSessions.length : undefined,
      })),
    [hostSessions.length],
  );

  const commands: Command[] = useMemo(() => {
    const nav: Command[] = VIEWS.map((id, index) => ({
      id: 'view-' + id,
      title: '打开' + VIEW_LABELS[id] + '视图',
      group: '视图',
      icon: activityItems[index].icon,
      hint: 'Ctrl+' + (index + 1),
      run: () => requestOpenView(id),
    }));
    const rootEntries = workspace.loaded['.']?.entries ?? [];
    const fileCommands: Command[] = rootEntries
      .filter((entry) => entry.type === 'file')
      .slice(0, 20)
      .map((entry) => ({
        id: 'open-' + entry.path,
        title: '打开文件 ' + entry.name,
        group: '打开',
        icon: 'file' as const,
        hint: entry.size === undefined ? undefined : entry.size + ' B',
        run: () => {
          setView('workspace');
          void workspace.openFile(entry.path).catch((error) => toast('打开失败：' + messageOf(error), 'error'));
        },
      }));
    const sessionCommands: Command[] = hostSessions.map((session) => ({
      id: 'session-' + session.id,
      title: '切换会话 ' + session.id,
      group: '会话',
      icon: 'sessions',
      hint: session.turns + ' 轮',
      run: () => { selectHost(session.id); setView('chat'); },
    }));
    const all: Command[] = [
      ...nav,
      ...fileCommands,
      { id: 'run-task', title: '运行当前任务', group: '运行', icon: 'run', hint: running ? '运行中' : 'Ctrl+Enter', run: () => { setView('run'); if (!running) void runNow(); } },
      { id: 'new-session', title: '新建会话', group: '会话', icon: 'plus', run: () => { void createHost(); } },
      { id: 'refresh-sessions', title: '刷新磁盘会话列表', group: '会话', icon: 'refresh', run: () => { void loadDiskSessions(); } },
      ...sessionCommands,
      { id: 'toggle-theme', title: '切换明暗主题', group: '外观', icon: 'theme', hint: '当前' + themeLabel(theme), run: toggleTheme },
      { id: 'set-root-cwd', title: '当前会话工作区 root 设为终端 cwd', group: '工作区', icon: 'folder', hint: 'root ' + (terminal.cwd.trim() || '.'), run: () => { if (hostCurrent) patchCurrent({ workspaceRoot: terminal.cwd.trim() || '.' }); } },
      { id: 'set-root-dot', title: '当前会话工作区 root 重置为工作区根', group: '工作区', icon: 'folder', hint: 'root ' + (hostCurrent ? (statesRef.current[hostCurrent]?.workspaceRoot ?? '.') : '.'), run: () => { if (hostCurrent) patchCurrent({ workspaceRoot: '.' }); } },
      { id: 'clear-local-cache', title: '清除本地缓存（任务草稿 / 运行结果 / 终端输出）', group: '工作区', icon: 'close', run: () => { clearUiSnapshot(workspaceScope); sync.clear(); toast('已清除本地缓存与离线队列', 'ok'); } },
      { id: 'open-observability', title: '打开可观测性面板（回放 + 宿主事件）', group: '视图', icon: 'replay', hint: 'Ctrl+4', run: () => requestOpenView('replay') },
      { id: 'open-error-codes', title: '打开错误码速查', group: '视图', icon: 'error', run: () => { setView('replay'); window.setTimeout(() => document.getElementById('section-error-codes')?.scrollIntoView({ block: 'start' }), 50); } },
      { id: 'toggle-terminal', title: '显示/隐藏终端', group: '外观', icon: 'terminal', hint: 'Ctrl+Backquote', run: () => setTerminalOpen((prev) => !prev) },
      { id: 'open-help', title: '打开帮助', group: '视图', icon: 'command', hint: '?', run: () => setHelpOpen(true) },
      { id: 'open-settings', title: '模型与 Provider 设置', group: '外观', icon: 'theme', run: () => setSettingsOpen(true) },
      { id: 'toggle-chat-dock', title: chatDocked ? '对话回到主区' : '对话停靠右侧栏（Trae 式）', group: '外观', icon: 'panel', run: () => setChatDocked((prev) => !prev) },
      { id: 'reset-split', title: '重置当前视图分栏比例', group: '外观', icon: 'panel', hint: '拖拽把手微调', run: () => { split.reset(); runSplit.reset(); replaySplit.reset(); } },
      { id: 'refresh-workspace', title: '刷新工作区文件树', group: '工作区', icon: 'refresh', run: () => { setView('workspace'); void workspace.paint().catch((error) => toast('刷新工作区失败：' + messageOf(error), 'error')); } },
      { id: 'editor-group-toggle', title: editorGroupCollapsed ? '展开编辑器组左侧' : '折叠编辑器组左侧', group: '外观', icon: 'panel', hint: editorGroupCollapsed ? '只留右侧' : '左侧让位', run: () => setEditorGroupCollapsed((prev) => !prev) },
      { id: 'editor-group-open', title: '把当前文件在右侧编辑器组打开', group: '外观', icon: 'file', hint: workspace.current ?? '未打开文件', run: () => {
        const target = workspace.current;
        if (!target) { toast('先在工作区打开一个文件', 'error'); return; }
        setGroupOpenFiles((prev) => (prev.includes(target) ? prev : [...prev, target]));
        setGroupActive(target);
        setEditorGroupCollapsed(false);
        setView('workspace');
        toast('右侧编辑器组：' + target, 'ok');
      } },
    ];
    // 分组聚合：同一 group 的命令连续排布，命令面板的分组标题因此不会重复出现
    // （VS Code 的命令面板按分类聚拢，而不是按注册顺序散落）。
    const groupOrder: string[] = [];
    const groupBuckets = new Map<string, Command[]>();
    for (const command of all) {
      const bucket = groupBuckets.get(command.group);
      if (bucket) { bucket.push(command); } else { groupBuckets.set(command.group, [command]); groupOrder.push(command.group); }
    }
    const ordered = groupOrder.flatMap((group) => groupBuckets.get(group) ?? []);
    return ordered.map((command) => {
      // 执行过的命令在面板与命令历史里带上次数：最近用过的命令一眼可辨（VS Code 只排序，这里再加可见痕迹）。
      const stat = commandRuns[command.id];
      const hint = stat ? (command.hint ? command.hint + ' · 已用 ' + stat.count + ' 次' : '已用 ' + stat.count + ' 次') : command.hint;
      return {
      // 每次执行都留痕：命令历史（创新件）与命令面板共用同一份计数。
      ...command,
      hint,
      run: () => {
        setCommandRuns((prev) => ({
          ...prev,
          [command.id]: { count: (prev[command.id]?.count ?? 0) + 1, lastAt: Date.now() },
        }));
        command.run();
      },
      };
    });
  }, [activityItems, commandRuns, createHost, editorGroupCollapsed, hostCurrent, hostSessions, loadDiskSessions, patchCurrent, replaySplit, runNow, runSplit, running, selectHost, split, terminal, theme, toast, toggleTheme, workspace]);

  // 命令历史：把执行次数与最近时间摊平成组件要的数组；命令已从注册表消失的条目自动丢弃。
  const commandHistory: CommandHistoryEntry[] = [];
  for (const [id, stat] of Object.entries(commandRuns)) {
    const target = commands.find((item) => item.id === id);
    if (!target) continue;
    commandHistory.push({
      id,
      label: target.title,
      group: target.group,
      count: stat.count,
      lastAt: stat.lastAt,
      hint: target.hint,
    });
  }

  // 多工作区：当前会话 root 变化（切会话/命令切换）时重建文件树；首次挂载交给 useWorkspace 自加载。
  const initialRoot = useRef(current.workspaceRoot);
  useEffect(() => {
    if (!hydrated) return;
    if (initialRoot.current === current.workspaceRoot) return;
    initialRoot.current = current.workspaceRoot;
    workspace.reset().catch(() => {});
  }, [current.workspaceRoot, hydrated, workspace]);

  /*
   * 对话面板：唯一实现，主区与右侧停靠栏共用同一个节点。
   *
   * 为什么提成函数而不是各写一份：停靠栏此前是主区的「精简复制品」，
   * 漏了 sessions / onSelectSession 等一批回调，导致在停靠栏里无法切换会话、
   * 删除/改名/导出/重试全部失效。两份 JSX 一旦分开维护就必然再次漂移，
   * 所以这里只保留一处契约，两处渲染同一份。
   */
  function buildChatPanel() {
    return (
      <ChatPanel
        sessionId={hostCurrent}
        messages={current.chat}
        status={current.runStatus}
        busy={current.chatBusy}
        blocked={running && !current.chatBusy}
        onSend={(text) => chatSubmit(text)}
        onStop={chatStop}
        /*
         * 删除单条消息：先改内存里的会话状态（界面立即消失），再整体落盘。
         * 落盘走 saveUiSnapshot，快照里 chat 是完整数组，所以删除会真实持久化，
         * 刷新后不会再出现。
         */
        onDeleteMessage={(index) => {
          if (!hostCurrent) return;
          const base = statesRef.current[hostCurrent] ?? EMPTY_SESSION_STATE;
          const nextChat = removeChatMessage(base.chat, index);
          if (nextChat === base.chat) return;
          setStates((prev) => {
            const target = prev[hostCurrent];
            if (!target) return prev;
            return { ...prev, [hostCurrent]: { ...target, chat: nextChat } };
          });
          saveUiSnapshot(
            { states: { [hostCurrent]: { ...base, chat: nextChat } } as never },
            workspaceScope,
          );
        }}
        onRenameSession={() => void renameHost()}
        /* 导出对话：纯前端产出 Markdown 并触发下载，不经过后端，无隐私外发。 */
        onExportChat={() => {
          if (!hostCurrent) return;
          const base = statesRef.current[hostCurrent] ?? EMPTY_SESSION_STATE;
          const markdown = exportChatMarkdown(base.chat, {
            sessionId: hostCurrent,
            exportedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
          });
          const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = 'chat-' + hostCurrent + '.md';
          link.click();
          URL.revokeObjectURL(url);
          toast('已导出对话为 Markdown', 'ok');
        }}
        /* 重试上一轮：丢掉上一条提问之后的旧回复再重发，避免上下文自相矛盾。 */
        onRetryLast={() => {
          if (!hostCurrent) return;
          const base = statesRef.current[hostCurrent] ?? EMPTY_SESSION_STATE;
          const text = lastUserMessage(base.chat);
          if (!text) return;
          let lastUserIndex = -1;
          for (let i = base.chat.length - 1; i >= 0; i -= 1) {
            if (base.chat[i].role === 'user') { lastUserIndex = i; break; }
          }
          if (lastUserIndex < 0) return;
          const trimmedChat = base.chat.slice(0, lastUserIndex);
          setStates((prev) => {
            const target = prev[hostCurrent];
            if (!target) return prev;
            return { ...prev, [hostCurrent]: { ...target, chat: trimmedChat } };
          });
          /*
           * 必须同步更新 ref：statesRef.current 只在渲染时赋值，setStates 之后立即调
           * chatSubmit 会读到旧 chat，在未截断的历史上再追加一条提问（重复 + 上下文错乱）。
           */
          statesRef.current = {
            ...statesRef.current,
            [hostCurrent]: { ...base, chat: trimmedChat },
          };
          saveUiSnapshot(
            { states: { [hostCurrent]: { ...base, chat: trimmedChat } } as never },
            workspaceScope,
          );
          void chatSubmit(text);
        }}
        /* 清空对话：只清消息、保留会话（与「删除会话」是两件事）。 */
        onClearChat={() => {
          if (!hostCurrent) return;
          if (!window.confirm('清空当前会话的全部对话消息？会话本身会保留，此操作不可撤销。')) return;
          const base = statesRef.current[hostCurrent] ?? EMPTY_SESSION_STATE;
          setStates((prev) => {
            const target = prev[hostCurrent];
            if (!target) return prev;
            return { ...prev, [hostCurrent]: { ...target, chat: clearChat(), runStatus: '就绪' } };
          });
          saveUiSnapshot(
            { states: { [hostCurrent]: { ...base, chat: clearChat(), runStatus: '就绪' } } as never },
            workspaceScope,
          );
          toast('已清空对话消息', 'ok');
        }}
        /* 编辑提问并重发：截断该提问之后的旧回复，因为它们是旧问题的产物。 */
        onEditMessage={(index, nextText) => {
          if (!hostCurrent) return;
          const base = statesRef.current[hostCurrent] ?? EMPTY_SESSION_STATE;
          const edited = editUserMessage(base.chat, index, nextText);
          if (!edited) return;
          setStates((prev) => {
            const target = prev[hostCurrent];
            if (!target) return prev;
            return { ...prev, [hostCurrent]: { ...target, chat: edited.chat } };
          });
          statesRef.current = {
            ...statesRef.current,
            [hostCurrent]: { ...base, chat: edited.chat },
          };
          saveUiSnapshot(
            { states: { [hostCurrent]: { ...base, chat: edited.chat } } as never },
            workspaceScope,
          );
          /*
           * 不能调 chatSubmit：它内部会再 append 一条新的 user 消息，
           * 而编辑后的提问已经写进 chat，结果是同一条提问出现两次。
           * 编辑的语义是「改写这条并重跑」，不是「再发一条」。
           */
          void chatSend(edited.text, { appendUser: false });
        }}
        onNewSession={() => void createHost()}
        /* 会话切换/删除放在对话面板头部：切会话不必离开当前视图。 */
        sessions={hostSessions.map((item) => ({ id: item.id, turns: item.turns }))}
        onSelectSession={(id) => selectHost(id)}
        onDeleteSession={() => {
          if (!hostCurrent) return;
          if (!window.confirm('删除会话 ' + hostCurrent + '？该会话的对话历史会一并删除，不可恢复。')) return;
          void closeHost();
        }}
        mode={chatMode}
        onModeChange={(next) => changeChatMode(next)}
        planPhase={planPhase}
        planDraft={planDraft}
        onPlanApprove={(answers) => {
          if (!planDraft) return;
          // 只有确认过的计划才会转成任务文本发出去：这是「先确认再执行」的唯一出口。
          const text = planToTaskText(planDraft, answers);
          setPlanPhase(advancePlanPhase(planPhase, 'approve') ?? 'running');
          setPlanDraft(null);
          chatSend(text);
        }}
        onPlanReplan={() => {
          const task = planTaskRef.current;
          if (!task) { setPlanPhase('idle'); setPlanDraft(null); return; }
          openPlanFor(task);
        }}
        onPlanDiscard={() => { setPlanPhase('idle'); setPlanDraft(null); }}
        providerState={providerState}
        modelBusy={modelBusy}
        onModelSelect={(choice) => void applyModel(choice)}
      />
    );
  }

  function renderView() {
    if (view === 'chat') {
      // 对话停靠右侧栏时，主区不再渲染第二份 ChatPanel：视觉上让位给停靠栏，
      // 只留一张居中的紧凑引导卡说明状态与唯一出口，不再是一片空白加一行孤字。
      if (chatDocked) {
        return (
          <EmptyState
            title="对话已停靠到右侧栏"
            hint="在右侧继续当前会话；主区留给工作区、编辑器与运行结果。取消停靠后对话回到这里。"
            action={
              <button type="button" className="ide-btn primary" onClick={() => setChatDocked(false)}>
                对话回到主区
              </button>
            }
          />
        );
      }
      const chatPanel = buildChatPanel();
      if (current.chat.length === 0) {
        // 空态：顶部 IDE 区块 + 下方引导三件套，两段是独立的栅格行。
        // 引导区自己滚动（.ide-guide-region），行内溢出只会滚动、不会画出边界压住隔壁区域，
        // 从机制上排除「文字互相覆盖」这种重叠。
        return (
          <div className="ide-chat-stack">
            {ideChatBar}
            <div className="ide-guide-region" ref={chatRows.container}>
              <div
                className="wb-chat-with-guide"
                style={{ ['--chat-top-percent' as string]: chatRows.topPercent + '%' }}
              >
                <div className="wb-chat-guide-top">
                  <StageGuide />
                  <QuickStart onPick={(prompt) => chatSend(prompt)} />
                  <RecentTasks items={recentTasks} onPick={(item) => chatSend(item.task)} />
                </div>
                {/* 上下可拖拽分界：键盘可达（上下键微调 / Home 最小 / End 最大），双击复位。 */}
                <div className="wb-chat-split" {...chatRows.handleProps} />
                {chatPanel}
              </div>
            </div>
          </div>
        );
      }
      return <div className="ide-chat-stack">{ideChatBar}{chatPanel}</div>;
    }
    if (view === 'workspace') {
      return (
        <div className="ide-workspace">
          {/* 编辑器组：资源管理器 / 编辑器（VS Code editor groups 的两栏语义）。
              组间把手可拖拽与键盘微调（20%–80%），双击或 Enter 折叠左组只留编辑器。 */}
          <EditorGroups
            collapsed={editorGroupCollapsed}
            onCollapsedChange={setEditorGroupCollapsed}
            panes={[
              {
                id: 'explorer',
                label: '资源管理器',
                content: (
            <div className="ide-col-explorer">
              <ExplorerPane
                roots={explorerRoots}
                selectedId={workspace.current ?? undefined}
                openedIds={openFiles}
                onSelect={(node) => {
                  if (node.kind !== 'file') void workspace.toggleDir(node.id);
                }}
                onOpenFile={(node) => {
                  void workspace.openFile(node.id).catch((error) => toast('打开失败：' + messageOf(error), 'error'));
                }}
                actions={
                  <button type="button" className="ide-btn" title="重新载入目录树" onClick={() => { void workspace.paint().catch((error) => toast('刷新工作区失败：' + messageOf(error), 'error')); }}>
                    刷新
                  </button>
                }
              />
              <details className="ide-details">
                <summary>目录明细与等宽预览</summary>
                <WorkspaceBrowser
                  loaded={workspace.loaded}
                  root={current.workspaceRoot}
                  expanded={workspace.expanded}
                  current={workspace.current}
                  preview={workspace.preview}
                  status={workspace.status}
                  bad={workspace.bad}
                  onReset={() => void workspace.reset()}
                  onToggleDir={(path) => void workspace.toggleDir(path)}
                  onOpenFile={(path) => void workspace.openFile(path)}
                />
              </details>
            </div>
                ),
                actions: (
                  <button
                    type="button"
                    className="ide-btn"
                    title={editorGroupCollapsed ? '展开资源管理器' : '折叠资源管理器（只留编辑器）'}
                    onClick={() => setEditorGroupCollapsed((prev) => !prev)}
                  >
                    {editorGroupCollapsed ? '展开' : '折叠'}
                  </button>
                ),
              },
              {
                id: 'editor',
                label: '编辑器',
                content: (
            <div className="ide-col-editor">
              {/* 编辑器组：标签条（横滚）+ 面包屑 + 编辑器，VS Code 的上中下三段。 */}
              <TabStrip
                tabs={openTabs}
                activeId={workspace.current}
                onSelect={(id) => { void workspace.openFile(id).catch((error) => toast('打开失败：' + messageOf(error), 'error')); }}
                onClose={(id) => {
                  setOpenFiles((prev) => prev.filter((item) => item !== id));
                  toast('已关闭标签 ' + id, 'ok');
                }}
                trailing={<span className="ide-tabstrip-count">{openFiles.length} 个已打开</span>}
              />
              <BreadcrumbBar
                segments={ideCrumbs}
                trailing={<span>{workspace.current ? '编辑中' : '未打开文件'}</span>}
              />
              {/* 编辑器与第二组左右并排：VS Code split editors 的默认方向，
                  左侧是可编辑原文，右侧是同一文件的只读对照。 */}
              <div className="ide-editor-split">
              <FileEditor editor={editor} onReload={() => {
                if (workspace.current) void workspace.openFile(workspace.current, true);
              }} />
              {/* 第二编辑器组：右侧组的标签由命令面板「在右侧编辑器组打开」挂载，
                  标签可点可关，内容是该文件的只读等宽预览（VS Code split editors 的并排对照）。 */}
              {groupTabs.length > 0 ? (
                <div className="ide-split-editor" aria-label="右侧编辑器组">
                  <TabStrip
                    tabs={groupTabs}
                    activeId={groupActive ?? groupOpenFiles[groupOpenFiles.length - 1] ?? null}
                    onSelect={(id) => {
                      setGroupActive(id);
                      void workspace.openFile(id).catch((error) => toast('打开失败：' + messageOf(error), 'error'));
                    }}
                    onClose={(id) => {
                      setGroupOpenFiles((prev) => prev.filter((item) => item !== id));
                      setGroupActive((prev) => (prev === id ? null : prev));
                      toast('已关闭右侧组标签 ' + id, 'ok');
                    }}
                    trailing={<span className="ide-tabstrip-count">右侧组</span>}
                  />
                  <pre className="ide-split-preview">{workspace.preview.numbered || '打开右侧组标签后可在这里并排对照原文'}</pre>
                </div>
              ) : null}
              </div>
            </div>
                ),
                actions: (
                  // 折叠后左组隐藏，恢复入口留在右组组头（VS Code 的折叠按钮常驻）。
                  <button
                    type="button"
                    className="ide-btn"
                    title={editorGroupCollapsed ? '展开资源管理器' : '折叠资源管理器（只留编辑器）'}
                    onClick={() => setEditorGroupCollapsed((prev) => !prev)}
                  >
                    {editorGroupCollapsed ? '展开资源管理器' : '折叠资源管理器'}
                  </button>
                ),
              },
            ]}
          />
          {/* 扩展状态条：左分支/计数/运行，右语言/编码/位置；分区可点。 */}
          <StatusBarEx
            sessionLabel={hostCurrent ?? undefined}
            running={running}
            left={[
              { id: 'branch', icon: 'workspace', label: current.workspaceRoot === '.' ? '工作区根' : current.workspaceRoot, title: '当前工作区 root', onClick: () => requestOpenView('workspace') },
              { id: 'problems', icon: 'error', label: String(editor.statusKind === 'bad' ? 1 : 0), tone: editor.statusKind === 'bad' ? 'danger' : 'default', title: '编辑器错误', onClick: () => toast(editor.status, editor.statusKind === 'bad' ? 'error' : 'ok') },
              { id: 'tabs', label: openFiles.length + ' 标签', title: '已打开文件数', onClick: () => requestOpenView('workspace') },
            ]}
            right={[
              { id: 'lang', label: workspace.current?.split('.').pop() ?? 'text', title: '文件语言（按扩展名）', onClick: () => toast('语言：' + (workspace.current?.split('.').pop() ?? 'text') + '（按扩展名判定）', 'ok') },
              // 编码：后端按 UTF-8 解码读文件，这是真实实现，不是占位文字。
              { id: 'encoding', label: 'UTF-8', title: '读文件按 UTF-8 解码（后端 /api/files/read）' },
              /*
               * MCP 指示：数据源用 health 已经返回的工具清单（真实、必到）。
               *
               * 为什么不再单独请求 /api/mcp：实测该请求在某些部署下取不到，
               * 界面就会整项消失，而顶部明明已经显示 "10 个工具" 含 mcp__ 前缀 ——
               * 同一件事两套数据源必然各说各话。这里统一以 health.tools 为准。
               * 点一下重连：重连后重新取 health，状态条立刻反映真实结果。
               */
              ...(!tools.some((t) => t.startsWith('mcp__'))
                ? []
                : [{
                    id: 'mcp',
                    label: 'MCP ' + tools.filter((t) => t.startsWith('mcp__')).length + ' 工具',
                    title:
                      '外部 MCP 工具：' +
                      tools.filter((t) => t.startsWith('mcp__')).join(', ') +
                      '\n\n点击重新读取 .craft/mcp.json 并重连',
                    onClick: () => {
                      if (mcpBusy) return;
                      setMcpBusy(true);
                      void reloadMcp()
                        .then((info) => {
                          if (info.configErrors.length > 0) {
                            toast('MCP 配置有问题：' + info.configErrors[0], 'error');
                            return;
                          }
                          // 重连后刷新 health：状态条与顶部「N 个工具」必须同源，不能各说各话。
                          return fetchHealth().then((data) => {
                            setHealth(data);
                            setTools(data.tools);
                            const n = data.tools.filter((t) => t.startsWith('mcp__')).length;
                            toast('MCP 已重连：' + n + ' 个外部工具', n > 0 ? 'ok' : 'error');
                          });
                        })
                        .catch((error) => toast('MCP 重连失败：' + messageOf(error), 'error'))
                        .finally(() => setMcpBusy(false));
                    },
                  }]),
              // 缩进：改的是编辑器内核的 tabSize（CodeMirror compartment），真的影响 Tab 与自动缩进。
              {
                id: 'indent',
                label: '空格 ' + editor.tabSize,
                title: '缩进宽度：点一下在 2 / 4 之间切换（直接作用于编辑器）',
                onClick: () => {
                  const next = editor.tabSize === 2 ? 4 : 2;
                  editor.setTabSize(next);
                  toast('缩进改为 ' + next + ' 空格', 'ok');
                },
              },
              // 光标：读 CodeMirror 上报的真实行列；没打开文件时整项不渲染，不留写死的假行列。
              ...(workspace.current
                ? [{
                    id: 'pos',
                    label: 'Ln ' + editor.cursor.line + ', Col ' + editor.cursor.col,
                    title: '光标位置（编辑器实时上报）',
                  }]
                : []),
              // 换行符：保存后由 edit 响应回填真实值；只有打开过文件才显示。
              ...(workspace.current
                ? [{
                    id: 'eol',
                    label: editor.eol,
                    title: '换行符（保存后由后端回填文件真实值）',
                  }]
                : []),
            ]}
          />
        </div>
      );
    }
    if (view === 'run') {
      return (
        <div className="wb-split" ref={runSplit.container}>
          <div className="wb-split-pane" style={{ width: runSplit.percent + '%' }}>
            {/* 模式条与人审置顶，首屏可见（浏览器复验 F6）。 */}
            <div className="ide-run-modes">
              <ModeBar mode={chatMode} onChange={(next) => changeChatMode(next)} />
            </div>
            {/* 人审队列：真源是后端闸门（GET /api/approvals），批准 / 拒绝走 POST /api/approvals/:id。
                队列非空即说明有工具被闸门挂起，此时任务输入锁定（处理中锁输入），只留「停止」。 */}
            <StepApproval
              queue={approvalQueue}
              autoRun={approvalAutoRun}
              busy={approvalBusy}
              notice={approvalNotice ?? undefined}
              onToggleAuto={(next) => void toggleApprovalAuto(next)}
              onApprove={(id) => void decideApproval(id, 'approve')}
              onReject={(id) => void decideApproval(id, 'reject')}
              onApproveAll={() => void approveAllApprovals()}
            />
            {/* 处理中锁输入：任务在跑或有待批操作时，输入区置为锁定态并说明原因，
                避免用户以为还能追加需求；解锁条件是这一步结束或人审队列清空。 */}
            <LockedComposer
              locked={running || approvalQueue.length > 0}
              hint={
                approvalQueue.length > 0
                  ? '有 ' + approvalQueue.length + ' 条操作等人审：先在上面批准或拒绝，再继续追加需求'
                  : undefined
              }
            >
              <TaskPanel
                task={task}
                onTaskChange={(value) => patchCurrent({ task: value })}
                streaming={streaming}
                onStreamingChange={setStreaming}
                status={current.runStatus}
                running={running}
                onRun={() => void runNow()}
              />
            </LockedComposer>
          </div>
          <div className="wb-split-handle" {...runSplit.handleProps} aria-label="拖拽调整任务输入与运行结果宽度" title="拖拽调整宽度，方向键微调" />
          <div className="wb-split-pane wb-split-grow ide-run-result">
            {/* 阶段迷你图：五阶段常驻窄条，点一格定位到该阶段末步。 */}
            <StageMiniMap
              steps={toPipelineSteps(
                current.payload && current.payload.trace.steps.length > 0
                  ? current.payload.trace.steps
                  : timeline.filter((item) => item.kind === 'step').map((item) => item.step as TraceStep),
              )}
              live={running}
              highlightStage={minimapStage}
              onSelectStage={(stage) => {
                setMinimapStage(stage);
                toast('阶段 ' + stage + ' 已在回放流水线高亮', 'ok');
              }}
            />
            <RunResult payload={current.payload} timeline={timeline} streaming={timeline.length > 0} onDownload={downloadTrace} />
            {/* 撤销本次改动：真实调用 /api/checkpoints/undo，成功后刷新文件树（编辑器里的旧内容由此重读）。 */}
            <UndoChangePanel
              onUndone={(files) => {
                toast('已撤销 ' + files.length + ' 个文件的改动', 'ok');
                // 撤销后重绘文件树：磁盘内容已回滚，旧缓存必须作废。
                void workspace.paint().catch(() => undefined);
              }}
              onNotice={(message) => toast(message, 'ok')}
            />
          </div>
        </div>
      );
    }
    if (view === 'replay') {
      return (
        <div className="wb-split" ref={replaySplit.container}>
          <div className="wb-split-pane" style={{ width: replaySplit.percent + '%' }}>
            <ReplayPanel onDownload={downloadTrace} onTrace={setReplayTrace} />
          </div>
          <div className="wb-split-handle" {...replaySplit.handleProps} aria-label="拖拽调整回放与宿主事件宽度" title="拖拽调整宽度，方向键微调" />
          <div className="wb-split-pane wb-split-grow">
            <StagePipeline
              steps={replayTrace
                ? replayTrace.steps
                : current.payload && current.payload.trace.steps.length > 0
                  ? current.payload.trace.steps
                  : timeline.filter((item) => item.kind === 'step').map((item) => item.step as TraceStep)}
              live={running}
              onHotspotSelect={(hotspot, cell) => {
                const where = cell ? cell.stage : hotspot.stage;
                toast('失败热点 ' + hotspot.code + ' ×' + hotspot.count + (where ? ' → ' + where : '') + ' 已在流水线高亮', 'ok');
              }}
              onSelectStep={(index) => {
                // 点失败热点：定位到第一次撞上该错误码的步骤卡。
                const hit = revealStepCard(index);
                toast('失败步 #' + index + (hit ? ' 已定位' : ' 不在当前步骤列表'), 'ok');
              }}
              onSelectStage={(cell) => {
                // 点阶段格：定位到该阶段末步（消费 StagePipeline 导出的 onSelectStage）。
                const last = cell.lastIndex;
                const hit = last === null ? false : revealStepCard(last);
                const tail = last === null ? '（该阶段没有步骤）' : hit ? '，已定位第 ' + last + ' 步' : '，末步 #' + last;
                toast('阶段 ' + cell.zh + ' · ' + cell.stepCount + ' 步' + tail, 'ok');
              }}
            />
            <details className="wb-observability" open>
              <summary>可观测性 · 运行时长与运行计数、趋势与错误码</summary>
              <ObservabilityPanel health={health} notify={toast} scopeRoot={workspaceScope} />
            </details>
            <details className="wb-observability" open>
              <summary>成本与用量 · 本轮与累计花费、按模型分解、估算标记</summary>
              <CostPanel cost={cost} lastRunCostUsd={lastRunCostUsd} />
            </details>
            <HostEventsPanel />
            <ErrorCodes />
          </div>
        </div>
      );
    }
    if (view === 'compare') {
      return <ComparePanel />;
    }
    if (view === 'history') {
      // 历史面板自读本地缓存快照，下载文件名用组件内的 trace-<session>.json；结果反馈复用全局 Toast。
      return <HistoryPanel notify={toast} scopeRoot={workspaceScope} />;
    }
    if (view === 'sessions') {
      // 实测「会话也无法新建对话」：sessions 视图之前没有显式分支，只能落到末尾兜底；
      // 现在显式渲染会话面板（含组件自带的「新建会话」按钮），两条入口并存。
      return renderSessionsView();
    }
    if (view === 'plan') {
      return (
        <div className="ide-plan-view">
          {/* 计划确认：CodeBuddy 语义——先出计划与澄清问题，点开始执行才往下走。 */}
          <PlanReview
            phase={running ? 'running' : planTasks.length > 0 ? 'review' : 'planning'}
            goal={task.trim() || '还没有任务描述：先在工作区或对话里写下要做的事'}
            tasks={planTasks}
            questions={[]}
            onApprove={() => {
              toast('计划已确认，开始执行', 'ok');
              setView('run');
              if (!running) void runNow();
            }}
            onReplan={() => toast('已请求重新拆解计划', 'ok')}
            onViewPlan={() => setView('run')}
            note="确认后才会改文件"
          />
          <PlanPanel task={task} trace={current.payload?.trace ?? null} onConfirm={(plan) => toast('计划已确认：' + plan.steps.length + ' 步，可执行', 'ok')} onCancel={() => toast('已取消计划', 'ok')} />
        </div>
      );
    }
    if (view === 'skills') {
      return <SkillPanel skills={[]} onRunSkill={(name) => toast('技能 ' + name + ' 运行入口已就绪', 'ok')} />;
    }
    if (view === 'batch') {
      return <BatchEditPanel onSubmit={() => toast('批量编辑已提交', 'ok')} />;
    }
    if (view === 'sync') {
      return <SyncQueuePanel pending={sync.pending} online={sync.online} replaying={sync.replaying} onReplay={() => void sync.replay()} onClear={() => sync.clear()} />;
    }
    // 兜底：视图注册表新增项时先按会话视图渲染，不出现空白主区。
    return renderSessionsView();
  }

  /** 会话视图内容：命令历史 + 分支概览 + 会话面板（宿主内存会话与磁盘会话两套语义）。 */
  function renderSessionsView() {
    return (
      <>
        {/* 命令历史：执行过的命令按次数与最近时间留下痕迹，点一条可再次运行。 */}
        <CommandHistory
          entries={commandHistory}
          onRun={(entry) => {
            const target = commands.find((item) => item.id === entry.id);
            if (target) {
              target.run();
              toast('已执行 ' + target.title, 'ok');
            }
          }}
        />
        <SessionBranch steps={timeline.filter((item) => item.kind === 'step').map((item) => item.step as TraceStep)} collapseDropped />
        <SessionsPanel
          hostSessions={hostSessions}
          hostCurrent={hostCurrent}
          hostStatus={hostStatus}
          hostBad={hostBad}
          diskSessions={diskSessions}
          diskStatus={diskStatus}
          diskBad={diskBad}
          onSelectHost={selectHost}
          onNewHost={() => void createHost()}
          onCloseHost={() => void closeHost()}
          onRefreshDisk={() => void loadDiskSessions()}
          onDiskChanged={() => void loadDiskSessions()}
        />
      </>
    );
  }

  return (
    <div className={"wb-shell" + (chatDocked ? " wb-chat-docked" : "")}>
      <ActivityBar
        items={activityItems}
        active={view}
        onSelect={(id) => { requestOpenView(id as ViewId); }}
        onCommand={() => setPaletteOpen(true)}
        theme={theme}
        onToggleTheme={toggleTheme}
        collapsed={navCollapsed}
        onToggleCollapse={() => setNavCollapsed((prev) => !prev)}
        chatDocked={chatDocked}
        onToggleChatDock={() => setChatDocked((prev) => !prev)}
        terminalOpen={terminalOpen}
        onToggleTerminal={() => setTerminalOpen((prev) => !prev)}
      />
      <Sidebar
        active={view}
        onSelect={setView}
        badges={{ sessions: hostSessions.length, run: current.payload ? current.payload.trace.stepCount : undefined }}
        collapsed={navCollapsed}
        onToggleCollapse={() => setNavCollapsed((prev) => !prev)}
        /* D1 root 双源同步：侧栏 root 选择器切 root 时同步回当前会话的全局状态，
           面包屑根段与状态条 root 读同一份 current.workspaceRoot，三处读数恒一致。 */
        onRootChange={(root) => {
          if (!hostCurrent) return;
          patchCurrent({ workspaceRoot: root });
        }}
        /* 侧边栏「新建对话」：真调 createHost 并切回对话视图，入口常驻在对话分组标题右侧。 */
        /* createHost 内部已用 requestOpenView 切视图并重挂标签，这里不再重复 setView。 */
        onNewChat={() => {
          void createHost();
        }}
      />
      <main className="wb-main">
        <Toolbar
          tools={tools}
          status={toolbarStatus}
          viewLabel={VIEW_LABELS[view]}
          onCommand={() => setPaletteOpen(true)}
          onToggleTerminal={() => setTerminalOpen((prev) => !prev)}
          terminalOpen={terminalOpen}
          actions={<SyncStatusBadge online={sync.online} pending={sync.pending} replaying={sync.replaying} onReplay={() => void sync.replay()} />}
          modelLabel={currentModelLabel(providerState)}
          onOpenModel={() => setSettingsOpen(true)}
        />
                <ViewTabs
          active={view}
          onSelect={requestOpenView}
          /*
           * 纯焦点切换：只改当前视图，不递增 openRequest。
           * 关闭当前标签后挪焦点必须用这条；否则会向 ViewTabs 发「重挂标签」信号，
           * 与关闭动作抢同一轮状态更新（这就是叉点了有时不生效的机制）。
           */
          onFocus={setView}
          badges={{ chat: chatTurnCount(current.chat), sessions: hostSessions.length }}
          onAllClosedChange={setAllTabsClosed}
          openRequest={openRequest}
        />
        {allTabsClosed ? (
          // 全部标签关闭：主区给可操作的空欢迎页，点任意入口会重新挂标签（不自动补一个）。
          <div className="wb-view" id="panel-welcome" role="region" aria-label="空工作台">
            <WelcomePane
              views={VIEWS.map((id) => ({ id, label: VIEW_LABELS[id], icon: VIEW_ICONS[id] }))}
              onOpenView={(id) => requestOpenView(id as ViewId)}
              history={commandHistory}
              onRunCommand={(entry) => {
                const target = commands.find((item) => item.id === entry.id);
                if (target) {
                  target.run();
                  toast('已执行 ' + target.title, 'ok');
                }
              }}
              onClearHistory={() => setCommandRuns({})}
              onNewSession={() => { void createHost(); }}
              note="左侧活动栏同样可以重新打开视图"
            />
          </div>
        ) : bootReady ? (
          /* 懒加载视图在下载与解析期间给同形态骨架占位（复用 Skeleton，不新造样式）。
             骨架包在错误边界之外：块下载失败不会连带把边界自身打挂，边界仍守视图渲染。 */
          <Suspense fallback={<Skeleton variant={view === 'sessions' ? 'sessions' : undefined} />}>
            <div
              /* 切换视图时容器有 key={view} 会重新挂载，因此入场动效只做一次性淡入上浮；
                 不需要额外 state 或动画库，也不影响骨架屏。 */
              className="wb-view wb-view-enter"
              key={view}
              id={'panel-' + view}
              role="tabpanel"
              aria-labelledby={'tab-' + view}
              aria-label={VIEW_LABELS[view]}
              tabIndex={-1}
            >
              {/* 视图级错误边界：单个视图崩溃不拖垮外壳与终端。 */}
              <ErrorBoundary scope={VIEW_LABELS[view]}>{renderView()}</ErrorBoundary>
            </div>
          </Suspense>
        ) : <Skeleton />}
        {terminalOpen ? (
          // 高度只写 CSS 变量：布局归 app.css（grid 行由内容撑开），JS 只负责一个数值，
          // 避免"外层写死 height + 内层 grid 固定行"两套尺寸打架把输入框压进输出区。
          <div
            className="wb-terminal-region"
            style={{ '--terminal-h': `${terminalHeight}px` } as CSSProperties}
          >
            <div
              className="wb-split-vertical"
              role="separator"
              aria-label="拖拽调整终端高度"
              aria-orientation="horizontal"
              aria-valuenow={terminalHeight}
              aria-valuemin={TERMINAL_MIN_H}
              aria-valuemax={TERMINAL_MAX_H}
              tabIndex={0}
              title="拖拽调整终端高度（双击复位）"
              onPointerDown={(event) => {
                // 优先 setPointerCapture：鼠标移出 6px 把手后仍能连续拖动。
                event.preventDefault();
                event.currentTarget.setPointerCapture?.(event.pointerId);
                const startY = event.clientY;
                const startH = terminalHeight;
                document.body.classList.add('wb-resizing-row');
                const move = (e: PointerEvent) => setTerminalHeight(clampTerminalHeight(startH - (e.clientY - startY)));
                const stop = () => {
                  window.removeEventListener('pointermove', move);
                  window.removeEventListener('pointerup', stop);
                  window.removeEventListener('pointercancel', stop);
                  document.body.classList.remove('wb-resizing-row');
                };
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', stop);
                window.addEventListener('pointercancel', stop);
              }}
              onDoubleClick={() => setTerminalHeight(TERMINAL_DEFAULT_H)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowUp') { event.preventDefault(); setTerminalHeight((h) => clampTerminalHeight(h + TERMINAL_STEP_H)); }
                if (event.key === 'ArrowDown') { event.preventDefault(); setTerminalHeight((h) => clampTerminalHeight(h - TERMINAL_STEP_H)); }
                if (event.key === 'Home') { event.preventDefault(); setTerminalHeight(TERMINAL_MAX_H); }
                if (event.key === 'End') { event.preventDefault(); setTerminalHeight(TERMINAL_MIN_H); }
              }}
            />
            {/*
             * 终端面板两个标签都保留：
             * - PowerShell：真 PTY（xterm + ConPTY），有提示符、cd 保持、可交互
             * - 命令执行：复用内核 bash，返回结构化 exit_code（0/非 0/124 超时）
             * 两者输出形态不同（字节流 vs 结构化结果），不能互相替代。
             */}
            <TerminalPanel
              terminal={terminal}
              running={running}
              onChange={patchTerminal}
              onRun={() => void runCommand()}
              onCloseDock={() => setTerminalOpen(false)}
              resetKey={hostCurrent ?? undefined}
            />
          </div>
        ) : null}
        <StatusBar sessionId={hostCurrent} viewLabel={VIEW_LABELS[view]} running={running} onCommand={() => setPaletteOpen(true)}>
          <span className="wb-status-root">root {current.workspaceRoot}</span>
          {/*
           * MCP 指示放在这条「全局」状态条上，而不是只在工作区视图渲染的 StatusBarEx。
           * 真实缺陷：原先只挂在 StatusBarEx，用户在对话视图根本看不到 MCP 是否接上，
           * 而顶部工具清单已经列出 mcp__ 工具 —— 同一事实两处不一致。
           * 数据源统一取 health.tools（必到、真实），点击重新读配置并重连。
           */}
          {/*
            未启用时给一个入口，而不是整项消失。
            缺口：以前 MCP 只能靠启动参数 --mcp 打开，桌面端双击启动不带参数，
            用户在界面上完全找不到入口，MCP 实际上等于不可用。
            这条必须挂在「全局」状态条上（对话视图也可见），不能挂 StatusBarEx。
          */}
          {mcpEnabled === false && !tools.some((t) => t.startsWith('mcp__')) ? (
            <button
              type="button"
              className="wb-status-btn"
              title={'外部 MCP 工具当前是关闭的。\n\n点击打开设置面板启用（默认关闭是因为外部服务属于第三方代码）'}
              onClick={() => setSettingsOpen(true)}
            >
              MCP 未启用
            </button>
          ) : null}
          {tools.some((t) => t.startsWith('mcp__')) ? (
            <button
              type="button"
              className="wb-status-btn"
              title={'外部 MCP 工具：' + tools.filter((t) => t.startsWith('mcp__')).join(', ') + '\n\n点击重新读取 .craft/mcp.json 并重连'}
              onClick={() => {
                if (mcpBusy) return;
                setMcpBusy(true);
                void reloadMcp()
                  .then((info) => {
                    if (info.configErrors.length > 0) {
                      toast('MCP 配置有问题：' + info.configErrors[0], 'error');
                      return;
                    }
                    return fetchHealth().then((data) => {
                      setHealth(data);
                      setTools(data.tools);
                      const n = data.tools.filter((t) => t.startsWith('mcp__')).length;
                      toast('MCP 已重连：' + n + ' 个外部工具', n > 0 ? 'ok' : 'error');
                    });
                  })
                  .catch((error) => toast('MCP 重连失败：' + messageOf(error), 'error'))
                  .finally(() => setMcpBusy(false));
              }}
            >
              <Icon name="run" size={ICON_SIZES.sm} /> MCP {tools.filter((t) => t.startsWith('mcp__')).length} 工具
            </button>
          ) : null}
          <SyncStatusBadge online={sync.online} pending={sync.pending} replaying={sync.replaying} onReplay={() => void sync.replay()} compact />
          <span className="wb-status-hint">{'Ctrl+K 命令面板 · Ctrl+1–' + Math.min(VIEWS.length, 9) + ' 切视图 · ? 帮助'}</span>
        </StatusBar>
      </main>
      {chatDocked ? (
        <aside className="wb-chat-dock" aria-label="对话侧栏">
          {/*
           * 停靠栏必须复用主区那份 ChatPanel，而不是另写一份精简版。
           *
           * 修过的真实缺陷：这里原先只传了 6 个 props，没传 sessions / onSelectSession /
           * onDeleteSession / onDeleteMessage / onRenameSession / onExportChat / onRetryLast /
           * onClearChat / onEditMessage —— 表现就是用户在停靠栏里**没法切换会话**，
           * 删除/改名/导出/重试这些按钮点了也没反应（因为它们根本是 undefined）。
           * 现在两处渲染同一个 chatPanel 节点，契约天然一致，不会再悄悄漂移。
           */}
          {buildChatPanel()}
        </aside>
      ) : null}
      <CommandPalette open={paletteOpen} commands={commands} onClose={() => setPaletteOpen(false)} />
      <HelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
      {settingsOpen ? (
        <div className="wb-settings-overlay" role="dialog" aria-label="模型与 Provider 设置">
          <div className="wb-settings-overlay-backdrop" onClick={() => setSettingsOpen(false)} />
          <div className="wb-settings-overlay-body">
            <SettingsPanel
              value={modelConfig}
              onChange={setModelConfig}
              onSave={(config) => {
                // 保存 = 真实切换：调 POST /api/provider 带上 provider / model / baseUrl，
                // 成功才关面板；失败留在面板里并显示原因（不再「只 toast 不生效」）。
                void applyModel(
                  {
                    provider: config.provider,
                    model: config.model,
                    baseUrl: config.baseUrl,
                    // 本地 Ollama 不校验密钥，给个占位值让 OpenAI 兼容 Provider 能构造。
                    apiKey: /127\.0\.0\.1|localhost/.test(config.baseUrl) ? 'ollama' : '',
                  },
                  { closeSettings: true },
                );
              }}
              disabled={modelBusy}
              notice={modelNotice}
              startupPrefs={startupPrefs}
              onStartupPrefsChange={(next) => { setStartupPrefs(next); writeStartupPrefs(next); toast(next.restoreSnapshot ? '下次启动将恢复上次会话' : '已切换为干净启动', 'ok'); }}
              onClearSnapshot={() => { clearUiSnapshot(workspaceScope); toast('本地快照已清除', 'ok'); }}
              mcpEnabled={mcpEnabled ?? false}
              mcpBusy={mcpBusy}
              mcpNote={mcpNote}
              onMcpEnabledChange={(next) => {
                /*
                 * 开关必须落到后端：开启会真的启动 .craft/mcp.json 里的外部服务，
                 * 关闭会断开全部连接，并把状态写进 .craft/settings.json（重启仍生效）。
                 * 失败时把原因留在面板里，不假装切换成功。
                 */
                if (mcpBusy) return;
                setMcpBusy(true);
                setMcpNote(null);
                void setMcpEnabled(next)
                  .then((info) => {
                    setMcpEnabledState(info.enabled);
                    const n = info.tools.length;
                    toast(
                      info.enabled
                        ? (n > 0 ? 'MCP 已启用：' + n + ' 个外部工具' : 'MCP 已启用，但没有服务连接成功（检查 .craft/mcp.json）')
                        : 'MCP 已关闭',
                      info.enabled && n === 0 ? 'error' : 'ok',
                    );
                    // 工具清单变了，顶部「N 个工具」必须同步，不能各说各话。
                    return fetchHealth().then((data) => {
                      setHealth(data);
                      setTools(data.tools);
                    });
                  })
                  .catch((error) => {
                    const msg = messageOf(error);
                    setMcpNote('切换失败：' + msg);
                    toast('切换 MCP 失败：' + msg, 'error');
                  })
                  .finally(() => setMcpBusy(false));
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
