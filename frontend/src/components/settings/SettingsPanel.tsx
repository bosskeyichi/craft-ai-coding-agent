import { useCallback, useMemo, useState } from 'react';
import { ModelPicker } from './ModelPicker';
import { ProviderPicker } from './ProviderPicker';
import {
  clampMaxSteps,
  clampTemperature,
  defaultModelConfig,
  describeModelConfig,
  normalizeModelConfig,
} from '../../lib/modelConfig';
import type { ModelConfig, ModelConfigPatch } from '../../lib/modelConfig';
import StartupPrefsCard from '../mode/StartupPrefs';
import type { StartupPrefs } from '../mode/startup';
import './settings.css';

/**
 * 图4「模型 / Provider 设置」面板。
 *
 * 组件只读 props + 回调：内部保留草稿以支撑连续输入，但所有修改通过 onChange
 * 上报，保存/应用动作由调用方决定。组件不 fetch、不写 localStorage、不发 SSE。
 */
export interface SettingsPanelProps {
  /** 初始值；缺省时用 CLI 同口径的默认值。 */
  value?: Partial<ModelConfig> | null;
  /** 每次字段变化都会收到完整草稿；调用方可保存到本地存储或透传给后端配置。 */
  onChange?: (config: ModelConfig) => void;
  /** 显式「保存」按钮的回调；面板不自行持久化。 */
  onSave?: (config: ModelConfig) => void;
  /** 外部禁用（例如运行任务时锁定配置）。 */
  disabled?: boolean;
  /** 是否显示底部配置摘要，命令面板内嵌时可关闭。 */
  showSummary?: boolean;
  className?: string;
  /**
   * 启动偏好（是否恢复上次会话）。不传则整块不渲染，其它调用点行为不变。
   * 需求方要的「干净启动」开关就落在这里：设置面板是用户主动打开的地方，
   * 把它放在这里比塞进对话区更符合「配置归设置」的直觉。
   */
  startupPrefs?: StartupPrefs;
  onStartupPrefsChange?: (prefs: StartupPrefs) => void;
  /**
   * MCP 外部工具开关。不传则整块不渲染（其它调用点行为不变）。
   * 开关本身由调用方发请求落实，面板只负责表达「用户想改成什么」。
   */
  mcpEnabled?: boolean;
  onMcpEnabledChange?: (enabled: boolean) => void;
  /** 正在切换：置灰避免连点产生并发的启停请求。 */
  mcpBusy?: boolean;
  /** 切换失败或连接异常时的说明，原样显示。 */
  mcpNote?: string | null;
  /** 用户主动清除本地快照；不传则不提供该动作。 */
  onClearSnapshot?: () => void;
  clearSnapshotNote?: string;
  /**
   * 上一次切换失败的原因：由调用方在真实请求失败后传入，原样显示。
   * 面板自己不发请求，所以「失败提示」必须由这里承接，不能假装保存成功。
   */
  notice?: string | null;
}

