import { PlanError, applyPlanConfirmed, assertPlan, buildPlan, planToTaskText } from '../agent/plan';
import type { AgentPlan, ExecutablePlan } from '../agent/plan';
import { assertTrace } from '../agent/trace';
import type { AgentTrace } from '../agent/trace';
import type { ApprovalDecision, ApprovalGate, ApprovalRecord } from '../agent/approval';
import { providerBuildHint, type ProviderSwitcher } from '../llm/registry';

/**
 * 后端工作流端点：Plan 确认后执行、单步人审、Provider 运行时切换。
 *
 * 边界：
 * - 全部复用内核既有能力（buildPlan / applyPlanConfirmed / planToTaskText / 审批闸门 / Provider 注册表），
 *   本层只做请求体校验与错误码映射，不另立第二套规则；
 * - 不新增工具：计划里的工具名仍由 assertPlan 限定在七工具内；
 * - 不落盘、不读环境变量、不回显绝对路径。
 */

/** 工作流端点错误：携带 HTTP 状态与稳定错误码。 */
export class WorkflowRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkflowRequestError';
  }
}

function invalidJson(detail: string): WorkflowRequestError {
  return new WorkflowRequestError(400, 'INVALID_JSON', '请求体不是合法 JSON：' + detail);
}

/** 请求体 → JSON 对象；空体、非法 JSON、非对象一律 400。 */
function parseObjectBody(raw: string): Record<string, unknown> {
  const text = raw.trim();
  if (!text) {
    throw new WorkflowRequestError(400, 'INVALID_JSON', '请求体为空，需要 JSON 对象');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw invalidJson(error instanceof Error ? error.message : String(error));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WorkflowRequestError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', key + ' 必须是字符串');
  }
  return value;
}

function optionalPositiveInt(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', key + ' 必须是正整数');
  }
  return value;
}

export interface PlanRequestBody {
  task?: string;
  trace?: AgentTrace;
  maxSteps?: number;
  path?: string;
  keyword?: string;
  verifyCommand?: string;
}

/**
 * 解析 POST /api/plan 请求体。
 * task 与 trace 至少给一个；trace 结构不合法直接 400 PLAN_INVALID，不静默降级。
 */
