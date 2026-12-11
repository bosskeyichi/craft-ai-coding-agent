/**
 * 五阶段工具循环的统一类型契约。
 * 关键设计：工具结果同时提供 data（机器消费）与 text（LLM 可读），
 * 让「上一步的输出」能精确成为「下一步的输入」。
 */

export type Stage = 'survey' | 'locate' | 'understand' | 'modify' | 'verify';

export const STAGE_LABELS: Record<Stage, string> = {
  survey: '浏览',
  locate: '定位',
  understand: '理解',
  modify: '修改',
  verify: '验证',
};

/**
 * 写盘前预览：edit / write 在真正落盘之前产出的补丁摘要。
 * 它是「先出补丁、再预览、确认后才落盘」里可被机器消费与界面展示的那一份证据。
 */
export interface WritePreview {
  /** 产生预览的工具名。 */
  tool: 'write' | 'edit';
  /** create = 新建文件（旧侧为空）；update = 修改已有文件。 */
  kind: 'create' | 'update';
  /** 工作区相对路径（POSIX 风格）。 */
  path: string;
  /** 变更前全文（超长截断，见 beforeTruncated）。 */
  before: string;
  beforeTruncated: boolean;
  /** 变更后全文（超长截断，见 afterTruncated）。 */
  after: string;
  afterTruncated: boolean;
  /** 统一 diff 文本（--- / +++ / @@ hunk），可直接在界面按行着色。 */
  patch: string;
  patchTruncated: boolean;
  /** patch 行数（含文件头与 hunk 头）。 */
  patchLines: number;
  additions: number;
  deletions: number;
  hunks: number;
  linesBefore: number;
  linesAfter: number;
  eol: 'lf' | 'crlf';
  /** 一句话摘要，供审批卡标题使用。 */
  summary: string;
}

/** 落盘闸门的决议：只有 approved 为 true 才允许写盘。 */
export interface WriteGateDecision {
  approved: boolean;
  /** 拒绝原因，会原样回给模型。 */
  note?: string;
}

/**
 * 落盘闸门：edit / write 在 apply 之前把预览交给人确认，被拒绝时返回稳定错误码。
 * 不传（ToolContext 里没有 writeGate）时行为与改造前一致：仍然产出预览，但不拦截落盘。
 */
export interface WriteGate {
  confirm(input: {
    tool: 'write' | 'edit';
    preview: WritePreview;
    args: Record<string, unknown>;
    root: string;
  }): Promise<WriteGateDecision>;
}

/**
 * 落盘前快照口：edit / write 在 atomic-write 之前把「改动前原文」交给它，
 * 供后续撤销回滚。与 WriteGate 一样是可选依赖：不传时行为与改造前逐字一致。
 */
export interface CheckpointCapture {
  tool: 'edit' | 'write';
  /** 工作区相对 POSIX 路径。 */
  path: string;
  /** 改动前原文；新建文件为空串。 */
  before: string;
  /** 改动后全文，仅用于统计行数变化。 */
  after: string;
  kind: 'update' | 'create';
}

export interface CheckpointRecorder {
  capture(input: CheckpointCapture & { sessionId: string; runId: string }): Promise<unknown>;
}

export interface ToolContext {
  /** 工作区根目录，所有路径必须限制在其内。 */
  root: string;
  /** 可选落盘闸门：提供时 edit / write 必须先拿到批准才会写盘。 */
  writeGate?: WriteGate;
  /** 可选快照口：提供时 edit / write 落盘前先存一份改动前原文（供撤销回滚）。 */
  checkpoints?: CheckpointRecorder;
  /** 快照归属的会话与运行；缺省记为 'default'（调用方未接事件日志时的安全兜底）。 */
  sessionId?: string;
  runId?: string;
}

export interface ToolErrorPayload {
  code: string;
  message: string;
  hint?: string;
}

export interface ToolSuccess<T = unknown> {
  ok: true;
  stage: Stage;
  tool: string;
  data: T;
  text: string;
}

export interface ToolFailure {
  ok: false;
  stage: Stage;
  tool: string;
  error: ToolErrorPayload;
  text: string;
}

export type ToolResult<T = unknown> = ToolSuccess<T> | ToolFailure;

export interface ToolParameterSpec {
  type: string;
  description: string;
  default?: unknown;
  enum?: string[];
}

export interface ToolParameterSchema {
  type: 'object';
  properties: Record<string, ToolParameterSpec>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition<A = Record<string, unknown>> {
  name: string;
  stage: Stage;
  description: string;
  parameters: ToolParameterSchema;
  run(args: A, ctx: ToolContext): Promise<ToolResult>;
}

/** 暴露给 LLM 的工具说明书（与执行解耦）。 */
export interface ToolSpec {
  name: string;
  stage: Stage;
  description: string;
  parameters: ToolParameterSchema;
}

export function succeed<T>(stage: Stage, tool: string, data: T, text: string): ToolSuccess<T> {
  return { ok: true, stage, tool, data, text };
}

export function fail(stage: Stage, tool: string, error: ToolErrorPayload): ToolFailure {
  const hint = error.hint ? `\n提示：${error.hint}` : '';
  return {
    ok: false,
    stage,
    tool,
    error,
    text: `[${tool}] 失败(${error.code})：${error.message}${hint}`,
  };
}

export function toToolSpec(tool: ToolDefinition<any>): ToolSpec {
  return {
    name: tool.name,
    stage: tool.stage,
    description: tool.description,
    parameters: tool.parameters,
  };
}
