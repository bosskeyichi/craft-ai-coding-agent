/**
 * 后端接口的唯一出口：全部请求集中在这里，组件不直接拼 URL。
 * 本阶段后端契约不变，这里只封装既有端点与错误码透传。
 */
import type {
  CostResponse,
  EditFileResponse,
  HealthResponse,
  HostSession,
  ListFilesResponse,
  ReadFileResponse,
  SessionRecordView,
  SessionSummary,
  TerminalResponse,
  WebRunPayload,
  WriteFileResponse,
} from '../lib/protocol';
import { messageOf } from '../lib/error';

export type * from '../lib/protocol';
export type { AgentTrace, TraceStep, TraceStepResult } from '../lib/trace';
export { TRACE_VERSION, assertTrace, parseReplayTrace } from '../lib/trace';

/** 统一错误：保留后端 error.code，供界面显示可操作原因。 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface ErrorEnvelope {
  ok: false;
  error: { code: string; message: string };
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as { ok?: unknown; error?: unknown };
  if (candidate.ok !== false) return false;
  const error = candidate.error as { code?: unknown; message?: unknown } | undefined;
  return typeof error?.code === 'string' && typeof error.message === 'string';
}

/** 读取 JSON 响应；非 2xx 或 ok:false 时抛带 code 的 ApiError。 */
async function readJson<T>(res: Response): Promise<T> {
  const raw = await res.text();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    throw new ApiError(res.status, `HTTP_${res.status}`, `响应不是合法 JSON（HTTP ${res.status}）`);
  }
  if (!res.ok || !(parsed as { ok?: unknown }).ok) {
    if (isErrorEnvelope(parsed)) {
      throw new ApiError(res.status, parsed.error.code, parsed.error.message);
    }
    throw new ApiError(res.status, `HTTP_${res.status}`, `HTTP ${res.status}`);
  }
  return parsed as T;
}

/* ------------------------------------------------------------------ *
 * 多工作区：root 注册表 + 请求路径映射
 * - 浏览器里保存多个 root（localStorage，只存路径字符串，不存文件内容）；
 * - 所有文件/终端请求都按当前 root 映射：对外路径仍是「相对工作区根」的
 *   稳定写法（树节点、编辑器基线、预览标题共用一套），只在请求边界上减
 *   前缀、在响应边界上加前缀；
 * - 越界由后端 resolveInside 拦成 400 PATH_OUTSIDE_WORKSPACE，前端只做
 *   字符串级预判，不替代后端校验。
 * ------------------------------------------------------------------ */

/** 可保存的 root 数量上限：与本地快照的会话上限同量级，避免缓存无限膨胀。 */
export const MAX_WORKSPACE_ROOTS = 8;
/** localStorage 键：只存 root 字符串与当前选中项。 */
export const WORKSPACE_ROOTS_KEY = 'coding-agent-workspace-roots-v1';
/** root 变化事件：Sidebar 切换后广播，文件树等分区可按需订阅重绘。 */
export const WORKSPACE_ROOT_EVENT = 'wb:workspace-roots-change';

export interface WorkspaceRootsState {
  /** 当前生效的 root：'.' 表示工作区根。 */
  active: string;
  /** 已保存的 root 列表，始终包含 active，最多 MAX_WORKSPACE_ROOTS 项。 */
  roots: string[];
}

/** 归一化 root：空白、'./'、反斜杠与重复斜杠统一成 POSIX 相对路径，'.' 表示工作区根。 */
export function normalizeRoot(root: string | null | undefined): string {
  if (root === null || root === undefined) return '.';
  const trimmed = root.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!trimmed) return '.';
  const stripped = trimmed.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!stripped || stripped === '.') return '.';
  return stripped;
}

/** 字符串级越界判断：绝对路径与 '..' 段一律非法（真正的拦截在后端 resolveInside）。 */
/**
 * 工作区信息：绝对路径 + 目录是否存在。
 *
 * 界面上必须能回答「工作区在电脑哪个文件夹」。之前只显示「工作区根」四个字，
 * 用户既不知道 agent 在哪干活，也不知道产物该去哪找。
 */
