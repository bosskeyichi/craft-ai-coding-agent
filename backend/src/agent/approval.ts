import type { ToolDefinition, ToolContext, WriteGate, WritePreview } from '../tools/types';
import { fail } from '../tools/types';
import { buildModifyPreview } from '../tools/preview';

/**
 * 单步审批（human-in-the-loop）：把「agent 要动文件或跑命令」变成一次显式的人审。
 *
 * 边界（与内核其余部分解耦）：
 * - 纯逻辑 + 进程内队列：不读盘、不联网、不注册工具、不读环境变量；
 * - 七工具名字与集合完全不变：审批只是包在 write / edit / bash 执行前的闸门，
 *   被拒绝时返回稳定错误码 APPROVAL_REJECTED，模型据此继续决策；
 * - 只读工具（list_dir / glob / grep / read）不经过审批，避免把浏览也变成人审噪音；
 * - 自动执行开关可随时收回；打开时把已挂起的条目一并放行，避免会话被卡住；
 * - write / edit 的审批记录里带统一 diff 预览（before/after/patch），
 *   批准之后工具内部还会重新算一次补丁并核对，落盘内容永远等于看到的那份。
 */

/** 需要人审的工具：只有会改变工作区或执行命令的三类。 */
export const APPROVAL_REQUIRED_TOOLS: readonly string[] = ['write', 'edit', 'bash'];

export type ApprovalKind = 'edit' | 'write' | 'bash';

export type ApprovalDecision = 'approve' | 'reject';

/** pending 之外的状态都是终态；auto_approved 表示当时自动执行已开启。 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'auto_approved' | 'cancelled';

/** 一条审批记录的对外形状：字段与前端 StepApproval 的 PendingApproval 同构。 */
export interface ApprovalRecord {
  id: string;
  sessionId: string;
  /** 产生这条请求的轮次（宿主会话内递增）。 */
  turn: number;
  tool: string;
  kind: ApprovalKind;
  /** 一句话说明要做什么，动词开头。 */
  title: string;
  /** 目标文件或命令原文。 */
  target?: string;
  /** 影响范围提示。 */
  impact?: string;
  /** 触发审批的工具参数（原样保留，便于宿主展示与审计）。 */
  args: Record<string, unknown>;
  /**
   * write / edit 的落盘预览：变更前/后全文摘要与统一 diff 补丁。
   * bash 没有补丁；预览失败（参数不合法、文件不匹配）时也不会挂起审批，因此这里缺省即可。
   */
  preview?: WritePreview;
  status: ApprovalStatus;
  createdAt: string;
  resolvedAt?: string;
  /** 决议备注；拒绝时作为失败原因回给模型。 */
  note?: string;
}

export interface ApprovalRequestInput {
  sessionId: string;
  turn: number;
  tool: string;
  args: Record<string, unknown>;
  /** write / edit 的落盘预览；有它时审批卡直接展示补丁。 */
  preview?: WritePreview;
}

export interface ApprovalGateOptions {
  /** 初始是否自动执行，默认 false。 */
  autoRun?: boolean;
  /** 注入时钟，便于测试 createdAt / resolvedAt。 */
  now?: () => number;
}

/** 状态变化监听器：pending 与每次决议各触发一次。 */
export type ApprovalListener = (record: ApprovalRecord) => void;

export interface ApprovalGate {
  /** 当前是否自动执行。 */
  readonly autoRun: boolean;
  /** 切换自动执行；打开时把已挂起的条目一并放行（auto_approved）。 */
  setAutoRun(next: boolean): void;
  /** 该工具是否需要人审（只读工具返回 false）。 */
  requires(tool: string): boolean;
  /** 挂起一条审批并等待结果；自动执行时立即返回 auto_approved。 */
  request(input: ApprovalRequestInput): Promise<ApprovalRecord>;
  /** 批准或拒绝；未知 ID 或非 pending 返回 undefined。 */
  resolve(id: string, decision: ApprovalDecision, note?: string): ApprovalRecord | undefined;
  /** 取消全部 pending（取消任务 / 关闭会话时用），返回被取消的条数。 */
  cancelAll(reason?: string): number;
  listPending(): ApprovalRecord[];
  /** 已决议的历史，按决议顺序。 */
  listHistory(): ApprovalRecord[];
  subscribe(listener: ApprovalListener): () => void;
}

