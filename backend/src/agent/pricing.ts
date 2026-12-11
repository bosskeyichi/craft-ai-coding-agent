/**
 * 模型单价表与成本计算（纯函数 + 可配置表，不联网、不落盘、不读环境变量）。
 *
 * 边界（与 docs/技术方案.md 6.9 一致）：
 * - 单价是**配置**，不是逻辑：默认表只收录有公开标价可核对的模型，其余一律 unknown，绝不猜；
 * - 未配置的 (provider, model) 返回 undefined，成本计算如实标 priced=false 并列出未知模型；
 * - 估算用量（estimated=true）与真实用量分开标注，不把估算值伪装成账单金额；
 * - 单价单位统一为「每百万 token 的美元」，与厂商价目表同口径。
 */

/** 一个模型的价目：每百万 token 的美元单价。 */
export interface ModelPrice {
  /** input（prompt）每百万 token 的美元单价。 */
  input_per_million_usd: number;
  /** output（completion）每百万 token 的美元单价。 */
  output_per_million_usd: number;
  /** 命中 prompt 缓存时的 input 单价；缺省时按 input 单价计。 */
  cached_input_per_million_usd?: number;
  /** 价目来源说明，便于核对；不参与计算。 */
  source?: string;
}

/** 表里的一条记录：provider + model 的组合（model 可为 '*' 表示该 provider 下全部模型）。 */
export interface PricingEntry extends ModelPrice {
  provider: string;
  model: string;
}

/** 价目表：只读查询 + 可增量注册，不涉及 IO。 */
export interface PricingTable {
  /** 精确匹配 provider+model → provider+* → *+model；都不命中返回 undefined（unknown）。 */
  get(provider: string, model: string | undefined): ModelPrice | undefined;
  /** 命中的那条记录（含 provider/model 与 source）；未命中返回 undefined。 */
  lookup(provider: string, model: string | undefined): PricingEntry | undefined;
  /** 当前全部条目（按 provider、model 排序，便于界面展示）。 */
  entries(): PricingEntry[];
  /** 追加或覆盖一条价目；非法单价（负数/非有限数）直接抛错。 */
  set(entry: PricingEntry): void;
}

