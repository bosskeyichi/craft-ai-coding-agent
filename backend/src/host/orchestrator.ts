import { closeSession, createAgentSession, runTask } from './api';
import type { HostTaskResult } from './api';
import type { LLMProvider } from '../llm/provider';
import type { ToolDefinition } from '../tools/types';
import { defaultTools } from '../tools/registry';

/**
 * 进程内多 agent / SOLO 编排。
 *
 * 边界（P0，与产品设计「非目标」一致）：
 * - 只做进程内：复用宿主 API 的会话表（createAgentSession / runTask / closeSession），
 *   不做跨进程或分布式协作、不做任务队列、不落盘；
 * - 不新增工具：每个子 agent 用的都是同一套七工具（默认 defaultTools）；
 * - 不另立 Provider 契约：子 agent 的每一轮仍走 createProvider() 新建实例；
 * - 失败隔离：单个子任务失败只影响它自己，其余子任务照常执行并汇总。
 */

/** 子 agent 的角色：solo 是单 agent 端到端，其余是 Multi Agents 的分工。 */
export const ORCHESTRATION_ROLES = ['solo', 'planner', 'implementer', 'reviewer'] as const;
export type OrchestrationRole = (typeof ORCHESTRATION_ROLES)[number];

/** 角色说明：直接给 UI 展示，不在前端另写一份文案。 */
export const ROLE_LABELS: Record<OrchestrationRole, string> = {
  solo: 'SOLO',
  planner: '规划',
  implementer: '实现',
  reviewer: '复核',
};

export type OrchestrationMode = 'serial' | 'parallel';

export interface OrchestrationRequest {
  /** 总任务：拆解与汇总都以它为准。 */
  task: string;
  /** 参与的子 agent 角色，至少一个；默认 ['solo']。 */
  roles?: readonly string[];
  /** 并行或串行推进，默认串行（串行更适合有前后依赖的实现任务）。 */
  mode?: OrchestrationMode;
  /** 每个子 agent 的步数上限，缺省由宿主 API 取 20。 */
  maxSteps?: number;
}

export interface OrchestrationStep {
  /** 0 起，与 plan.steps 下标一致。 */
  index: number;
  role: OrchestrationRole;
  /** agent 名字：主 agent 用主任务名，子 agent 用「主任务/角色」。 */
  agent: string;
  /** 交给该子 agent 的子任务描述（含总任务上下文）。 */
  task: string;
  /** 一句话说明这个子 agent 负责什么。 */
  goal: string;
}

export interface OrchestrationPlan {
  task: string;
  mode: OrchestrationMode;
  roles: OrchestrationRole[];
  steps: OrchestrationStep[];
  /** 角色序列，等价于 steps.map(step => step.role)。 */
  sequence: OrchestrationRole[];
}

export type OrchestrationAgentStatus = 'completed' | 'max_steps' | 'limit_reached' | 'cancelled' | 'error';

export interface OrchestrationAgentResult {
  agent: string;
  role: OrchestrationRole;
  status: OrchestrationAgentStatus;
  turns: number;
  /** 已完成的工具步数（只回计数，不回全量步骤，避免编排结果过大）。 */
  steps: number;
  toolNames: string[];
  finalMessage?: string;
  /** 仅 status='error' 时存在。 */
  error?: { code: string; message: string };
}

export type OrchestrationStatus = 'completed' | 'partial' | 'failed';

export interface OrchestrationResult {
  task: string;
  mode: OrchestrationMode;
  /** completed：全部子 agent 收工；partial：有成功有失败；failed：全部失败。 */
  status: OrchestrationStatus;
  agents: OrchestrationAgentResult[];
  /** 汇总说明：逐个子 agent 一行，便于宿主直接展示。 */
  summary: string[];
}

export class OrchestrationError extends Error {
  constructor(
    readonly code: 'INVALID_TASK' | 'INVALID_ROLE' | 'INVALID_MODE' | 'EMPTY_ROLES',
    message: string,
  ) {
    super(message);
    this.name = 'OrchestrationError';
  }
}

const ROLE_GOALS: Record<OrchestrationRole, string> = {
  solo: '端到端推进整件事：浏览、定位、理解、修改、验证一次做完',
  planner: '先给出可执行的步骤与影响面，不改文件',
  implementer: '按总任务完成代码改动并用 bash 验证',
  reviewer: '复核改动是否满足任务、验证是否通过，指出问题',
};

/** 角色子任务：总任务 + 角色职责 + 明确边界，避免子 agent 越界做别人的事。 */
function subtaskFor(task: string, role: OrchestrationRole): string {
  return [
    '总任务：' + task,
    '',
    '你的角色：' + ROLE_LABELS[role] + '（' + role + '）',
    '职责：' + ROLE_GOALS[role],
    '',
    '要求：按五阶段（浏览 → 定位 → 理解 → 修改 → 验证）推进；只使用七工具；',
    '不要越界做其它角色的工作，完成后用一句话说明结论与验证 exit code。',
  ].join('\n');
}

/** 校验并归一化角色列表：去重、保序、拒绝未知角色。 */
function normalizeRoles(roles: readonly string[] | undefined): OrchestrationRole[] {
  const raw = roles === undefined ? ['solo'] : [...roles];
  if (raw.length === 0) {
    throw new OrchestrationError('EMPTY_ROLES', 'roles 至少需要一个角色（默认 solo）');
  }
  const result: OrchestrationRole[] = [];
  for (const item of raw) {
    if (!(ORCHESTRATION_ROLES as readonly string[]).includes(item)) {
      throw new OrchestrationError(
        'INVALID_ROLE',
        '未知角色：' + JSON.stringify(item) + '（可用：' + ORCHESTRATION_ROLES.join(', ') + '）',
      );
    }
    if (!result.includes(item as OrchestrationRole)) result.push(item as OrchestrationRole);
  }
  return result;
}

