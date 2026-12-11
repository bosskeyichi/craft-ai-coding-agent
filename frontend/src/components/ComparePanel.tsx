import { useState } from 'react';
import type { AgentTrace } from '../lib/trace';
import { parseReplayTrace } from '../lib/trace';
import { compareTraces } from '../lib/compare';
import type { CompareResult } from '../lib/compare';
import { messageOf } from '../lib/error';
import EmptyState from './common/EmptyState';
import StepCard from './StepCard';

/** 一份 trace 的输入框 + 文件读入。 */
function TraceInput({
  id,
  label,
  value,
  onChange,
  onStatus,
}: {
  id: 'a' | 'b';
  label: string;
  value: string;
  onChange: (text: string) => void;
  onStatus: (message: string) => void;
}) {
  return (
    <div>
      <textarea
        id={`compare-${id}`}
        className="mono"
        value={value}
        placeholder={`trace ${id.toUpperCase()}（${label}）`}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="row">
        <input
          id={`compare-file-${id}`}
          type="file"
          accept=".json,application/json"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
              onChange(String(reader.result ?? ''));
              onStatus(`已读取 ${file.name}，点「对比」渲染`);
            };
            reader.onerror = () => onStatus(`读取文件失败：${reader.error?.message ?? '未知原因'}`);
            reader.readAsText(file);
          }}
        />
      </div>
    </div>
  );
}

function Row({ label, left, right, diff }: { label: string; left: string; right: string; diff: boolean }) {
  return (
    <div className={`cmp-row${diff ? ' diff' : ''}`}>
      <div className="k">{label}</div>
      <div>{left}</div>
      <div>{right}</div>
    </div>
  );
}

/** Trace 对比：逐字段比 status / stepCount / 阶段分布与每一步，两列复用步骤卡片。 */
export default function ComparePanel() {
  const [left, setLeft] = useState('');
  const [right, setRight] = useState('');
  const [status, setStatus] = useState('待对比');
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ compare: CompareResult; a: AgentTrace; b: AgentTrace } | null>(null);

  function compare() {
    if (!left.trim() || !right.trim()) {
      setStatus('左右都要粘贴或上传一份 trace JSON');
      return;
    }
    try {
      const traceA = parseReplayTrace(left);
      const traceB = parseReplayTrace(right);
      setResult({ compare: compareTraces(traceA, traceB), a: traceA, b: traceB });
      setError('');
      setStatus(`已对比（A ${traceA.stepCount} 步 / B ${traceB.stepCount} 步）`);
    } catch (compareError) {
      // 校验失败只影响对比区，不清空运行结果与回放结果。
      setResult(null);
      setError(`对比失败：${messageOf(compareError)}`);
      setStatus(`对比失败：${messageOf(compareError)}`);
    }
  }

  return (
    <section id="section-compare">
      <h2>Trace 对比</h2>
      <div className="section-bar">
        <label>左右各放一份 trace JSON，点「对比」逐字段比 status / stepCount / 阶段分布与每一步</label>
        <div className="cmp-pair">
          <TraceInput id="a" label="左" value={left} onChange={setLeft} onStatus={setStatus} />
          <TraceInput id="b" label="右" value={right} onChange={setRight} onStatus={setStatus} />
        </div>
        <div className="row">
          <button type="button" onClick={compare}>
            对比
          </button>
          <span className="muted">{status}</span>
        </div>
      </div>
      {error ? (
        <div className="compare-card">
          <h3 className="err">对比失败</h3>
          <pre className="err">{error}</pre>
        </div>
      ) : null}
      {result ? (
        <div className="compare-card">
          <h3>
            {result.compare.diffCount === 0
              ? '对比结果：结构一致'
              : `对比结果：${result.compare.diffCount} 处逐步差异`}
          </h3>
          <div className="cmp-summary">
            <Row label="字段" left="A" right="B" diff={false} />
            <Row
              label="status"
              left={result.compare.status.a}
              right={result.compare.status.b}
              diff={!result.compare.status.same}
            />
            <Row
              label="stepCount"
              left={String(result.compare.stepCount.a)}
              right={String(result.compare.stepCount.b)}
              diff={!result.compare.stepCount.same}
            />
            <Row
              label="finalMessage"
              left={result.compare.finalMessage.a || '（空）'}
              right={result.compare.finalMessage.b || '（空）'}
              diff={!result.compare.finalMessage.same}
            />
            {result.compare.stages.map((stage) => (
              <Row
                key={stage.stage}
                label={`阶段 ${stage.stage}`}
                left={String(stage.a)}
                right={String(stage.b)}
                diff={stage.diff}
              />
            ))}
          </div>
          <h3>
            逐步对比（A：{result.a.stepCount} 步 / B：{result.b.stepCount} 步）
          </h3>
          {result.compare.rows.map((row) => (
            <div key={row.index}>
              {row.diff ? <div className="err">差异原因：{row.reasons.join('；')}</div> : null}
              <div className="cmp-pair">
                <div className={row.diff ? 'cmp-col diff' : 'cmp-col'}>
                  {row.a ? <StepCard step={row.a} /> : <div className="cmp-missing">（无）</div>}
                </div>
                <div className={row.diff ? 'cmp-col diff' : 'cmp-col'}>
                  {row.b ? <StepCard step={row.b} /> : <div className="cmp-missing">（无）</div>}
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : error ? null : (
        <EmptyState
          title="还没有对比结果"
          hint="左右各放一份 trace JSON 后点「对比」，逐字段比 status / stepCount / 阶段分布与每一步。"
        />
      )}
    </section>
  );
}