export interface WorkspaceInfo {
  root: string;
  exists: boolean;
}

export function fetchWorkspaceInfo(): Promise<{ ok: true } & WorkspaceInfo> {
  return getJson<{ ok: true } & WorkspaceInfo>('/api/workspace');
}

export function rootLeaks(root: string | null | undefined): boolean {
  const normalized = normalizeRoot(root);
  if (normalized === '.') return false;
  if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith('/')) return true;
  return normalized.split('/').some((segment) => segment === '..');
}

/**
 * 只用到两个方法的存储壳：这样 api 层不依赖 DOM 类型，
 * 也能在 node 测试环境里被直接 import（localStorage 缺失时退化为仅内存）。
 */
interface RootStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** 浏览器全局的最小结构：localStorage 与事件广播都是可选能力。 */
interface RootGlobals {
  localStorage?: RootStorageLike;
  dispatchEvent?: (event: unknown) => boolean;
  CustomEvent?: new (type: string, init: { detail: unknown }) => unknown;
}

function rootGlobals(): RootGlobals {
  return globalThis as unknown as RootGlobals;
}

function rootStorage(): RootStorageLike | null {
  try {
    const candidate = rootGlobals().localStorage as Partial<RootStorageLike> | null | undefined;
    // 有些运行环境会挂一个空的 localStorage 壳（Node 的实验实现、隐私模式），
    // 只认真正可调用的 getItem/setItem，否则退化为仅内存。
    if (typeof candidate?.getItem !== 'function' || typeof candidate?.setItem !== 'function') return null;
    return candidate as RootStorageLike;
  } catch {
    // 隐私模式或存储被禁用：退化为仅内存，多工作区仍然可用。
    return null;
  }
}

/**
 * 无存储环境（node 测试、隐私模式）的内存态：保证功能可用，只是不跨刷新。
 * 有 localStorage 时一律以存储为准，这样别的标签页改了 root 也能读回最新值。
 */
let memoryRootsState: WorkspaceRootsState = { active: '.', roots: ['.'] };

/** 读 root 注册表；损坏或越界项整体丢弃，至少保留工作区根。 */
export function readWorkspaceRoots(): WorkspaceRootsState {
  const storage = rootStorage();
  if (!storage) return { active: memoryRootsState.active, roots: [...memoryRootsState.roots] };
  const raw = storage.getItem(WORKSPACE_ROOTS_KEY);
  if (!raw) {
    return { active: '.', roots: ['.'] };
  }
  try {
    const parsed = JSON.parse(raw) as { active?: unknown; roots?: unknown };
    const list = Array.isArray(parsed.roots)
      ? parsed.roots
          .filter((item): item is string => typeof item === 'string')
          .map(normalizeRoot)
          .filter((item) => !rootLeaks(item))
      : [];
    const roots = Array.from(new Set(['.', ...list])).slice(0, MAX_WORKSPACE_ROOTS);
    const active = normalizeRoot(typeof parsed.active === 'string' ? parsed.active : '.');
    const safeActive = roots.includes(active) ? active : '.';
    return { active: safeActive, roots: [...roots] };
  } catch {
    return { active: '.', roots: ['.'] };
  }
}

/** 写 root 注册表并广播；返回写入后的状态，写入失败只影响持久化不影响内存。 */
export function writeWorkspaceRoots(state: WorkspaceRootsState): WorkspaceRootsState {
  const roots = Array.from(new Set(state.roots.map(normalizeRoot).filter((item) => !rootLeaks(item))));
  const withRoot = (roots.includes('.') ? roots : ['.', ...roots]).slice(0, MAX_WORKSPACE_ROOTS);
  const active = withRoot.includes(normalizeRoot(state.active)) ? normalizeRoot(state.active) : '.';
  const next: WorkspaceRootsState = { active, roots: withRoot };
  memoryRootsState = next;
  try {
    rootStorage()?.setItem(WORKSPACE_ROOTS_KEY, JSON.stringify(next));
  } catch {
    // 容量超限等写入失败：不阻塞界面，内存态仍然生效。
  }
  notifyRootsChange(next);
  return { active: next.active, roots: [...next.roots] };
}