export function parsePlanBody(raw: string): PlanRequestBody {
  const body = parseObjectBody(raw);
  const task = optionalString(body, 'task');
  const path = optionalString(body, 'path');
  const keyword = optionalString(body, 'keyword');
  const verifyCommand = optionalString(body, 'verifyCommand');
  const maxSteps = optionalPositiveInt(body, 'maxSteps');
  let trace: AgentTrace | undefined;
  if (body.trace !== undefined && body.trace !== null) {
    try {
      trace = assertTrace(body.trace);
    } catch (error) {
      throw new WorkflowRequestError(
        400,
        'PLAN_INVALID',
        'trace 结构不合法：' + (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  if (!task && !trace) {
    throw new WorkflowRequestError(400, 'PLAN_EMPTY', 'task 与 trace 至少要给一个：没有任务就无法生成计划');
  }
  return {
    ...(task === undefined ? {} : { task }),
    ...(trace === undefined ? {} : { trace }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(path === undefined ? {} : { path }),
    ...(keyword === undefined ? {} : { keyword }),
    ...(verifyCommand === undefined ? {} : { verifyCommand }),
  };
}

export interface PlanPayload {
  plan: AgentPlan;
  /** 确认后可 dispatch 的序列；服务端在生成计划时就把它算出来，前端不用再算一遍。 */
  executable: ExecutablePlan;
}

/** 生成计划并附上可执行序列。PlanError 统一映射成 400，code 原样透出。 */
export function buildPlanPayload(input: PlanRequestBody): PlanPayload {
  try {
    const plan = buildPlan(
      input.trace ?? (input.task as string),
      {
        ...(input.task === undefined ? {} : { task: input.task }),
        ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
        ...(input.path === undefined ? {} : { path: input.path }),
        ...(input.keyword === undefined ? {} : { keyword: input.keyword }),
        ...(input.verifyCommand === undefined ? {} : { verifyCommand: input.verifyCommand }),
      },
    );
    return { plan, executable: applyPlanConfirmed(plan) };
  } catch (error) {
    if (error instanceof PlanError) {
      throw new WorkflowRequestError(400, error.code, error.message);
    }
    throw error;
  }
}

export interface PlanRunBody {
  plan: AgentPlan;
  /** 必须严格等于 true：缺省或 false 一律拒绝，这是「先确认再执行」的服务端闸门。 */
  confirmed: true;
}

/** 解析 POST /api/plan/run：plan 必填且结构合法，confirmed 必须严格为 true。 */
export function parsePlanRunBody(raw: string): PlanRunBody {
  const body = parseObjectBody(raw);
  if (body.plan === undefined || body.plan === null) {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', 'plan 必填：先用 POST /api/plan 生成计划');
  }
  if (body.confirmed !== true) {
    throw new WorkflowRequestError(
      400,
      'PLAN_NOT_CONFIRMED',
      '计划未经用户确认：confirmed 必须显式传 true，服务端不会自动执行计划',
    );
  }
  try {
    return { plan: assertPlan(body.plan), confirmed: true };
  } catch (error) {
    if (error instanceof PlanError) {
      throw new WorkflowRequestError(400, error.code, error.message);
    }
    throw error;
  }
}

/** 确认后的计划 → 任务文本：执行仍走同一个 runAgent，不新增运行链路。 */
export function planToRunTask(body: PlanRunBody): string {
  try {
    const executable = applyPlanConfirmed(body.plan);
    return planToTaskText(executable);
  } catch (error) {
    if (error instanceof PlanError) {
      throw new WorkflowRequestError(400, error.code, error.message);
    }
    throw error;
  }
}

/** 人审端点错误码：未启用、找不到、已决议。 */
export class ApprovalRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalRequestError';
  }
}

export interface ApprovalListPayload {
  enabled: boolean;
  autoRun: boolean;
  pending: ApprovalRecord[];
  history: ApprovalRecord[];
}

/** GET /api/approvals：未启用人审时返回 enabled=false，不抛错（前端据此隐藏队列）。 */
export function approvalListPayload(gate: ApprovalGate | undefined): ApprovalListPayload {
  if (!gate) return { enabled: false, autoRun: false, pending: [], history: [] };
  return {
    enabled: true,
    autoRun: gate.autoRun,
    pending: gate.listPending(),
    history: gate.listHistory(),
  };
}

export interface ApprovalResolveBody {
  decision: ApprovalDecision;
  note?: string;
}

/** 解析 POST /api/approvals/:id：decision 只接受 approve / reject。 */
export function parseApprovalBody(raw: string): ApprovalResolveBody {
  const body = parseObjectBody(raw);
  const decision = body.decision;
  if (decision !== 'approve' && decision !== 'reject') {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', 'decision 只能是 approve 或 reject');
  }
  const note = optionalString(body, 'note');
  return { decision, ...(note === undefined ? {} : { note }) };
}

/** 解析 POST /api/approvals/auto：autoRun 必须是布尔值。 */
export function parseAutoRunBody(raw: string): { autoRun: boolean } {
  const body = parseObjectBody(raw);
  if (typeof body.autoRun !== 'boolean') {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', 'autoRun 必须是布尔值');
  }
  return { autoRun: body.autoRun };
}

/** 批准 / 拒绝一条待批记录；未启用 404 APPROVAL_DISABLED，找不到 404 APPROVAL_NOT_FOUND。 */
export function resolveApprovalPayload(
  gate: ApprovalGate | undefined,
  id: string,
  body: ApprovalResolveBody,
): ApprovalRecord {
  if (!gate) {
    throw new ApprovalRequestError(404, 'APPROVAL_DISABLED', '当前服务未启用单步人审：启动时需显式开启');
  }
  const record = gate.resolve(id, body.decision, body.note);
  if (!record) {
    throw new ApprovalRequestError(404, 'APPROVAL_NOT_FOUND', '审批记录不存在或已决议：' + id);
  }
  return record;
}

/** 开 / 关自动执行；未启用 404 APPROVAL_DISABLED。 */
export function setAutoRunPayload(gate: ApprovalGate | undefined, autoRun: boolean): { autoRun: boolean } {
  if (!gate) {
    throw new ApprovalRequestError(404, 'APPROVAL_DISABLED', '当前服务未启用单步人审：启动时需显式开启');
  }
  gate.setAutoRun(autoRun);
  return { autoRun: gate.autoRun };
}

/** GET /api/provider 的载荷：当前名字 + 已注册清单 + 实际在用的模型与地址（不含任何密钥）。 */
export interface ProviderViewPayload {
  provider: string;
  available: string[];
  /** 当前生效的模型名；未覆盖时为 null（由 Provider 自己按环境变量决定）。 */
  model: string | null;
  /** 当前生效的 OpenAI 兼容地址；未覆盖时为 null。 */
  baseUrl: string | null;
}

export function providerPayload(switcher: ProviderSwitcher): ProviderViewPayload {
  const config = switcher.currentConfig();
  return {
    provider: switcher.current(),
    available: switcher.available(),
    model: config.model,
    baseUrl: config.baseUrl,
  };
}

/** POST /api/provider 的请求体：provider 必填，连接参数可选（本地 Ollama 用得上）。 */
export interface ProviderBody {
  provider: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

/** OpenAI 兼容地址只接受 http(s)，避免把 file:// 之类塞进请求；空串表示清除覆盖。 */
function assertBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', 'baseUrl 不是合法 URL：' + trimmed);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', 'baseUrl 只支持 http / https：' + trimmed);
  }
  return trimmed;
}

/** 解析 POST /api/provider：provider 必须是非空字符串；model / baseUrl / apiKey 可选。 */
export function parseProviderBody(raw: string): ProviderBody {
  const body = parseObjectBody(raw);
  const provider = body.provider;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new WorkflowRequestError(400, 'INVALID_ARGS', 'provider 必须是非空字符串');
  }
  const parsed: ProviderBody = { provider: provider.trim() };
  if (body.model !== undefined) {
    if (typeof body.model !== 'string') {
      throw new WorkflowRequestError(400, 'INVALID_ARGS', 'model 必须是字符串');
    }
    parsed.model = body.model.trim();
  }
  if (body.baseUrl !== undefined) {
    if (typeof body.baseUrl !== 'string') {
      throw new WorkflowRequestError(400, 'INVALID_ARGS', 'baseUrl 必须是字符串');
    }
    parsed.baseUrl = assertBaseUrl(body.baseUrl);
  }
  if (body.apiKey !== undefined) {
    if (typeof body.apiKey !== 'string') {
      throw new WorkflowRequestError(400, 'INVALID_ARGS', 'apiKey 必须是字符串');
    }
    parsed.apiKey = body.apiKey.trim();
  }
  return parsed;
}

