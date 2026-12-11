/**
 * 模型 / Provider 设置组件出口：captain 可直接从 components/settings 引入
 * SettingsPanel 接线到工具栏、命令面板或设置视图。组件不负责网络请求。
 */
export { ModelPicker } from './ModelPicker';
export type { ModelPickerProps } from './ModelPicker';
export { ProviderPicker } from './ProviderPicker';
export type { ProviderPickerProps } from './ProviderPicker';
export { SettingsPanel } from './SettingsPanel';
export type { SettingsPanelProps } from './SettingsPanel';
export { ModelSwitcher, OLLAMA_BASE_URL, OLLAMA_MODELS, currentModelLabel, currentModelValue, modelOptions } from './ModelSwitcher';
export type { ModelChoice, ModelOption, ModelSwitcherProps } from './ModelSwitcher';
export {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_STEPS,
  DEFAULT_TEMPERATURE,
  KNOWN_PROVIDERS,
  MODEL_SUGGESTIONS,
  PROVIDER_OPTIONS,
  clampMaxSteps,
  clampTemperature,
  defaultModelConfig,
  describeModelConfig,
  modelSuggestionLabel,
  normalizeModelConfig,
} from '../../lib/modelConfig';
export type { ModelConfig, ModelConfigPatch } from '../../lib/modelConfig';