function kindOf(tool: string): ApprovalKind | undefined {
  if (tool === 'write' || tool === 'edit' || tool === 'bash') return tool;
  return undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** 人话标题：动词开头，带目标；缺参数时说明缺什么，不留空白。 */
function describe(
  tool: string,
  args: Record<string, unknown>,
  preview?: WritePreview,
): { title: string; target?: string; impact?: string } {
  if (tool === 'bash') {
    const command = asText(args.command);
    return {
      title: command ? '执行命令' : '执行命令（缺 command 参数）',
      ...(command === undefined ? {} : { target: command }),
      impact: '在工作区根目录执行，退出码决定验证是否通过',
    };
  }
  const path = asText(args.path);
  if (tool === 'write') {
    const body = typeof args.content === 'string' ? args.content : '';
    return {
      title: path ? '新建 ' + path : '新建文件（缺 path 参数）',
      ...(path === undefined ? {} : { target: path }),
      impact: preview ? preview.summary : body === '' ? '内容为空' : '写入 ' + String(body.length) + ' 个字符',
    };
  }
  const oldText = typeof args.old_content === 'string' ? args.old_content : '';
  const newText = typeof args.new_content === 'string' ? args.new_content : '';
  return {
    title: path ? '修改 ' + path : '修改文件（缺 path 参数）',
    ...(path === undefined ? {} : { target: path }),
    impact: preview
      ? preview.summary
      : '替换 ' + String(oldText.length) + ' 字符为 ' + String(newText.length) + ' 字符',
  };
}

/**
 * 创建审批闸门。队列只在本进程内有效：进程重启即清空，不落盘。
 * 每条请求返回一个 Promise，由 resolve / setAutoRun / cancelAll 之一结算，绝不悬挂。
 */
export function createApprovalGate(options: ApprovalGateOptions = {}): ApprovalGate {
  const now = options.now ?? Date.now;
  const records: ApprovalRecord[] = [];
  const waiters = new Map<string, (record: ApprovalRecord) => void>();
  const listeners = new Set<ApprovalListener>();
  let autoRun = options.autoRun === true;
  let seq = 0;

  const notify = (record: ApprovalRecord): void => {
    for (const listener of [...listeners]) {
      try {
        listener(record);
      } catch {
        // 监听器是观察者：单个抛错不得影响审批流程。
      }
    }
  };

  const settle = (record: ApprovalRecord, status: ApprovalStatus, note?: string): ApprovalRecord => {
    record.status = status;
    record.resolvedAt = new Date(now()).toISOString();
    if (note !== undefined) record.note = note;
    const waiter = waiters.get(record.id);
    if (waiter) {
      waiters.delete(record.id);
      waiter(record);
    }
    notify(record);
    return record;
  };

  return {
    get autoRun() {
      return autoRun;
    },

    setAutoRun(next) {
      autoRun = next === true;
      if (!autoRun) return;
      // 打开自动执行时，已挂起的请求立即放行，否则会话会停在等审批上。
      for (const record of records) {
        if (record.status !== 'pending') continue;
        settle(record, 'auto_approved', '自动执行已开启');
      }
    },

    requires(tool) {
      return APPROVAL_REQUIRED_TOOLS.includes(tool);
    },

    request(input) {
      const kind = kindOf(input.tool);
      if (!kind) {
        // 只读工具不该走审批；真被调用到就立即放行，绝不因为配置错误卡住循环。
        return Promise.resolve({
          id: 'approval-skip',
          sessionId: input.sessionId,
          turn: input.turn,
          tool: input.tool,
          kind: 'edit',
          title: '无需审批',
          args: { ...input.args },
          status: 'auto_approved',
          createdAt: new Date(now()).toISOString(),
          resolvedAt: new Date(now()).toISOString(),
          note: '该工具不需要人审',
        });
      }

      seq += 1;
      const described = describe(input.tool, input.args, input.preview);
      const record: ApprovalRecord = {
        id: 'approval-' + String(seq),
        sessionId: input.sessionId,
        turn: input.turn,
        tool: input.tool,
        kind,
        title: described.title,
        ...(described.target === undefined ? {} : { target: described.target }),
        ...(described.impact === undefined ? {} : { impact: described.impact }),
        args: { ...input.args },
        ...(input.preview === undefined ? {} : { preview: input.preview }),
        status: 'pending',
        createdAt: new Date(now()).toISOString(),
      };
      records.push(record);

      if (autoRun) {
        return Promise.resolve(settle(record, 'auto_approved', '自动执行已开启'));
      }

      notify(record);
      return new Promise<ApprovalRecord>((resolve) => {
        waiters.set(record.id, resolve);
      });
    },

    resolve(id, decision, note) {
      const record = records.find((item) => item.id === id);
      if (!record || record.status !== 'pending') return undefined;
      return settle(record, decision === 'approve' ? 'approved' : 'rejected', note);
    },

    cancelAll(reason) {
      let cancelled = 0;
      for (const record of records) {
        if (record.status !== 'pending') continue;
        settle(record, 'cancelled', reason ?? '任务已取消');
        cancelled += 1;
      }
      return cancelled;
    },

    listPending() {
      return records.filter((record) => record.status === 'pending').map((record) => ({ ...record }));
    },

    listHistory() {
      return records
        .filter((record) => record.status !== 'pending')
        .map((record) => ({ ...record }));
    },

    subscribe(listener) {
      listeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },
  };
}

/** 审批闸门需要的宿主上下文：会话 ID 与当前轮次（运行期读取，不在建会话时固化）。 */
export interface ApprovalToolContext {
  sessionId: string;
  turn: () => number;
}

/**
 * 把工具包装成「先审批再执行」：名字、阶段、描述、参数 schema 全部不变，
 * 只有 write / edit / bash 的 run 前面多一道闸门。只读工具原样返回，不做无谓包装。
 *
 * write / edit 的闸门在三处与「静默写盘」对齐：
 * ① 审批前先算出统一 diff 预览，记录里带 before/after/patch，前端直接展示补丁；
 * ② 预览本身失败（参数不合法、old_content 未命中、文件已存在）就不挂审批——
 *    这种情况根本不会写盘，直接让工具返回同一错误码，不制造噪音人审；
 * ③ 批准后再把同一个决议作为 writeGate 交给工具，工具侧仍然要过 writeGate 才落盘，
 *    结构上不存在「绕过闸门直接写」的代码路径。
 */
export function wrapToolWithApproval(
  tool: ToolDefinition<any>,
  gate: ApprovalGate,
  context: ApprovalToolContext,
): ToolDefinition<any> {
  if (!gate.requires(tool.name)) return tool;
  return {
    name: tool.name,
    stage: tool.stage,
    description: tool.description,
    parameters: tool.parameters,
    async run(args: Record<string, unknown>, ctx) {
      const modify = tool.name === 'write' || tool.name === 'edit';
      let preview: WritePreview | undefined;
      if (modify) {
        const outcome = await buildModifyPreview(ctx.root, tool.name as 'write' | 'edit', args);
        if (!outcome.ok) {
          // 预览都成立不了：不写盘、不挂审批，让工具自己返回同一错误码（行为与改造前一致）。
          return tool.run(args, ctx);
        }
        preview = outcome.preview;
      }

      const record = await gate.request({
        sessionId: context.sessionId,
        turn: context.turn(),
        tool: tool.name,
        args,
        ...(preview === undefined ? {} : { preview }),
      });
      if (record.status === 'rejected' || record.status === 'cancelled') {
        const reason = record.note ?? '用户未批准这一步';
        return fail(tool.stage, tool.name, {
          code: 'APPROVAL_REJECTED',
          message: '人审未通过：' + reason,
          hint: '需要执行时重新发起并等待批准，或在会话里开启自动执行',
        });
      }
      if (!modify) return tool.run(args, ctx);

      // 决议已拿到：把它作为 writeGate 交给工具，工具侧再核对一次补丁后才 atomic-write。
      const gated: ToolContext = {
        root: ctx.root,
        writeGate: {
          confirm: () => Promise.resolve({ approved: true }),
        },
      };
      return tool.run(args, gated);
    },
  };
}