/**
 * 把总任务拆成编排计划：纯函数，不建会话、不发请求。
 * 单角色（尤其 solo）时计划只有一步，执行结果等价于一次 runTask。
 */
export function planOrchestration(request: OrchestrationRequest): OrchestrationPlan {
  if (!request || typeof request !== 'object') {
    throw new OrchestrationError('INVALID_TASK', 'planOrchestration 需要 request 对象');
  }
  const task = typeof request.task === 'string' ? request.task.trim() : '';
  if (!task) {
    throw new OrchestrationError('INVALID_TASK', 'task 必须是非空字符串');
  }
  const mode = request.mode ?? 'serial';
  if (mode !== 'serial' && mode !== 'parallel') {
    throw new OrchestrationError('INVALID_MODE', 'mode 只能是 serial 或 parallel');
  }
  const roles = normalizeRoles(request.roles);
  const steps: OrchestrationStep[] = roles.map((role, index) => ({
    index,
    role,
    agent: roles.length === 1 ? 'agent-1' : 'agent-' + String(index + 1),
    task: subtaskFor(task, role),
    goal: ROLE_GOALS[role],
  }));
  return { task, mode, roles, steps, sequence: roles };
}

export interface OrchestrationDeps {
  root: string;
  /** 每轮新建 Provider；子 agent 与 /api/run 用同一个工厂。 */
  createProvider: () => LLMProvider;
  /** 工具集合，默认 defaultTools（七工具）。 */
  tools?: ToolDefinition<any>[];
  /** 每个子 agent 的步数上限。 */
  maxSteps?: number;
}

/** 把一个子 agent 的宿主结果折成编排视图：只保留计数与结论。 */
function toAgentResult(step: OrchestrationStep, result: HostTaskResult, toolNames: string[]): OrchestrationAgentResult {
  return {
    agent: step.agent,
    role: step.role,
    status: result.status,
    turns: 1,
    steps: result.steps.length,
    toolNames: [...toolNames],
    ...(result.finalMessage === undefined ? {} : { finalMessage: result.finalMessage }),
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

/** 单个子 agent：建会话 → 跑一轮 → 关会话。任何异常都收敛成 error 结果，不向上抛。 */
async function runAgentStep(
  deps: OrchestrationDeps,
  step: OrchestrationStep,
  tools: ToolDefinition<any>[],
): Promise<OrchestrationAgentResult> {
  const toolNames = tools.map((tool) => tool.name);
  let sessionId: string | undefined;
  try {
    sessionId = createAgentSession({
      root: deps.root,
      createProvider: deps.createProvider,
      tools,
      ...(deps.maxSteps === undefined ? {} : { maxSteps: deps.maxSteps }),
    });
    const result = await runTask(sessionId, step.task);
    return toAgentResult(step, result, toolNames);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      agent: step.agent,
      role: step.role,
      status: 'error',
      turns: 1,
      steps: 0,
      toolNames,
      error: { code: 'AGENT_FAILED', message },
    };
  } finally {
    if (sessionId !== undefined) closeSession(sessionId);
  }
}

/** 汇总：逐个子 agent 一行，带状态、步数与结论；失败写明原因。 */
function summarize(agents: OrchestrationAgentResult[]): string[] {
  return agents.map((agent) => {
    const head = agent.agent + '（' + ROLE_LABELS[agent.role] + '）→ ' + agent.status + '，' + String(agent.steps) + ' 步';
    if (agent.error) return head + '：' + agent.error.code + ' ' + agent.error.message;
    return agent.finalMessage ? head + '：' + agent.finalMessage : head;
  });
}

/** 按成功比例判定总体状态：全成功 completed，全失败 failed，其余 partial。 */
function overallStatus(agents: OrchestrationAgentResult[]): OrchestrationStatus {
  if (agents.length === 0) return 'failed';
  const ok = agents.filter((agent) => agent.status === 'completed').length;
  if (ok === agents.length) return 'completed';
  if (ok === 0) return 'failed';
  return 'partial';
}

/**
 * 执行编排计划：每个子任务一个独立宿主会话，串行或并行推进，跑完即关。
 * 子任务之间不共享会话与历史；失败子任务不阻断其它子任务。
 */
export async function runOrchestration(
  deps: OrchestrationDeps,
  plan: OrchestrationPlan,
): Promise<OrchestrationResult> {
  if (!deps || typeof deps !== 'object' || typeof deps.createProvider !== 'function') {
    throw new OrchestrationError('INVALID_TASK', 'runOrchestration 需要 deps.createProvider');
  }
  const tools = deps.tools ?? defaultTools;

  const agents =
    plan.mode === 'parallel'
      ? await Promise.all(plan.steps.map((step) => runAgentStep(deps, step, tools)))
      : await plan.steps.reduce<Promise<OrchestrationAgentResult[]>>(async (acc, step) => {
          const done = await acc;
          done.push(await runAgentStep(deps, step, tools));
          return done;
        }, Promise.resolve([]));

  return {
    task: plan.task,
    mode: plan.mode,
    status: overallStatus(agents),
    agents,
    summary: summarize(agents),
  };
}

/** 一步到位：拆解 + 执行。给宿主一个入口，不用先 plan 再 run。 */
export async function orchestrate(
  deps: OrchestrationDeps,
  request: OrchestrationRequest,
): Promise<OrchestrationResult> {
  return runOrchestration(deps, planOrchestration(request));
}