/**
 * 切换 Provider：未知名字 400 UNKNOWN_PROVIDER，构建失败 400 PROVIDER_UNAVAILABLE。
 * 传字符串时只换名字（既有行为）；传对象时连 model / baseUrl / apiKey 一起换——
 * 本地 Ollama 这类 OpenAI 兼容服务靠它接入，切换失败时后端保持原配置不变。
 */
export function switchProviderPayload(
  switcher: ProviderSwitcher,
  body: string | ProviderBody,
): ProviderViewPayload {
  const available = switcher.available();
  const patch: ProviderBody = typeof body === 'string' ? { provider: body } : body;
  const provider = patch.provider;
  if (!available.includes(provider)) {
    throw new WorkflowRequestError(
      400,
      'UNKNOWN_PROVIDER',
      '未知 Provider：' + provider + '（可用：' + available.join(', ') + '）',
    );
  }
  try {
    if (typeof body === 'string') {
      switcher.switchTo(provider);
    } else {
      switcher.configure({
        provider,
        ...(patch.model === undefined ? {} : { model: patch.model }),
        ...(patch.baseUrl === undefined ? {} : { baseUrl: patch.baseUrl }),
        ...(patch.apiKey === undefined ? {} : { apiKey: patch.apiKey }),
      });
    }
  } catch (error) {
    // t15：错误文案带「下一步怎么办」的可操作提示（保留原始技术错误在末尾），
    // 用户看到的是『设 OPENAI_API_KEY 或选本地 Ollama』而不是裸的『需要 apiKey』。
    throw new WorkflowRequestError(
      400,
      'PROVIDER_UNAVAILABLE',
      'Provider 构建失败，已保持原选择：' + providerBuildHint(provider, error),
    );
  }
  const config = switcher.currentConfig();
  return {
    provider: switcher.current(),
    available,
    model: config.model,
    baseUrl: config.baseUrl,
  };
}