/** 单价必须是非负有限数：负数或 NaN 一律拒绝，避免算出负成本。 */
function assertPrice(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} 必须是非负有限数（单位：美元/百万 token），收到：${String(value)}`);
  }
  return value;
}

/** 归一化一条价目：校验单价并丢弃多余字段。 */
export function normalizePriceEntry(raw: PricingEntry): PricingEntry {
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (!provider) throw new Error('价目缺少 provider');
  if (!model) throw new Error('价目缺少 model（可用 * 表示该 provider 下全部模型）');
  return {
    provider,
    model,
    input_per_million_usd: assertPrice(raw.input_per_million_usd, `${provider}/${model} input 单价`),
    output_per_million_usd: assertPrice(raw.output_per_million_usd, `${provider}/${model} output 单价`),
    ...(raw.cached_input_per_million_usd === undefined
      ? {}
      : {
          cached_input_per_million_usd: assertPrice(
            raw.cached_input_per_million_usd,
            `${provider}/${model} cached input 单价`,
          ),
        }),
    ...(typeof raw.source === 'string' && raw.source.trim() ? { source: raw.source.trim() } : {}),
  };
}

/**
 * 默认价目表：只收录公开标价可核对的模型。
 *
 * 为什么这么少：宁可 unknown，也不猜。未列出的模型（含第三方网关自定义名字）
 * 由调用方用 `createPricingTable([...])` 或 JSON 配置文件补，成本会如实标 priced=false。
 */
export const DEFAULT_PRICING_ENTRIES: PricingEntry[] = [
  // 本地演示模型：不产生费用，价格真实为 0（不是未知）。
  { provider: 'demo', model: '*', input_per_million_usd: 0, output_per_million_usd: 0, source: '本地演示模型，不调用远端、不产生费用' },
  { provider: 'scripted', model: '*', input_per_million_usd: 0, output_per_million_usd: 0, source: '脚本化模型（测试与回放），不产生费用' },
  // OpenAI 公开价目快照（美元/百万 token），可被配置文件覆盖。
  { provider: 'openai-compatible', model: 'gpt-4o-mini', input_per_million_usd: 0.15, output_per_million_usd: 0.6, cached_input_per_million_usd: 0.075, source: 'OpenAI 公开价目（2025 快照）' },
  { provider: 'openai-compatible', model: 'gpt-4o', input_per_million_usd: 2.5, output_per_million_usd: 10, cached_input_per_million_usd: 1.25, source: 'OpenAI 公开价目（2025 快照）' },
  { provider: 'openai-compatible', model: 'gpt-4.1', input_per_million_usd: 2, output_per_million_usd: 8, cached_input_per_million_usd: 0.5, source: 'OpenAI 公开价目（2025 快照）' },
  { provider: 'openai-compatible', model: 'gpt-4.1-mini', input_per_million_usd: 0.4, output_per_million_usd: 1.6, cached_input_per_million_usd: 0.1, source: 'OpenAI 公开价目（2025 快照）' },
  { provider: 'openai-compatible', model: 'gpt-4.1-nano', input_per_million_usd: 0.1, output_per_million_usd: 0.4, cached_input_per_million_usd: 0.025, source: 'OpenAI 公开价目（2025 快照）' },
];

/** 默认价目表（新实例，可自由 set 覆盖，不影响其他实例）。 */
export function createPricingTable(entries: PricingEntry[] = DEFAULT_PRICING_ENTRIES): PricingTable {
  const rows = new Map<string, PricingEntry>();
  const key = (provider: string, model: string): string => `${provider}\u0000${model}`;

  const set = (entry: PricingEntry): void => {
    const normalized = normalizePriceEntry(entry);
    rows.set(key(normalized.provider, normalized.model), normalized);
  };
  for (const entry of entries) set(entry);

  const lookup = (provider: string, model: string | undefined): PricingEntry | undefined => {
    const exactModel = typeof model === 'string' && model.trim() ? model.trim() : undefined;
    if (exactModel !== undefined) {
      const exact = rows.get(key(provider, exactModel));
      if (exact) return exact;
    }
    const providerWildcard = rows.get(key(provider, '*'));
    if (providerWildcard) return providerWildcard;
    if (exactModel !== undefined) {
      const modelAnyProvider = rows.get(key('*', exactModel));
      if (modelAnyProvider) return modelAnyProvider;
    }
    return undefined;
  };

  return {
    get(provider, model) {
      const hit = lookup(provider, model);
      if (!hit) return undefined;
      return {
        input_per_million_usd: hit.input_per_million_usd,
        output_per_million_usd: hit.output_per_million_usd,
        ...(hit.cached_input_per_million_usd === undefined
          ? {}
          : { cached_input_per_million_usd: hit.cached_input_per_million_usd }),
        ...(hit.source === undefined ? {} : { source: hit.source }),
      };
    },
    lookup,
    entries() {
      return [...rows.values()]
        .map((row) => ({ ...row }))
        .sort((a, b) => (a.provider === b.provider ? a.model.localeCompare(b.model) : a.provider.localeCompare(b.provider)));
    },
    set,
  };
}

/** 一次成本计算的结果：金额 + 定价是否完整 + 用量是否为估算。 */
export interface CostBreakdown {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  input_cost_usd: number;
  output_cost_usd: number;
  total_cost_usd: number;
  /** true = 该模型配了单价，金额可核对；false = 未配置，金额按 0 计但不可当作真实花费。 */
  priced: boolean;
  /** true = 用量来自内核估算（Provider 未上报 usage），金额只是量级参考。 */
  estimated: boolean;
  /** 未配置单价的 (provider, model) 标识；priced=true 时为空数组。 */
  unknown_models: string[];
}

/** 金额保留到 1e-6 美元（0.000001），避免浮点尾数污染界面与断言。 */
function roundUsd(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e6) / 1e6;
}

/** token 数归一化：负数/NaN 按 0，小数向下取整。 */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * 按价目计算一次用量的成本。
 *
 * 规则：
 * - 命中缓存的那部分 input token 用 cached 单价（未配则退回 input 单价）；
 * - 未配置单价 → priced=false、金额按 0、unknown_models 列出该模型，绝不猜价；
 * - estimated=true 原样透传，调用方据此在界面上标注「估算」。
 */
export function computeCost(input: {
  provider: string;
  model?: string;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
  estimated?: boolean;
  table: PricingTable;
}): CostBreakdown {
  const inputTokens = tokenCount(input.input_tokens);
  const outputTokens = tokenCount(input.output_tokens);
  const cachedTokens = Math.min(tokenCount(input.cached_input_tokens), inputTokens);
  const price = input.table.lookup(input.provider, input.model);
  const estimated = input.estimated === true;

  if (!price) {
    const label = input.model ? `${input.provider}/${input.model}` : input.provider;
    return {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cached_input_tokens: cachedTokens,
      input_cost_usd: 0,
      output_cost_usd: 0,
      total_cost_usd: 0,
      priced: false,
      estimated,
      unknown_models: [label],
    };
  }

  const cachedPrice = price.cached_input_per_million_usd ?? price.input_per_million_usd;
  const billableInput = inputTokens - cachedTokens;
  const inputCost = (billableInput * price.input_per_million_usd + cachedTokens * cachedPrice) / 1_000_000;
  const outputCost = (outputTokens * price.output_per_million_usd) / 1_000_000;

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_input_tokens: cachedTokens,
    input_cost_usd: roundUsd(inputCost),
    output_cost_usd: roundUsd(outputCost),
    total_cost_usd: roundUsd(inputCost + outputCost),
    priced: true,
    estimated,
    unknown_models: [],
  };
}

/** 把多条成本结果合并成一条（同维度累加；任一未定价则整体 priced=false）。 */
export function mergeCost(parts: CostBreakdown[]): CostBreakdown {
  const merged: CostBreakdown = {
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    input_cost_usd: 0,
    output_cost_usd: 0,
    total_cost_usd: 0,
    priced: true,
    estimated: false,
    unknown_models: [],
  };
  if (parts.length === 0) return { ...merged, priced: false };
  for (const part of parts) {
    merged.input_tokens += part.input_tokens;
    merged.output_tokens += part.output_tokens;
    merged.cached_input_tokens += part.cached_input_tokens;
    merged.input_cost_usd = roundUsd(merged.input_cost_usd + part.input_cost_usd);
    merged.output_cost_usd = roundUsd(merged.output_cost_usd + part.output_cost_usd);
    merged.total_cost_usd = roundUsd(merged.total_cost_usd + part.total_cost_usd);
    if (!part.priced) merged.priced = false;
    if (part.estimated) merged.estimated = true;
    for (const unknown of part.unknown_models) {
      if (!merged.unknown_models.includes(unknown)) merged.unknown_models.push(unknown);
    }
  }
  return merged;
}

/** 价目表的 JSON 形状：与 createPricingTable 的入参一一对应。 */
export interface PricingFileShape {
  version: 1;
  currency: 'USD';
  entries: PricingEntry[];
}

/** 解析配置文件文本；坏 JSON / 缺 entries / 非法单价都抛错，不静默忽略。 */
export function parsePricingFile(raw: string): PricingEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`单价配置不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('单价配置必须是 JSON 对象');
  }
  const shape = parsed as Partial<PricingFileShape>;
  if (!Array.isArray(shape.entries)) {
    throw new Error('单价配置缺少 entries 数组');
  }
  return shape.entries.map((entry) => normalizePriceEntry(entry as PricingEntry));
}

/** 序列化为可落盘的 JSON 文本（2 空格缩进 + 结尾换行），便于把当前价目导出成配置文件。 */
export function serializePricingFile(table: PricingTable): string {
  const shape: PricingFileShape = { version: 1, currency: 'USD', entries: table.entries() };
  return `${JSON.stringify(shape, null, 2)}\n`;
}