function notifyRootsChange(state: WorkspaceRootsState): void {
  const globals = rootGlobals();
  if (typeof globals.dispatchEvent !== 'function' || typeof globals.CustomEvent !== 'function') return;
  try {
    globals.dispatchEvent(new globals.CustomEvent(WORKSPACE_ROOT_EVENT, { detail: { ...state } }));
  } catch {
    // 老浏览器没有 CustomEvent：事件只是加速通知，缺失时不影响请求映射。
  }
}

/** 当前生效 root；每次请求都读一次，切换后立即对后续请求生效。 */
export function activeWorkspaceRoot(): string {
  return readWorkspaceRoots().active;
}

/** 切换当前 root：自动并入已保存列表；越界值直接拒绝，抛带 code 的 ApiError。 */
export function setActiveWorkspaceRoot(root: string): WorkspaceRootsState {
  const target = normalizeRoot(root);
  if (rootLeaks(target)) {
    throw new ApiError(0, 'INVALID_ROOT', `root 必须是工作区内的相对目录：${root}`);
  }
  const state = readWorkspaceRoots();
  return writeWorkspaceRoots({ active: target, roots: [...state.roots, target] });
}

/** 新增并切换到某个 root；已存在时只切换，不重复保存。 */
export function addWorkspaceRoot(root: string): WorkspaceRootsState {
  return setActiveWorkspaceRoot(root);
}

/** 从列表移除 root；移除当前项时回到工作区根。 */
export function removeWorkspaceRoot(root: string): WorkspaceRootsState {
  const target = normalizeRoot(root);
  const state = readWorkspaceRoots();
  const roots = state.roots.filter((item) => item !== target);
  const active = state.active === target ? '.' : state.active;
  return writeWorkspaceRoots({ active, roots: roots.length > 0 ? roots : ['.'] });
}

/** 请求边界：把「相对工作区根」的路径换算成「相对当前 root」的路径。 */
export function scopeToRoot(path: string, root: string): string {
  const scoped = normalizeRoot(root);
  const target = normalizeRoot(path);
  if (scoped === '.') return target;
  if (target === scoped) return '.';
  if (target.startsWith(scoped + '/')) {
    const rest = target.slice(scoped.length + 1);
    return rest || '.';
  }
  return target;
}

/** 响应边界：把「相对当前 root」的路径补回「相对工作区根」的写法。 */
export function scopeFromRoot(path: string, root: string): string {
  const scoped = normalizeRoot(root);
  if (scoped === '.') return path;
  if (path === '.' || path === '') return scoped;
  return scoped + '/' + path;
}

/**
 * 请求该用哪个 root：显式传参优先；
 * 未传时只有「已保存的当前 root」与这次路径相容才采用它——
 * 路径本身以该 root 开头（树内展开），或就是根请求 '.'。
 * 其余情况退回工作区根，保证老的 workspaceRoot 用法读到的仍是同一个目录，
 * 不会因为保存过别的 root 而静默读错位置。
 */
export function resolveRequestRoot(path: string | null | undefined, root?: string): string {
  if (root !== undefined && root !== null) return normalizeRoot(root);
  const active = activeWorkspaceRoot();
  if (active === '.') return '.';
  const target = normalizeRoot(path);
  if (target === '.' || target === active || target.startsWith(active + '/')) return active;
  return '.';
}

/**
 * 多工作区：root 是相对工作区的目录（'.' 表示工作区根，缺省则不带参数）。
 * 只拼查询串、不改路径语义，越界由后端 resolveInside 拦成 400 PATH_OUTSIDE_WORKSPACE。
 */
function withRoot(path: string, root?: string): string {
  const trimmed = normalizeRoot(root);
  if (trimmed === '.') return path;
  return path + (path.includes('?') ? '&' : '?') + 'root=' + encodeURIComponent(trimmed);
}

