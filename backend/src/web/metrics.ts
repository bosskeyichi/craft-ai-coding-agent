/**
 * Web 层结构化指标（OpenTelemetry 数据模型兼容，纯进程内、零运行时依赖）。
 *
 * 设计边界（与 docs/技术方案.md 6.7 一致）：
 * - 只读观察：指标只增不改业务状态，不影响 run.status / steps / trace / verification；
 * - 不引入 opentelemetry-* 依赖、不联网、不落盘：导出形状对齐 OTLP 的
 *   resource / counter / histogram / gauge 概念，可被本地采集器直接消费；
 * - 不改内核契约：内核只通过 RunMetricsSink 回调上报，七工具与 SSE 帧不变；
 * - 基数受限：每个指标的属性组合数有上限，超出归入 __overflow__，避免内存无界增长。
 */

import type { LlmRequestMetric, RunMetricsSink, ToolRunMetric } from '../agent/metrics-sink';
import {
  computeCost,
  createPricingTable,
  mergeCost,
  type CostBreakdown,
  type PricingTable,
} from '../agent/pricing';
import type { RunOutcome } from './observability';

/** 指标单位：与 OTLP 的 unit 字段同义。 */
export type MetricUnit = 'ms' | '1' | 'token' | 'request' | 'usd';

/** 一条计数器样本：name + attributes 唯一。 */
export interface CounterSample {
  name: string;
  unit: MetricUnit;
  description: string;
  attributes: Record<string, string | number | boolean>;
  value: number;
}

/**
 * 一条直方图样本：count / sum / min / max + 累计桶计数（le 为右闭区间上界）。
 * 与 OTLP 一致：不输出 +Inf 桶，超出最后一个上界的观测由 count 表达。
 */
export interface HistogramSample {
  name: string;
  unit: MetricUnit;
  description: string;
  attributes: Record<string, string | number | boolean>;
  count: number;
  sum: number;
  min: number;
  max: number;
  buckets: { le: number; count: number }[];
}

/** 一条仪表样本：瞬时值（缓存命中率、在跑数量等）。 */
export interface GaugeSample {
  name: string;
  unit: MetricUnit;
  description: string;
  attributes: Record<string, string | number | boolean>;
  value: number;
}

/** 按模型分解的一行成本。 */
export interface ModelCostRow extends CostBreakdown {
  provider: string;
  model: string;
  /** 该模型被调用次数。 */
  requests: number;
}

/** 按会话分解的一行成本。 */
export interface SessionCostRow extends CostBreakdown {
  sessionId: string;
  requests: number;
}

/**
 * 成本与用量快照：金额单位美元，token 单位个。
 *
 * 语义约定（不伪造数据）：
 * - priced=false 表示至少有一个模型没配单价，此时 total_cost_usd 只是「已定价部分」的金额；
 * - estimated=true 表示至少一部分用量来自内核估算，金额只是量级参考，不是账单。
 */
export interface CostSnapshot {
  currency: 'USD';
  /** 计价口径：单价为「每百万 token 的美元」。 */
  unit: 'usd_per_million_tokens';
  total: CostBreakdown;
  by_model: ModelCostRow[];
  by_session: SessionCostRow[];
  /** 未配置单价、成本按 0 计的模型标识（provider/model）。 */
  unknown_models: string[];
  /** 累计用量里估算部分的 token 数，便于界面区分「真实用量」与「估算用量」。 */
  estimated_tokens: { input: number; output: number };
  /** 真实用量（Provider 上报）的 token 数。 */
  measured_tokens: { input: number; output: number };
}

/** 一次快照：形状对齐 OTLP 的 ResourceMetrics + ScopeMetrics。 */
export interface MetricsSnapshot {
  resource: {
    'service.name': string;
    'service.version': string;
    'telemetry.sdk.name': string;
    'telemetry.sdk.language': string;
  };
  scope: { name: string; version: string };
  /** 采集时刻（ISO 8601）与进程内服务实例已运行毫秒数。 */
  generated_at: string;
  uptime_ms: number;
  counters: CounterSample[];
  histograms: HistogramSample[];
  gauges: GaugeSample[];
  /** 成本与用量：按模型、按会话分解；未配置单价如实标 unknown。 */
  cost: CostSnapshot;
}

