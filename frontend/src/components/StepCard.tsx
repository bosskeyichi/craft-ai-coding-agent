import type { TraceStep } from '../lib/trace';
import { stepOrder } from '../lib/trace';
import { text } from '../lib/format';

/** 从 bash 的 data.exit_code/命令字数粗估单步耗时提示；非 bash 步不显示。 */
function stepDurationHint(step: TraceStep): string | null {
  if (step.tool !== 'bash' || !step.result.ok) return null;
  const data = (step.result.data ?? {}) as { exit_code?: unknown; stdout?: unknown; stderr?: unknown };
  if (typeof data.exit_code !== 'number') return null;
  const out = (typeof data.stdout === 'string' ? data.stdout : '') + (typeof data.stderr === 'string' ? data.stderr : '');
  return `(exit ${data.exit_code} · ${out.length} 字符)`;
}

/**
 * 单个步骤卡片：完整轨迹、实时时间线与对比两列共用同一实现。
 * 失败步用左侧边框与错误码标出，成功步把结构化 data 折叠在 details 里。
 */
export default function StepCard({ step }: { step: TraceStep }) {
  // seq 缺失的老 trace 用 index 兜底；只有真的存在独立 seq 时才多显示一个徽标。
  const seq = stepOrder(step);
  const ok = step.result.ok;
  return (
    <div className={ok ? 'step' : 'step bad'}>
      <h3>
        #{step.index} {step.tool}
        {seq !== step.index ? (
          <span className="badge" title={`事件序号 seq=${seq}（数组下标 ${step.index}）`}>
            seq {seq}
          </span>
        ) : null}
        {typeof step.at === 'string' && step.at ? (
          <span className="badge step-at" title={step.at}>
            {step.at.slice(11, 19)}
          </span>
        ) : null}
        <span className="badge">{step.stage ?? 'unknown'}</span>
        <span className="badge">{ok ? 'ok' : (step.result.error?.code ?? 'failed')}</span>
        {stepDurationHint(step) ? <span className="badge step-dur">{stepDurationHint(step)}</span> : null}
      </h3>
      <pre>args: {JSON.stringify(step.args)}</pre>
      {ok ? (
        <>
          <pre>{step.result.text}</pre>
          <details>
            <summary>data</summary>
            <pre>{text(step.result.data)}</pre>
          </details>
        </>
      ) : (
        <>
          <pre className="err">
            {step.result.error?.code}: {step.result.error?.message}
          </pre>
          <pre>{step.result.text}</pre>
        </>
      )}
    </div>
  );
}
