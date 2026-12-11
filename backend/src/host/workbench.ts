import {
  HOST_SESSION_ID_PATTERN,
  HostApiError,
  closeSession,
  createAgentSession,
  listSessions,
  renameSession,
} from './api';
import type { CreateAgentSessionOptions, HostSessionInfo } from './api';
import type { ApprovalGate } from '../agent/approval';

/**
 * 多会话工作台（B4）：把宿主 API 的内存会话整理成 Web 可调用的三个动作。
 *
 * 边界：
 * - 会话状态只由 4.1 的进程内会话表持有，这里不另立会话模型、不落盘、不注册工具；
 * - 关闭走 closeSession（取消并退订），不删除 .sessions/ 下的磁盘会话文件；
 * - 对外的会话视图不含 root，响应里不会出现绝对路径。
 */

/** 对外会话视图：字段与 HostSessionInfo 同构，但去掉 root。 */
export interface WorkbenchSessionView {
  id: string;
  /** 用户可改的显示名；未设置时不存在（界面退回显示 id）。 */
  title?: string;
  /** 已开始的轮次（含进行中）。 */
  turns: number;
  running: boolean;
  toolNames: string[];
  createdAt: string;
  /** 会话累积的历史条数；关闭压缩时恒为 0。 */
  historyMessages: number;
  /** 待审批条数；未开启人审时恒为 0。 */
  approvals: number;
}

/** 新建会话所需的依赖：与 /api/run 共用同一套 Provider 工厂与七工具。 */
export interface WorkbenchCreateDeps {
  root: string;
  createProvider: CreateAgentSessionOptions['createProvider'];
  tools?: CreateAgentSessionOptions['tools'];
  /** 会话默认步数上限；不传由宿主 API 取 20。 */
  maxSteps?: number;
  /** 单步人审闸门；传了则该会话的 write / edit / bash 执行前要等审批。 */
  approval?: ApprovalGate;
  /**
   * 会话持久化目录（绝对路径）。传了就持久化多轮对话（进程重启后历史仍在），
   * 不传保持纯内存，与改造前一致。
   */
  persistDir?: string;
}

/** 新建会话的请求体（都可省略）。 */
export interface WorkbenchCreateInput {
  id?: string;
  maxSteps?: number;
}

/** 关闭结果：closed 恒为 true（不存在走 404）。 */
export interface WorkbenchCloseResult {
  closed: true;
  id: string;
}

/** 工作台端点错误：携带 HTTP 状态与稳定错误码，文案不回显绝对路径。 */
export class WorkbenchRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkbenchRequestError';
  }
}

/** HostSessionInfo → 对外视图：唯一差别是丢掉 root。 */
export function toWorkbenchView(info: HostSessionInfo): WorkbenchSessionView {
  return {
    id: info.id,
    // 白名单式转换：新增字段必须在这里显式透传，否则会被静默丢掉。
    ...(info.title === undefined ? {} : { title: info.title }),
    turns: info.turns,
    running: info.running,
    toolNames: [...info.toolNames],
    createdAt: info.createdAt,
    historyMessages: info.historyMessages,
    approvals: info.approvals,
  };
}

/** 列出当前进程内打开的全部宿主会话，按创建顺序。 */
/**
 * 打开中的会话视图；root 给了就只列该工作区的。
 * 工作区即作用域：换文件夹就换一套对话，不把别处的会话混进来。
 */
export function listWorkbenchSessions(root?: string): WorkbenchSessionView[] {
  return listSessions(root).map(toWorkbenchView);
}

/** 校验会话 ID；规则复用宿主 API 的 HOST_SESSION_ID_PATTERN，不复制第二套。 */
export function assertWorkbenchSessionId(id: unknown): string {
  const value = typeof id === 'string' ? id.trim() : '';
  if (!value || !HOST_SESSION_ID_PATTERN.test(value)) {
    throw new WorkbenchRequestError(
      400,
      'INVALID_SESSION_ID',
      '会话 ID 只能包含字母、数字、点、下划线与连字符，且必须以字母或数字开头',
    );
  }
  return value;
}

/**
 * 解析 POST /api/host/sessions 的请求体：空体等价于 {}（全部用默认值）。
 * 非法 JSON / 非对象 400 INVALID_JSON；字段类型不符 400 INVALID_ARGS。
 */