export interface MetricsRegistryOptions {
  /** 注入时钟（默认 Date.now），便于测试 uptime 与 generated_at。 */
  now?: () => number;
  /** resource['service.name']，默认 coding-agent-web。 */
  serviceName?: string;
  /** resource['service.version']，默认 0.1.0。 */
  serviceVersion?: string;
  /** 每个指标允许的属性组合上限，默认 128；超出归入 __overflow__。 */
  maxSeriesPerMetric?: number;
  /**
   * 单价表：默认 DEFAULT_PRICING_ENTRIES（只含公开可核对价目）。
   * 传自定义表即可覆盖；未配置的模型成本标 unknown，不猜价。
   */
  pricing?: PricingTable;
  /** 成本分解的属性组合上限（模型数 / 会话数），默认 128；超出归入 __overflow__。 */
  maxCostSeries?: number;
}

export interface MetricsRegistry extends RunMetricsSink {
  /** 内核上报 LLM 决策指标；注册表始终实现它（RunMetricsSink 里是可选方法）。 */
  onLlmRequest(metric: LlmRequestMetric): void;
  /** 内核上报工具执行指标；注册表始终实现它。 */
  onToolRun(metric: ToolRunMetric): void;
  /** 运行结局计数（completed / max_steps / failed）。 */
  recordRun(outcome: RunOutcome | 'failed'): void;
  /** 只读快照：每次返回新对象，调用方改不动内部状态。 */
  snapshot(): MetricsSnapshot;
  /** 只读成本快照（snapshot().cost 的等价入口，便于单独取用）。 */
  costSnapshot(): CostSnapshot;
  /** 当前价目表（只读用途，例如导出配置或界面展示）。 */
  readonly pricing: PricingTable;
}

/** 默认直方图桶（毫秒）：覆盖本机工具与模型调用的常见量级。 */
export const DURATION_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

const METRIC_LLM_REQUESTS = 'coding_agent.llm.requests';
const METRIC_LLM_TOKENS = 'coding_agent.llm.tokens';
const METRIC_LLM_DURATION = 'coding_agent.llm.duration';
const METRIC_LLM_RETRIES = 'coding_agent.llm.retries';
const METRIC_TOOL_CALLS = 'coding_agent.tool.calls';
const METRIC_TOOL_DURATION = 'coding_agent.tool.duration';
const METRIC_RUNS = 'coding_agent.runs';
const GAUGE_CACHE_HIT_RATIO = 'coding_agent.llm.cache_hit_ratio';
const GAUGE_RUNNING = 'coding_agent.runs.running';

type Attrs = Record<string, string | number | boolean>;

/** 属性键：按 key 排序拼接，保证同一组合只有一条序列。 */
function attrKey(attributes: Attrs): string {
  return Object.keys(attributes)
    .sort()
    .map((key) => `${key}=${String(attributes[key])}`)
    .join(',');
}

/** 有界序列容器：同一 name 下最多 maxSeries 条属性组合。 */
class SeriesStore<T> {
  private readonly rows = new Map<string, { attributes: Attrs; value: T }>();

  constructor(private readonly maxSeries: number) {}

  get(attributes: Attrs): { attributes: Attrs; value: T } {
    const key = attrKey(attributes);
    const existing = this.rows.get(key);
    if (existing) return existing;
    if (this.rows.size >= this.maxSeries) {
      const overflowKey = attrKey({ __overflow__: 'true' });
      const overflow = this.rows.get(overflowKey);
      if (overflow) return overflow;
      const created = { attributes: { __overflow__: 'true' }, value: this.create() };
      this.rows.set(overflowKey, created);
      return created;
    }
    const created = { attributes, value: this.create() };
    this.rows.set(key, created);
    return created;
  }

  entries(): { attributes: Attrs; value: T }[] {
    return [...this.rows.values()];
  }

  protected create(): T {
    throw new Error('SeriesStore.create 必须由子类实现');
  }
}

class CounterStore extends SeriesStore<number> {
  protected create(): number {
    return 0;
  }
  add(attributes: Attrs, delta: number): void {
    this.get(attributes).value += delta;
  }
}

interface HistogramValue {
  count: number;
  sum: number;
  min: number;
  max: number;
  counts: number[];
}