/**
 * 请求超时上限：后端卡住时前端必须报错，而不是永远停在「切换中…」。
 *
 * 故障 ：切换模式后底部一直显示「切换中…」，对话区卡在骨架屏。
 * 根因是这些 fetch 没有超时——后端某个请求不返回，Promise 永不 settle，
 * busy 状态永远为 true（finally 根本没机会执行）。
 * 60 秒足够覆盖模型切换这类需要探活上游的动作，又短到用户不会以为界面死了。
 */
const REQUEST_TIMEOUT_MS = 60_000;

/** 给一次请求套上超时；超时抛 ApiError，与网络错误同一套出口文案。 */
async function fetchWithTimeout(input: string, init: RequestInit, path: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    // abort 与真实网络错误要分开说：前者是「等太久」，后者是「连不上」。
    if (controller.signal.aborted) {
      throw new ApiError(
        0,
        'TIMEOUT',
        `请求 ${path} 超过 ${REQUEST_TIMEOUT_MS / 1000} 秒未响应；后端可能卡住，请检查后重试`,
      );
    }
    throw new ApiError(0, 'NETWORK_ERROR', `请求 ${path} 失败：${messageOf(error)}；检查后端是否仍在运行`);
  } finally {
    clearTimeout(timer);
  }
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetchWithTimeout(path, {}, path);
  return readJson<T>(res);
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetchWithTimeout(
    path,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    path,
  );
  return readJson<T>(res);
}

/** PATCH：对既有资源做局部修改（如重命名），与 POST 的「新建」语义区分。 */
async function patchJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetchWithTimeout(
    path,
    { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    path,
  );
  return readJson<T>(res);
}

async function deleteJson<T>(path: string, label: string): Promise<T> {
  let res: Response;
  try {
    res = await fetchWithTimeout(path, { method: 'DELETE' }, path);
  } catch (error) {
    throw new ApiError(0, 'NETWORK_ERROR', `${label}失败：${messageOf(error)}`);
  }
  return readJson<T>(res);
}

export function fetchHealth(): Promise<HealthResponse> {
  return getJson<HealthResponse>('/api/health');
}

/** 一个 MCP 服务的运行状态（后端 McpServerStatus 的视图）。 */
export interface McpServerStatusView {
  name: string;
  state: 'idle' | 'connected' | 'failed' | 'disabled';
  tools: string[];
  protocolVersion?: string;
  serverInfo?: string;
  error?: string;
}

export interface McpStatusResponse {
  ok: true;
  /**
   * MCP 是否启用。
   *
   * 后端不再在「未启用」时返回 404 —— 界面需要区分「没开」和「开了但连不上」，
   * 404 对前端只是一个错误，没法用来做引导。未启用时 servers/tools 为空数组。
   */
  enabled: boolean;
  servers: McpServerStatusView[];
  /** 已注册的外部工具名（含 mcp__ 前缀）。 */
  tools: string[];
}

export interface McpReloadResponse extends McpStatusResponse {
  /** 是否找到了 .craft/mcp.json。 */
  configFound: boolean;
  /** 配置问题（坏 JSON、缺字段等），空数组表示没问题。 */
  configErrors: string[];
}

/**
 * 读取 MCP 状态。
 *
 * 无论是否启用都返回结果（enabled 表明状态），用于界面上的开关与引导。
 */
export function fetchMcpStatus(): Promise<McpStatusResponse> {
  return getJson<McpStatusResponse>('/api/mcp');
}

/** 重新读取配置并重启全部 MCP 连接。未启用时后端返回 409 MCP_DISABLED。 */
export function reloadMcp(): Promise<McpReloadResponse> {
  return postJson<McpReloadResponse>('/api/mcp/reload', {});
}

/**
 * 开/关 MCP 外部工具。
 *
 * 开启会读 .craft/mcp.json 并真正启动外部服务（可能有耗时），
 * 关闭会断开全部连接。开关状态写进 .craft/settings.json，重启后依然生效。
 */