export function parseCreateSessionBody(raw: string): WorkbenchCreateInput {
  const text = raw.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkbenchRequestError(400, 'INVALID_JSON', '请求体不是合法 JSON：' + detail);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WorkbenchRequestError(400, 'INVALID_JSON', '请求体必须是 JSON 对象（可省略字段）');
  }
  const body = parsed as Record<string, unknown>;
  if (body.id !== undefined && typeof body.id !== 'string') {
    throw new WorkbenchRequestError(400, 'INVALID_ARGS', 'id 必须是字符串（省略则由宿主分配）');
  }
  if (body.maxSteps !== undefined) {
    const value = body.maxSteps;
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw new WorkbenchRequestError(400, 'INVALID_ARGS', 'maxSteps 必须是正整数');
    }
  }
  return {
    ...(typeof body.id === 'string' ? { id: body.id.trim() } : {}),
    ...(typeof body.maxSteps === 'number' ? { maxSteps: body.maxSteps } : {}),
  };
}

/** HostApiError → 工作台错误：只映射本模块会遇到的几个码。 */
export function toWorkbenchError(error: unknown): WorkbenchRequestError {
  if (error instanceof WorkbenchRequestError) return error;
  if (error instanceof HostApiError) {
    if (error.code === 'INVALID_SESSION_ID') return new WorkbenchRequestError(400, error.code, error.message);
    if (error.code === 'DUPLICATE_SESSION_ID') return new WorkbenchRequestError(409, error.code, error.message);
    if (error.code === 'INVALID_OPTIONS') return new WorkbenchRequestError(400, error.code, error.message);
    /*
     * 会话不存在必须是 404，不能落到 500。
     * 真实缺陷：重命名/关闭一个已关闭的会话时返回 500 HOST_SESSION_ERROR，
     * 调用方（前端）无法区分「服务器炸了」和「这个会话本来就没有」，
     * 提示语也会误导用户。资源不存在属于客户端可纠正的错误，语义上是 404。
     */
    if (error.code === 'SESSION_NOT_FOUND') return new WorkbenchRequestError(404, error.code, error.message);
    return new WorkbenchRequestError(500, 'HOST_SESSION_ERROR', error.message);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new WorkbenchRequestError(500, 'HOST_SESSION_ERROR', message);
}

/**
 * 新建宿主会话并返回对外视图。
 * Provider 由调用方注入，因此新建会话与 /api/run 跑的是同一套 Provider 与工具。
 */
export function createWorkbenchSession(deps: WorkbenchCreateDeps, input: WorkbenchCreateInput = {}): WorkbenchSessionView {
  const id = input.id === undefined ? undefined : assertWorkbenchSessionId(input.id);
  let sessionId: string;
  try {
    sessionId = createAgentSession({
      root: deps.root,
      createProvider: deps.createProvider,
      ...(deps.tools === undefined ? {} : { tools: deps.tools }),
      ...(input.maxSteps === undefined ? (deps.maxSteps === undefined ? {} : { maxSteps: deps.maxSteps }) : { maxSteps: input.maxSteps }),
      ...(id === undefined ? {} : { id }),
      ...(deps.approval === undefined ? {} : { approval: deps.approval }),
      ...(deps.persistDir === undefined ? {} : { persistDir: deps.persistDir }),
    });
  } catch (error) {
    throw toWorkbenchError(error);
  }
  const info = listSessions().find((item) => item.id === sessionId);
  // createAgentSession 刚写入会话表，这里必然能查到；查不到说明宿主状态被并发关闭。
  if (!info) {
    throw new WorkbenchRequestError(500, 'HOST_SESSION_ERROR', '会话创建后立即消失：请检查是否有并发关闭');
  }
  return toWorkbenchView(info);
}

/** 重命名会话：只改展示名，返回更新后的视图。 */
export function renameWorkbenchSession(id: unknown, title: unknown): WorkbenchSessionView {
  const sessionId = assertWorkbenchSessionId(id);
  try {
    return toWorkbenchView(renameSession(sessionId, title));
  } catch (error) {
    throw toWorkbenchError(error);
  }
}

/** 关闭会话：不存在返回 404 SESSION_NOT_FOUND，非法 ID 400。 */
export function closeWorkbenchSession(id: unknown): WorkbenchCloseResult {
  const sessionId = assertWorkbenchSessionId(id);
  let closed: boolean;
  try {
    closed = closeSession(sessionId, true);
  } catch (error) {
    throw toWorkbenchError(error);
  }
  if (!closed) {
    throw new WorkbenchRequestError(404, 'SESSION_NOT_FOUND', '会话不存在或已关闭：' + sessionId);
  }
  return { closed: true, id: sessionId };
}