export function SettingsPanel({
  value,
  onChange,
  onSave,
  disabled = false,
  showSummary = true,
  className,
  startupPrefs,
  onStartupPrefsChange,
  mcpEnabled,
  onMcpEnabledChange,
  mcpBusy = false,
  mcpNote = null,
  onClearSnapshot,
  clearSnapshotNote,
  notice,
}: SettingsPanelProps) {
  const [draft, setDraft] = useState<ModelConfig>(() => normalizeModelConfig(value));

  const patch = useCallback((next: ModelConfigPatch) => {
    setDraft((prev) => {
      const merged = normalizeModelConfig({ ...prev, ...next });
      onChange?.(merged);
      return merged;
    });
  }, [onChange]);

  const setNumber = useCallback((key: 'temperature' | 'maxSteps', raw: string) => {
    const parsed = raw.trim() === '' ? Number.NaN : Number(raw);
    patch({ [key]: key === 'temperature' ? clampTemperature(parsed, draft.temperature) : clampMaxSteps(parsed, draft.maxSteps) });
  }, [draft.maxSteps, draft.temperature, patch]);

  const summary = useMemo(() => describeModelConfig(draft), [draft]);
  const rootClass = 'wb-settings' + (className ? ' ' + className : '');

  return (
    <section className={rootClass} aria-label="模型设置">
      <header className="wb-settings-head">
        <div>
          <h2 className="wb-settings-title">模型设置</h2>
          <p className="wb-settings-sub">填写 Provider 与模型参数；点保存即真实切换后端 Provider，失败会显示原因。</p>
        </div>
        {onSave ? (
          <button type="button" className="wb-settings-save" disabled={disabled} onClick={() => onSave(draft)}>
            保存
          </button>
        ) : null}
      </header>

      <div className="wb-settings-grid">
        <ProviderPicker value={draft.provider} disabled={disabled} onChange={(provider) => patch({ provider })} />
        <ModelPicker value={draft.model} disabled={disabled} onChange={(model) => patch({ model })} />
        <div className="wb-setting-field">
          <label className="wb-setting-label" htmlFor="wb-base-url">Base URL</label>
          <input
            id="wb-base-url"
            className="wb-setting-input"
            type="url"
            value={draft.baseUrl}
            placeholder={defaultModelConfig().baseUrl}
            disabled={disabled}
            onChange={(event) => patch({ baseUrl: event.target.value })}
          />
          <span className="wb-setting-hint">本地 Ollama 可填 http://127.0.0.1:11434/v1。</span>
        </div>
        <div className="wb-setting-field">
          <label className="wb-setting-label" htmlFor="wb-temperature">温度</label>
          <input
            id="wb-temperature"
            className="wb-setting-input"
            type="number"
            min={0}
            max={2}
            step={0.1}
            value={draft.temperature}
            disabled={disabled}
            onChange={(event) => setNumber('temperature', event.target.value)}
          />
          <span className="wb-setting-hint">0 到 2；数值越低决策越稳定。</span>
        </div>
        <div className="wb-setting-field">
          <label className="wb-setting-label" htmlFor="wb-max-steps">maxSteps</label>
          <input
            id="wb-max-steps"
            className="wb-setting-input"
            type="number"
            min={1}
            step={1}
            value={draft.maxSteps}
            disabled={disabled}
            onChange={(event) => setNumber('maxSteps', event.target.value)}
          />
          <span className="wb-setting-hint">正整数，与 CLI --max-steps 同义。</span>
        </div>
      </div>

      {/* 启动偏好：默认干净启动，开关打开才恢复上次会话；关闭不删缓存。 */}
      {startupPrefs && onStartupPrefsChange ? (
        <StartupPrefsCard
          prefs={startupPrefs}
          onChange={onStartupPrefsChange}
          onClearSnapshot={onClearSnapshot}
          clearNote={clearSnapshotNote}
        />
      ) : null}

      {/*
        MCP 外部工具开关。
        缺口：之前 MCP 只能靠启动参数 --mcp 打开，桌面端双击启动不带参数，
        等于永远开不了，用户在界面上也找不到任何入口。
      */}
      {mcpEnabled !== undefined && onMcpEnabledChange ? (
        <section className="wb-mcp-toggle" aria-label="MCP 外部工具">
          <label className="wb-mcp-toggle-row">
            <input
              type="checkbox"
              checked={mcpEnabled}
              disabled={disabled || mcpBusy}
              onChange={(event) => onMcpEnabledChange(event.target.checked)}
            />
            <span className="wb-mcp-toggle-label">启用 MCP 外部工具</span>
            {mcpBusy ? <span className="wb-mcp-toggle-busy">切换中…</span> : null}
          </label>
          <p className="wb-mcp-toggle-hint">
            开启后会读取 .craft/mcp.json，启动其中配置的外部服务，并把它们提供的工具并入运行。
            外部服务是第三方代码，所以默认关闭；开关会写进 .craft/settings.json，重启后依然生效。
          </p>
          {mcpNote ? <p className="wb-mcp-toggle-note">{mcpNote}</p> : null}
        </section>
      ) : null}

      {/* 失败原因：真实请求失败时由调用方传入，红字显示并保留在面板里，方便改完再试。 */}
      {notice ? <p className="wb-settings-notice" role="alert">{notice}</p> : null}

      {showSummary ? <p className="wb-settings-summary">{summary}</p> : null}
    </section>
  );
}