class HistogramStore extends SeriesStore<HistogramValue> {
  constructor(
    maxSeries: number,
    private readonly bounds: number[],
  ) {
    super(maxSeries);
  }
  protected create(): HistogramValue {
    return { count: 0, sum: 0, min: Number.POSITIVE_INFINITY, max: 0, counts: this.bounds.map(() => 0) };
  }
  observe(attributes: Attrs, value: number): void {
    const row = this.get(attributes).value;
    const v = Number.isFinite(value) ? Math.max(0, value) : 0;
    row.count += 1;
    row.sum += v;
    row.min = Math.min(row.min, v);
    row.max = Math.max(row.max, v);
    for (let i = 0; i < this.bounds.length; i += 1) {
      if (v <= this.bounds[i]) {
        row.counts[i] += 1;
        break;
      }
    }
  }
}

class GaugeStore extends SeriesStore<number> {
  protected create(): number {
    return 0;
  }
  set(attributes: Attrs, value: number): void {
    this.get(attributes).value = Number.isFinite(value) ? value : 0;
  }
}

/**
 * 创建指标注册表：每个 Web 服务实例一份，测试之间互不串味。
 * 内核通过 onLlmRequest / onToolRun 上报，Web 层通过 recordRun 上报结局。
 */
export function createMetricsRegistry(options: MetricsRegistryOptions = {}): MetricsRegistry {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const maxSeries = Math.max(1, options.maxSeriesPerMetric ?? 128);

  const llmRequests = new CounterStore(maxSeries);
  const llmTokens = new CounterStore(maxSeries);
  const llmDuration = new HistogramStore(maxSeries, DURATION_BUCKETS_MS);
  const llmRetries = new CounterStore(maxSeries);
  const toolCalls = new CounterStore(maxSeries);
  const toolDuration = new HistogramStore(maxSeries, DURATION_BUCKETS_MS);
  const runs = new CounterStore(maxSeries);
  const cacheGauge = new GaugeStore(maxSeries);
  const runningGauge = new GaugeStore(8);

  /** 缓存命中统计：按 Provider 分别累计 prompt 与 cached token，命中率由快照时现算。 */
  const promptTokensByProvider = new Map<string, number>();
  const cachedTokensByProvider = new Map<string, number>();
  let settledRuns = 0;
  let startedRuns = 0;

  // 成本聚合：按 (provider, model) 与 sessionId 分别累加，快照时按价目表折算金额。
  const pricing = options.pricing ?? createPricingTable();
  const maxCostSeries = Math.max(1, options.maxCostSeries ?? 128);
  interface UsageBucket {
    provider: string;
    model: string;
    input: number;
    output: number;
    cached: number;
    estimatedInput: number;
    estimatedOutput: number;
    measuredInput: number;
    measuredOutput: number;
    requests: number;
  }
  const modelUsage = new Map<string, UsageBucket>();
  const sessionUsage = new Map<string, UsageBucket>();

  const bucketOf = (
    map: Map<string, UsageBucket>,
    key: string,
    seed: Pick<UsageBucket, 'provider' | 'model'>,
  ): UsageBucket => {
    const existing = map.get(key);
    if (existing) return existing;
    if (map.size >= maxCostSeries) {
      const overflow = map.get('__overflow__');
      if (overflow) return overflow;
      const created: UsageBucket = {
        provider: '__overflow__',
        model: '__overflow__',
        input: 0,
        output: 0,
        cached: 0,
        estimatedInput: 0,
        estimatedOutput: 0,
        measuredInput: 0,
        measuredOutput: 0,
        requests: 0,
      };
      map.set('__overflow__', created);
      return created;
    }
    const created: UsageBucket = {
      provider: seed.provider,
      model: seed.model,
      input: 0,
      output: 0,
      cached: 0,
      estimatedInput: 0,
      estimatedOutput: 0,
      measuredInput: 0,
      measuredOutput: 0,
      requests: 0,
    };
    map.set(key, created);
    return created;
  };

  const toBuckets = (value: HistogramValue): { le: number; count: number }[] => {
    const out: { le: number; count: number }[] = [];
    let cumulative = 0;
    for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
      cumulative += value.counts[i];
      out.push({ le: DURATION_BUCKETS_MS[i], count: cumulative });
    }
    return out;
  };

  /** 把一个用量桶折算成成本行。 */
  const toCostRow = (bucket: UsageBucket): CostBreakdown =>
    computeCost({
      provider: bucket.provider,
      model: bucket.model,
      input_tokens: bucket.input,
      output_tokens: bucket.output,
      cached_input_tokens: bucket.cached,
      // 一个桶里可能既有估算也有真实用量：只要含估算就整体标 estimated，避免把估算当账单。
      estimated: bucket.estimatedInput > 0 || bucket.estimatedOutput > 0,
      table: pricing,
    });

  const costSnapshot = (): CostSnapshot => {
    const modelRows: ModelCostRow[] = [...modelUsage.values()].map((bucket) => ({
      ...toCostRow(bucket),
      provider: bucket.provider,
      model: bucket.model,
      requests: bucket.requests,
    }));
    modelRows.sort((a, b) => b.total_cost_usd - a.total_cost_usd || a.model.localeCompare(b.model));

    const sessionRows: SessionCostRow[] = [...sessionUsage.entries()].map(([sessionId, bucket]) => ({
      ...toCostRow(bucket),
      sessionId,
      requests: bucket.requests,
    }));
    sessionRows.sort((a, b) => b.total_cost_usd - a.total_cost_usd || a.sessionId.localeCompare(b.sessionId));

    const total = mergeCost(modelRows.map((row) => row));
    const estimatedTokens = { input: 0, output: 0 };
    const measuredTokens = { input: 0, output: 0 };
    for (const bucket of modelUsage.values()) {
      estimatedTokens.input += bucket.estimatedInput;
      estimatedTokens.output += bucket.estimatedOutput;
      measuredTokens.input += bucket.measuredInput;
      measuredTokens.output += bucket.measuredOutput;
    }
    return {
      currency: 'USD',
      unit: 'usd_per_million_tokens',
      total,
      by_model: modelRows,
      by_session: sessionRows,
      unknown_models: total.unknown_models,
      estimated_tokens: estimatedTokens,
      measured_tokens: measuredTokens,
    };
  };

  return {
    pricing,
    costSnapshot,
    onLlmRequest(metric: LlmRequestMetric) {
      const provider = metric.provider;
      llmRequests.add({ provider, status: 'ok' }, 1);
      llmDuration.observe({ provider }, metric.durationMs);
      if (metric.retried) llmRetries.add({ provider }, 1);

      const usage = metric.usage;
      const estimated = usage.estimated === true ? 'true' : 'false';
      if (usage.prompt_tokens > 0) llmTokens.add({ provider, type: 'prompt', estimated }, usage.prompt_tokens);
      if (usage.completion_tokens > 0) {
        llmTokens.add({ provider, type: 'completion', estimated }, usage.completion_tokens);
      }
      if (usage.total_tokens > 0) llmTokens.add({ provider, type: 'total', estimated }, usage.total_tokens);

      const promptTokens = (promptTokensByProvider.get(provider) ?? 0) + usage.prompt_tokens;
      const cachedTokens = (cachedTokensByProvider.get(provider) ?? 0) + (usage.cached_prompt_tokens ?? 0);
      promptTokensByProvider.set(provider, promptTokens);
      cachedTokensByProvider.set(provider, cachedTokens);
      cacheGauge.set(
        { provider },
        promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(6)) : 0,
      );

      // 成本用量：按模型与按会话各记一份；估算与真实用量分开累加，界面才能如实标注。
      const model = metric.model ?? 'unknown';
      const sessionId = metric.sessionId ?? 'unknown';
      const isEstimated = usage.estimated === true;
      const addUsage = (bucket: UsageBucket): void => {
        bucket.input += usage.prompt_tokens;
        bucket.output += usage.completion_tokens;
        bucket.cached += usage.cached_prompt_tokens ?? 0;
        bucket.requests += 1;
        if (isEstimated) {
          bucket.estimatedInput += usage.prompt_tokens;
          bucket.estimatedOutput += usage.completion_tokens;
        } else {
          bucket.measuredInput += usage.prompt_tokens;
          bucket.measuredOutput += usage.completion_tokens;
        }
      };
      addUsage(bucketOf(modelUsage, `${provider}\u0000${model}`, { provider, model }));
      addUsage(bucketOf(sessionUsage, sessionId, { provider, model }));
    },

    onToolRun(metric: ToolRunMetric) {
      const tool = metric.tool;
      const stage = metric.stage ?? 'unknown';
      // 失败时把稳定错误码并进同一条序列，成功时为 none：避免同一事实被记两遍。
      const errorCode = metric.ok ? 'none' : (metric.errorCode ?? 'UNKNOWN');
      toolCalls.add({ tool, stage, ok: metric.ok ? 'true' : 'false', error_code: errorCode }, 1);
      toolDuration.observe({ tool }, metric.durationMs);
    },

    recordRun(outcome) {
      startedRuns += 1;
      if (outcome === 'failed') runs.add({ status: 'failed' }, 1);
      else runs.add({ status: outcome }, 1);
      settledRuns += 1;
      runningGauge.set({}, Math.max(0, startedRuns - settledRuns));
    },

    snapshot(): MetricsSnapshot {
      const at = now();
      return {
        resource: {
          'service.name': options.serviceName ?? 'coding-agent-web',
          'service.version': options.serviceVersion ?? '0.1.0',
          'telemetry.sdk.name': 'coding-agent-builtin-metrics',
          'telemetry.sdk.language': 'typescript',
        },
        scope: { name: 'coding-agent/web', version: '1' },
        generated_at: new Date(at).toISOString(),
        uptime_ms: Math.max(0, at - startedAt),
        counters: [
          ...llmRequests.entries().map((row) => ({
            name: METRIC_LLM_REQUESTS,
            unit: 'request' as MetricUnit,
            description: 'LLM 决策请求次数（按 Provider 与结果分组）',
            attributes: row.attributes,
            value: row.value,
          })),
          ...llmTokens.entries().map((row) => ({
            name: METRIC_LLM_TOKENS,
            unit: 'token' as MetricUnit,
            description: 'token 用量（prompt / completion / total；estimated 表示内核估算）',
            attributes: row.attributes,
            value: row.value,
          })),
          ...llmRetries.entries().map((row) => ({
            name: METRIC_LLM_RETRIES,
            unit: 'request' as MetricUnit,
            description: '严格 JSON 提示重试次数',
            attributes: row.attributes,
            value: row.value,
          })),
          ...toolCalls.entries().map((row) => ({
            name: METRIC_TOOL_CALLS,
            unit: 'request' as MetricUnit,
            description: '工具调用次数（按工具、阶段、成功与否分组）',
            attributes: row.attributes,
            value: row.value,
          })),
          ...runs.entries().map((row) => ({
            name: METRIC_RUNS,
            unit: 'request' as MetricUnit,
            description: '运行结局计数（completed / max_steps / failed）',
            attributes: row.attributes,
            value: row.value,
          })),
        ],
        histograms: [
          ...llmDuration.entries().map((row) => ({
            name: METRIC_LLM_DURATION,
            unit: 'ms' as MetricUnit,
            description: '单次 LLM 决策耗时（含流式收集与容错重试）',
            attributes: row.attributes,
            count: row.value.count,
            sum: row.value.sum,
            min: row.value.count === 0 ? 0 : row.value.min,
            max: row.value.max,
            buckets: toBuckets(row.value),
          })),
          ...toolDuration.entries().map((row) => ({
            name: METRIC_TOOL_DURATION,
            unit: 'ms' as MetricUnit,
            description: '单次工具执行耗时',
            attributes: row.attributes,
            count: row.value.count,
            sum: row.value.sum,
            min: row.value.count === 0 ? 0 : row.value.min,
            max: row.value.max,
            buckets: toBuckets(row.value),
          })),
        ],
        cost: costSnapshot(),
        gauges: [
          ...cacheGauge.entries().map((row) => ({
            name: GAUGE_CACHE_HIT_RATIO,
            unit: '1' as MetricUnit,
            description: 'Prompt 缓存命中率 = 缓存命中 token / prompt token',
            attributes: row.attributes,
            value: row.value,
          })),
          {
            name: GAUGE_RUNNING,
            unit: '1' as MetricUnit,
            description: '当前在跑的运行数',
            attributes: {},
            value: Math.max(0, startedRuns - settledRuns),
          },
        ],
      };
    },
  };
}