export function setMcpEnabled(enabled: boolean): Promise<McpStatusResponse> {
  return postJson<McpStatusResponse>('/api/mcp/enable', { enabled });
}

/** 一条待撤销的文件快照（后端 CheckpointRecord 的视图）。 */
export interface CheckpointRecordView {
  id: string;
  seq: number;
  sessionId: string;
  runId: string;
  tool: 'edit' | 'write';
  path: string;
  kind: 'update' | 'create';
  at: string;
  linesBefore: number;
  linesAfter: number;
  undone: boolean;
}

/** 单个文件的回滚明细：恢复前后行数对照。 */
export interface UndoFileView {
  path: string;
  kind: 'update' | 'create';
  restored: boolean;
  linesBefore: number;
  linesAfter: number;
  linesNow: number;
  delta: number;
}

export interface CheckpointListResponse {
  ok: true;
  root: string;
  checkpoints: CheckpointRecordView[];
  pending: number;
}

export interface CheckpointUndoResponse {
  ok: true;
  root: string;
  undone: CheckpointRecordView[];
  files: UndoFileView[];
  remainingBatches: number;
}

/** 列出待撤销快照；后端未启用快照时返回 404 CHECKPOINT_DISABLED。 */
export function listCheckpoints(root?: string): Promise<CheckpointListResponse> {
  return getJson<CheckpointListResponse>(withRoot('/api/checkpoints', root));
}

/** 撤销改动：默认回退最近一批；给 runId 则只回退那一批。 */
export function undoCheckpoints(input: { runId?: string; runs?: number; root?: string } = {}): Promise<CheckpointUndoResponse> {
  const { root, ...rest } = input;
  return postJson<CheckpointUndoResponse>(withRoot('/api/checkpoints/undo', root), rest);
}

/**
 * 成本与用量快照：GET /api/metrics/cost。
 * 只读；未配置单价的模型会出现在 unknown_models 里，金额按 0 计而不是猜。
 */
export function fetchCost(): Promise<CostResponse> {
  return getJson<CostResponse>('/api/metrics/cost');
}

/**
 * Provider 运行时切换：GET 拿当前名字 / 清单 / 实际在用的模型与地址。
 * 后端未启用切换器时返回 404 PROVIDER_SWITCH_DISABLED，由调用方决定怎么提示。
 */
export interface ProviderState {
  provider: string;
  available: string[];
  /** 当前生效的模型名；未覆盖时为 null。 */
  model: string | null;
  /** 当前生效的 OpenAI 兼容地址；未覆盖时为 null（本地 Ollama 会填 127.0.0.1:11434/v1）。 */
  baseUrl: string | null;
}

