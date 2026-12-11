import { PROVIDER_OPTIONS } from '../../lib/modelConfig';

/** Provider 下拉：只负责展示与上报选择，不发请求。 */
export interface ProviderPickerProps {
  value: string;
  onChange: (provider: string) => void;
  disabled?: boolean;
  id?: string;
}

export function ProviderPicker({ value, onChange, disabled = false, id = 'wb-provider' }: ProviderPickerProps) {
  const known = PROVIDER_OPTIONS.some((item) => item.id === value);
  return (
    <div className="wb-setting-field">
      <label className="wb-setting-label" htmlFor={id}>Provider</label>
      <select
        id={id}
        className="wb-setting-select"
        value={known ? value : value || 'demo'}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        aria-label="选择 Provider"
      >
        {!known ? <option value={value || 'demo'}>{value || 'demo'}</option> : null}
        {PROVIDER_OPTIONS.map((item) => (
          <option key={item.id} value={item.id} title={item.hint}>{item.name}</option>
        ))}
      </select>
      <span className="wb-setting-hint">内置名称与 CLI --provider 一致；其他名称由后端注册表提供。</span>
    </div>
  );
}
