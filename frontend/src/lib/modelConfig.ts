/**
 * 模型选择器配置：只描述界面上的可编辑字段与默认值，不发起请求、不读取环境变量。
 *
 * 后端注册表的内置 provider 名为 demo / openai / scripted；CLI 已有 --provider 与
 * --max-steps。本文件只保持同一口径，temperature / baseUrl / model 是给接线方的
 * 前端配置值，真正生效方式由 captain 在 App 侧决定。
 */

/** 与 backend/src/llm/registry.ts 的内置名字保持一致。 */
export const KNOWN_PROVIDERS = ['demo', 'openai', 'scripted'] as const;

/** 内置 provider 的展示信息。顺序即下拉顺序。 */
export const PROVIDER_OPTIONS = [
  { id: 'demo', name: 'demo', hint: '本地演示流程，需要目标文件与替换片段' },
  { id: 'openai', name: 'openai', hint: '兼容 OpenAI 的服务，可填写 Base URL 与模型名' },
  { id: 'scripted', name: 'scripted', hint: '固定脚本回放，供测试与调试使用' },
] as const;

/** OpenAI 兼容服务的常用模型，作为输入框建议，不限制自由输入。 */
export const MODEL_SUGGESTIONS = [
  'gpt-4o-mini',
  'qwen2.5:7b',
  'qwen2.5:14b',
] as const;

/** 本地 Ollama 默认地址；服务端实际使用仍以调用方传入为准。 */
export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';

/** 与 CLI 默认 maxSteps 一致。 */
export const DEFAULT_MAX_STEPS = 20;

/** 默认温度：偏低的确定性档，适合工具决策与代码修改。 */
export const DEFAULT_TEMPERATURE = 0.2;

/** 设置面板的完整配置形状。 */
export interface ModelConfig {
  provider: string;
  model: string;
  baseUrl: string;
  temperature: number;
  maxSteps: number;
}

/** 面板内部字段更新事件：key 为字段名，value 为归一化后的值。 */
export type ModelConfigPatch = Partial<ModelConfig>;

/** 默认配置：provider 用 demo，与 CLI 默认口径一致。 */
export function defaultModelConfig(): ModelConfig {
  return {
    provider: 'demo',
    model: 'gpt-4o-mini',
    baseUrl: DEFAULT_BASE_URL,
    temperature: DEFAULT_TEMPERATURE,
    maxSteps: DEFAULT_MAX_STEPS,
  };
}

/** 把外部传入的局部值与默认值合并；非法数值退回默认值。 */
export function normalizeModelConfig(value: Partial<ModelConfig> | null | undefined): ModelConfig {
  const base = defaultModelConfig();
  if (!value || typeof value !== 'object') return base;
  const provider = typeof value.provider === 'string' && value.provider.trim() !== ''
    ? value.provider.trim()
    : base.provider;
  const model = typeof value.model === 'string' ? value.model.trim() : base.model;
  const baseUrl = typeof value.baseUrl === 'string' ? value.baseUrl.trim() : base.baseUrl;
  const temperature = clampTemperature(value.temperature, base.temperature);
  const maxSteps = clampMaxSteps(value.maxSteps, base.maxSteps);
  return { provider, model, baseUrl, temperature, maxSteps };
}

/** 温度限制在 0..2；空值或非法值回退到 fallback。 */
export function clampTemperature(value: number | undefined, fallback = DEFAULT_TEMPERATURE): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(2, Math.max(0, value));
}

/** maxSteps 与 CLI 口径一致：正整数；空值或非法值回退到 fallback。 */
export function clampMaxSteps(value: number | undefined, fallback = DEFAULT_MAX_STEPS): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    return fallback;
  }
  return value;
}

/** 把模型名归一到建议项：自由输入保留原值，只调整大小写不敏感的建议项。 */
export function modelSuggestionLabel(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') return '未填写';
  return trimmed;
}

/** 生成一段便于命令行或日志复用的配置摘要，不含密钥。 */
export function describeModelConfig(config: ModelConfig): string {
  const parts = [
    'provider=' + (config.provider || 'demo'),
    'model=' + modelSuggestionLabel(config.model),
    'maxSteps=' + String(config.maxSteps),
    'temperature=' + String(config.temperature),
  ];
  if (config.baseUrl.trim() !== '') parts.push('baseUrl=' + config.baseUrl.trim());
  return parts.join(' · ');
}