/** 切换请求：provider 必填；model / baseUrl / apiKey 只对 openai 兼容 Provider 生效。 */
export interface ProviderChoice {
  provider: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export function fetchProvider(): Promise<ProviderState & { ok: true }> {
  return getJson<ProviderState & { ok: true }>('/api/provider');
}

/**
 * 真实切换后端 Provider：成功返回切换后的状态，失败抛带 code 的 ApiError
 * （UNKNOWN_PROVIDER / PROVIDER_UNAVAILABLE / PROVIDER_SWITCH_DISABLED）。
 * 调用方必须把失败如实显示出来，不能只更新本地状态假装成功。
 */
export function switchProvider(choice: ProviderChoice): Promise<ProviderState & { ok: true }> {
  return postJson<ProviderState & { ok: true }>('/api/provider', choice);
}

/**
 * 运行任务：root 与文件/终端端点同义（相对工作区的目录，'.' 表示工作区根）。
 * 不传时由 resolveRequestRoot 取当前保存的 root，保证「侧栏选在 src 里提问」与
 * 「在 src 里打开文件」指向同一个目录，不会出现文件树可见、agent 却找不到的情况。
 */
/**
 * 多轮上下文消息：只允许 user / assistant 两种角色。
 * 工具调用由内核自己维护，前端不注入——否则 tool 消息会和 assistant 的 tool_calls 对不上。
 */
export interface ChatHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export function runTask(
  task: string,
  root?: string,
  history?: ChatHistoryMessage[],
): Promise<{ ok: true; run: WebRunPayload }> {
  const scoped = resolveRequestRoot('.', root);
  return postJson<{ ok: true; run: WebRunPayload }>('/api/run', {
    task,
    ...(scoped === '.' ? {} : { root: scoped }),
    ...(history && history.length > 0 ? { history } : {}),
  });
}

export function listFiles(path: string, root?: string): Promise<ListFilesResponse> {
  // 请求按当前 root 换算（对外路径始终是相对工作区根），响应再补回前缀。
  const scoped = resolveRequestRoot(path, root);
  path = scopeToRoot(path, scoped);
  return getJson<ListFilesResponse>(withRoot(`/api/files?path=${encodeURIComponent(path)}`, scoped)).then(
    (data) => ({
      ...data,
      path: scopeFromRoot(data.path, scoped),
      entries: data.entries.map((entry) => ({ ...entry, path: scopeFromRoot(entry.path, scoped) })),
    }),
  );
}

export function readFile(path: string, root?: string): Promise<ReadFileResponse> {
  const scoped = resolveRequestRoot(path, root);
  path = scopeToRoot(path, scoped);
  return getJson<ReadFileResponse>(withRoot(`/api/files/read?path=${encodeURIComponent(path)}`, scoped)).then(
    (data) => ({ ...data, path: scopeFromRoot(data.path, scoped) }),
  );
}

export function editFile(
  path: string,
  oldContent: string,
  newContent: string,
  root?: string,
): Promise<EditFileResponse> {
  const scoped = resolveRequestRoot(path, root);
  return postJson<EditFileResponse>('/api/files/edit', {
    path: scopeToRoot(path, scoped),
    old_content: oldContent,
    new_content: newContent,
    ...(scoped === '.' ? {} : { root: scoped }),
  }).then((data) => ({ ...data, path: scopeFromRoot(data.path, scoped) }));
}

export function writeFile(path: string, content: string, root?: string): Promise<WriteFileResponse> {
  const scoped = resolveRequestRoot(path, root);
  return postJson<WriteFileResponse>('/api/files/write', {
    path: scopeToRoot(path, scoped),
    content,
    ...(scoped === '.' ? {} : { root: scoped }),
  }).then((data) => ({ ...data, path: scopeFromRoot(data.path, scoped) }));
}

export function runTerminal(
  command: string,
  cwd: string,
  timeoutMs: number,
  root?: string,
): Promise<TerminalResponse> {
  const scoped = resolveRequestRoot(cwd, root);
  return postJson<TerminalResponse>('/api/terminal', {
    command,
    cwd: scopeToRoot(cwd, scoped),
    timeout_ms: timeoutMs,
    ...(scoped === '.' ? {} : { root: scoped }),
  }).then((data) => ({ ...data, cwd: scopeFromRoot(data.cwd, scoped) }));
}

export function listSessions(): Promise<{ ok: true; sessions: SessionSummary[] }> {
  return getJson<{ ok: true; sessions: SessionSummary[] }>('/api/sessions');
}

export function readSession(name: string): Promise<{ ok: true; session: SessionRecordView }> {
  return getJson<{ ok: true; session: SessionRecordView }>(`/api/sessions/${encodeURIComponent(name)}`);
}

export function deleteSession(name: string): Promise<{ ok: true; deleted: string }> {
  return deleteJson<{ ok: true; deleted: string }>(
    `/api/sessions/${encodeURIComponent(name)}`,
    '删除会话',
  );
}

export function listHostSessions(): Promise<{ ok: true; sessions: HostSession[] }> {
  return getJson<{ ok: true; sessions: HostSession[] }>('/api/host/sessions');
}

export function createHostSession(): Promise<{ ok: true; session: HostSession }> {
  return postJson<{ ok: true; session: HostSession }>('/api/host/sessions', {});
}

/**
 * 重命名会话（只改展示名）。
 * 用 PATCH：对既有资源的局部修改，语义与 HTTP 规范一致。
 */
export function renameHostSession(id: string, title: string): Promise<{ ok: true; session: HostSession }> {
  return patchJson<{ ok: true; session: HostSession }>(
    `/api/host/sessions/${encodeURIComponent(id)}`,
    { title },
  );
}

export function closeHostSession(id: string): Promise<{ ok: true; closed: true; id: string }> {
  return deleteJson<{ ok: true; closed: true; id: string }>(
    `/api/host/sessions/${encodeURIComponent(id)}`,
    '关闭会话',
  );
}

/* ------------------------------------------------------------------ *
 * 单步人审（StepApproval 真接线）
 * - GET  /api/approvals      拉待批队列、已决议历史与自动执行开关；
 * - POST /api/approvals/:id  批准 / 拒绝一条待批记录（后端闸门据此放行或拦下工具）；
 * - POST /api/approvals/auto 切换自动执行。
 * 未启用人审时 GET 返回 enabled=false，POST 返回 404 APPROVAL_DISABLED；
 * 前端如实展示，绝不假装成功。
 * ------------------------------------------------------------------ */

/** 决议：只有这两个值，与后端 parseApprovalBody 同源校验。 */
export type ApprovalDecision = 'approve' | 'reject';

/** 审批记录状态；pending 之外都是终态。 */
export type ApprovalStatusView = 'pending' | 'approved' | 'rejected' | 'auto_approved' | 'cancelled';

/** 写盘补丁预览：与后端 WritePreview 同构，卡片里直接交给 DiffPanel 渲染。 */
export interface ApprovalPreviewView {
  tool: 'write' | 'edit';
  kind: 'create' | 'update';
  path: string;
  before: string;
  beforeTruncated: boolean;
  after: string;
  afterTruncated: boolean;
  patch: string;
  patchTruncated: boolean;
  patchLines: number;
  additions: number;
  deletions: number;
  hunks: number;
  linesBefore: number;
  linesAfter: number;
  eol: 'lf' | 'crlf';
  summary: string;
}

/** 一条审批记录：字段与后端 ApprovalRecord 一一对应，前端只读不推导。 */
export interface ApprovalRecordView {
  id: string;
  sessionId: string;
  turn: number;
  tool: string;
  kind: 'edit' | 'write' | 'bash';
  title: string;
  target?: string;
  impact?: string;
  args: Record<string, unknown>;
  preview?: ApprovalPreviewView;
  status: ApprovalStatusView;
  createdAt: string;
  resolvedAt?: string;
  note?: string;
}

/** GET /api/approvals 的响应：未启用人审时 enabled=false 且两个数组为空。 */
export interface ApprovalListResponse {
  ok: true;
  enabled: boolean;
  autoRun: boolean;
  pending: ApprovalRecordView[];
  history: ApprovalRecordView[];
}

/** 拉当前审批队列：真源是后端闸门，界面轮询这里而不是本地演示数据。 */
export function listApprovals(): Promise<ApprovalListResponse> {
  return getJson<ApprovalListResponse>('/api/approvals');
}

/** 批准 / 拒绝一条待批记录；记录不存在或已决议时抛 ApiError(404 APPROVAL_NOT_FOUND)。 */
export function resolveApproval(
  id: string,
  decision: ApprovalDecision,
  note?: string,
): Promise<{ ok: true; record: ApprovalRecordView }> {
  return postJson<{ ok: true; record: ApprovalRecordView }>(
    '/api/approvals/' + encodeURIComponent(id),
    note === undefined ? { decision } : { decision, note },
  );
}

/** 开 / 关自动执行；未启用人审时抛 ApiError(404 APPROVAL_DISABLED)。 */
export function setApprovalAutoRun(autoRun: boolean): Promise<{ ok: true; autoRun: boolean }> {
  return postJson<{ ok: true; autoRun: boolean }>('/api/approvals/auto', { autoRun });
}

