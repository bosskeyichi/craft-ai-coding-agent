import { MODEL_SUGGESTIONS } from '../../lib/modelConfig';

/** 模型名输入：允许自由填写（如本地 Ollama 的 qwen2.5:7b），datalist 只做建议。 */
export interface ModelPickerProps {
  value: string;
  onChange: (model: string) => void;
  disabled?: boolean;
  id?: string;
  listId?: string;
}

export function ModelPicker({
  value,
  onChange,
  disabled = false,
  id = 'wb-model',
  listId = 'wb-model-suggestions',
}: ModelPickerProps) {
  return (
    <div className="wb-setting-field">
      <label className="wb-setting-label" htmlFor={id}>模型名</label>
      <input
        id={id}
        className="wb-setting-input"
        type="text"
        value={value}
        list={listId}
        placeholder="gpt-4o-mini 或 qwen2.5:7b"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
      <datalist id={listId}>
        {MODEL_SUGGESTIONS.map((model) => <option key={model} value={model} />)}
      </datalist>
      <span className="wb-setting-hint">名称原样传给调用方；本地服务请填 Ollama 的模型标签。</span>
    </div>
  );
}
