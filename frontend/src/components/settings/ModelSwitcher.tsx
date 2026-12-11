import type { ProviderState } from '../../api/client';
import { PROVIDER_OPTIONS } from '../../lib/modelConfig';
import './settings.css';

/**
 * 对话区常驻模型切换器（Trae / CodeBuddy 位置：就在输入框上方的模式条旁）。
 *
 * 三条真实语义：
 * - 常驻可见：不用钻 Ctrl+K 命令面板，当前模型名直接写在按钮上。
 * - 选中即生效：每次选择都回调上层去调 POST /api/provider，由后端真实切换；
 *   组件自己不发请求，失败提示由上层统一给（避免这里假装成功）。
 * - 本地 Ollama：作为独立分组列出，选中时同时带 provider / baseUrl / model，
 *   后端按 OpenAI 兼容协议连本地服务，而不是只切一个注册名。
 */

/** 本地 Ollama 的 OpenAI 兼容地址；与后端 OpenAICompatibleProvider 的 baseUrl 同义。 */
export const OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1';

/** 预置常用本地模型：仍允许在设置面板里手填其它模型名。 */
export const OLLAMA_MODELS = ['qwen2.5:7b', 'qwen3:4b', 'qwen3:0.6b', 'qwen3-vl:2b-instruct'] as const;

/** 一次切换请求：provider 必填，本地模型额外带 baseUrl / model / apiKey。 */
export interface ModelChoice {
  provider: string;
  model?: string;
  baseUrl?: string;
  /** OpenAI 兼容 Provider 构造需要密钥；本地 Ollama 不校验，填占位值即可。 */
  apiKey?: string;
}

/** 下拉里的一项：value 唯一标识，label 是给人看的名字。 */
export interface ModelOption {
  value: string;
  label: string;
  choice: ModelChoice;
}

function isLocalBaseUrl(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(baseUrl) || baseUrl === OLLAMA_BASE_URL;
}

/** 当前在用的模型名：本地模型写模型名，其它写 provider 名。 */
export function currentModelLabel(state: ProviderState | null): string {
  if (!state) return '模型未连接';
  if (isLocalBaseUrl(state.baseUrl) && state.model) return state.model;
  return state.model ? state.provider + ' · ' + state.model : state.provider;
}

/** 组装下拉选项：先列已注册 provider，再列本地 Ollama 预置模型。 */
export function modelOptions(state: ProviderState | null): ModelOption[] {
  const available = state?.available ?? [];
  const options: ModelOption[] = [];
  for (const provider of available) {
    const known = PROVIDER_OPTIONS.find((item) => item.id === provider);
    options.push({
      value: 'provider:' + provider,
      label: known ? known.name + '（' + known.hint + '）' : provider,
      choice: { provider },
    });
  }
  for (const model of OLLAMA_MODELS) {
    options.push({
      value: 'ollama:' + model,
      label: '本地 Ollama · ' + model,
      choice: { provider: 'openai', model, baseUrl: OLLAMA_BASE_URL, apiKey: 'ollama' },
    });
  }
  return options;
}

/** 当前选择对应的 option.value；匹配不上时退回空串（下拉显示占位）。 */
export function currentModelValue(state: ProviderState | null): string {
  if (!state) return '';
  if (isLocalBaseUrl(state.baseUrl) && state.model) return 'ollama:' + state.model;
  return 'provider:' + state.provider;
}

export interface ModelSwitcherProps {
  state: ProviderState | null;
  /** 切换进行中：下拉禁用，避免连点造成两次真实切换。 */
  busy?: boolean;
  /** 选中后由上层调 POST /api/provider；失败由上层提示，这里不改显示。 */
  onSelect: (choice: ModelChoice) => void;
  className?: string;
}

export function ModelSwitcher({ state, busy = false, onSelect, className }: ModelSwitcherProps) {
  const options = modelOptions(state);
  const value = currentModelValue(state);
  const disabled = busy || options.length === 0;
  return (
    <div className={'wb-model-switch' + (className ? ' ' + className : '')}>
      <label className="wb-model-switch-label" htmlFor="wb-model-switch">模型</label>
      <select
        id="wb-model-switch"
        className="wb-model-switch-select"
        value={value}
        disabled={disabled}
        aria-label="切换模型（含本地 Ollama）"
        title={state ? '当前：' + currentModelLabel(state) : '模型状态未连接'}
        onChange={(event) => {
          const hit = options.find((item) => item.value === event.target.value);
          if (hit) onSelect(hit.choice);
        }}
      >
        {value === '' ? <option value="">{busy ? '切换中…' : '选择模型'}</option> : null}
        {options.map((item) => (
          <option key={item.value} value={item.value}>{item.label}</option>
        ))}
      </select>
      <span className={'wb-model-switch-now' + (busy ? ' busy' : '')}>{busy ? '切换中…' : currentModelLabel(state)}</span>
    </div>
  );
}
