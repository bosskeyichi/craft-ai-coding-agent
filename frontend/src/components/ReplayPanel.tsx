import { useState } from 'react';
import type { AgentTrace } from '../lib/trace';
import { parseReplayTrace } from '../lib/trace';
import { verificationFromTrace } from '../lib/format';
import { messageOf } from '../lib/error';
import EmptyState from './common/EmptyState';
import { TraceSummary } from './RunResult';

/** Trace 回放：本地解析并校验，渲染路径与运行结果完全一致。 */
export default function ReplayPanel({ onDownload, onTrace }: { onDownload: (trace: AgentTrace) => void; onTrace?: (trace: AgentTrace | null) => void }) {
  const [raw, setRaw] = useState('');
  const [trace, setTrace] = useState<AgentTrace | null>(null);
  const [status, setStatus] = useState('待回放');
  const [error, setError] = useState('');

  function replay() {
    const trimmed = raw.trim();
    if (!trimmed) {
      setStatus('请先粘贴或上传 trace JSON');
      return;
    }
    try {
      const parsed = parseReplayTrace(trimmed);
      setTrace(parsed);
      onTrace?.(parsed);
      setError('');
      setStatus(`已回放 ${parsed.stepCount} 步`);
    } catch (replayError) {
      // 非法输入只在回放区报错，不清空已经拿到的运行结果。
      setTrace(null);
      onTrace?.(null);
      setError(`回放失败：${messageOf(replayError)}`);
      setStatus(`回放失败：${messageOf(replayError)}`);
    }
  }

  return (
    <section id="section-replay">
      <h2>Trace 回放</h2>
      <div className="section-bar">
        <label htmlFor="replay-json">trace JSON（粘贴，或选择本地 .json 文件读入）</label>
        <textarea
          id="replay-json"
          className="mono"
          value={raw}
          placeholder="粘贴 --trace 落盘的 trace.json，或点下方文件框选择本地 .json；回放只在浏览器内渲染，不上传服务端"
          onChange={(event) => setRaw(event.target.value)}
        />
        <div className="row">
          <input
            id="replay-file"
            type="file"
            accept=".json,application/json"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              const reader = new FileReader();
              reader.onload = () => {
                setRaw(String(reader.result ?? ''));
                setStatus(`已读取 ${file.name}，点「回放」渲染`);
              };
              reader.onerror = () => setStatus(`读取文件失败：${reader.error?.message ?? '未知原因'}`);
              reader.readAsText(file);
            }}
          />
          <button type="button" onClick={replay}>
            回放
          </button>
          <span className="muted">{status}</span>
        </div>
      </div>
      {error ? (
        <div className="replay-card">
          <h3 className="err">回放失败</h3>
          <pre className="err">{error}</pre>
        </div>
      ) : null}
      {trace ? (
        <div className="replay-card">
          <TraceSummary
            title="回放结果"
            trace={trace}
            verification={verificationFromTrace(trace)}
            onDownload={onDownload}
          />
        </div>
      ) : error ? null : (
        <EmptyState
          title="还没有可回放的 trace"
          hint="粘贴 --trace 落盘的 trace.json，或选择本地 .json 文件，点「回放」在浏览器内渲染。"
        />
      )}
    </section>
  );
}
