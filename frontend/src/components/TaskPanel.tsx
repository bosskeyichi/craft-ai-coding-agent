import type { KeyboardEvent } from 'react';
import Toggle from './common/Toggle';

/** 任务输入：任务文本、SSE 开关、运行按钮与运行状态。Ctrl+Enter 等同点「运行」。 */
export default function TaskPanel({
  task,
  onTaskChange,
  streaming,
  onStreamingChange,
  status,
  running,
  onRun,
}: {
  task: string;
  onTaskChange: (value: string) => void;
  streaming: boolean;
  onStreamingChange: (value: boolean) => void;
  status: string;
  running: boolean;
  onRun: () => void;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!running) onRun();
    }
  }

  return (
    <section id="section-task">
      <h2>任务输入</h2>
      <div className="section-bar">
        <label htmlFor="task">任务描述</label>
        <textarea
          id="task"
          value={task}
          onChange={(event) => onTaskChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="例如：把 hello 改成 hi 并运行验证"
        />
        <div className="row">
          <button id="run" type="button" className="primary" onClick={onRun} disabled={running}>
            运行
          </button>
          <Toggle id="sse" checked={streaming} onChange={onStreamingChange}>
            实时流式（SSE）
          </Toggle>
          <span className="muted">{status}</span>
        </div>
      </div>
    </section>
  );
}
