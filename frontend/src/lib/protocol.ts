import type { AgentTrace, TraceStep } from './trace';

/**
 * 后端协议类型：与 src/web 的响应形状一一对应，且不依赖 DOM。
 * 抽到 lib/ 是为了让根仓 tests/frontend.test.ts 能在 node 环境直接类型检查与断言。
 */

/** /api/health 的运行计数：只读，进程内累加，重启清零（见技术方案 6.5）。 */
export interface HealthRunCounters {
  total: number;
  completed: number;
  max_steps: number;
  failed: number;
  running: number;
}

export interface HealthResponse {
  ok: true;
  version: number;
  tools: string[];
  /** 服务实例启动至今的毫秒数。 */
  uptime_ms: number;
  runs: HealthRunCounters;
}

/** 一次成本计算的分解：与 backend/src/agent/pricing.ts 的 CostBreakdown 同源。 */
export interface CostBreakdown {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  input_cost_usd: number;
  output_cost_usd: number;
  total_cost_usd: number;
  /** true = 该模型配了单价；false = 未配置，金额按 0 计、不可当作真实花费。 */
  priced: boolean;
  /** true = 用量来自内核估算（Provider 未上报 usage）。 */
  estimated: boolean;
  unknown_models: string[];
}

export interface ModelCostRow extends CostBreakdown {
  provider: string;
  model: string;
  requests: number;
}

export interface SessionCostRow extends CostBreakdown {
  sessionId: string;
  requests: number;
}

/** /api/metrics/cost 的 cost 载荷（与 backend/src/web/metrics.ts 的 CostSnapshot 同源）。 */
export interface CostSnapshot {
  currency: 'USD';
  unit: 'usd_per_million_tokens';
  total: CostBreakdown;
  by_model: ModelCostRow[];
  by_session: SessionCostRow[];
  unknown_models: string[];
  estimated_tokens: { input: number; output: number };
  measured_tokens: { input: number; output: number };
}

/** 价目表条目：每百万 token 的美元单价。 */
export interface PricingEntry {
  provider: string;
  model: string;
  input_per_million_usd: number;
  output_per_million_usd: number;
  cached_input_per_million_usd?: number;
  source?: string;
}

export interface CostResponse {
  ok: true;
  cost: CostSnapshot;
  pricing: PricingEntry[];
}

export interface WebVerification {
  command: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
}

export interface WebRunPayload {
  status: string;
  finalMessage?: string;
  trace: AgentTrace;
  verification?: WebVerification;
}

export interface SseStart {
  type: 'start';
  task: string;
  maxSteps: number;
  tools: string[];
}
export interface SseText {
  type: 'text';
  delta: string;
}
export interface SseToolCall {
  type: 'tool_call';
  call: { id: string; name: string; arguments: Record<string, unknown> };
}
export interface SseStep {
  type: 'step';
  step: TraceStep;
}
export interface SseDone {
  type: 'done';
  run: WebRunPayload;
}
export interface SseError {
  type: 'error';
  message: string;
}

export type SsePayload = SseStart | SseText | SseToolCall | SseStep | SseDone | SseError;

export interface WorkspaceEntry {
  path: string;
  name: string;
  type: 'file' | 'dir';
  size?: number;
}

export interface ListFilesResponse {
  ok: true;
  path: string;
  entries: WorkspaceEntry[];
  files: number;
  dirs: number;
  skipped: number;
}

export interface ReadFileResponse {
  ok: true;
  path: string;
  total_lines: number;
  start_line: number;
  end_line: number;
  content: string;
  numbered: string;
  truncated: boolean;
}

export interface EditFileResponse {
  ok: true;
  path: string;
  replacements: number;
  eol: 'lf' | 'crlf';
  lines_before: number;
  lines_after: number;
}

export interface WriteFileResponse {
  ok: true;
  path: string;
  lines: number;
  bytes: number;
}

export interface TerminalResponse {
  ok: true;
  command: string;
  cwd: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  timed_out: boolean;
}

export interface SessionSummary {
  name: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  lastTask?: string;
  lastStatus?: string;
  error?: string;
}

export interface SessionTurn {
  index: number;
  task: string;
  status: string;
  steps: number;
  message: string;
  finishedAt: string;
}

export interface SessionRecordView {
  version: number;
  createdAt: string;
  updatedAt: string;
  turns: SessionTurn[];
}

export interface HostSession {
  id: string;
  /** 用户可改的显示名；未设置时不存在（界面退回显示 id）。 */
  title?: string;
  turns: number;
  running: boolean;
  toolNames: string[];
  createdAt: string;
  historyMessages: number;
}
