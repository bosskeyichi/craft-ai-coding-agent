import { useState } from 'react';
import type { HostEvent } from '../lib/hostEvents';
import { hostEventBad, hostEventSummary, parseHostEvents } from '../lib/hostEvents';
import { messageOf } from '../lib/error';

/** 读入本地 .json：只在浏览器内解析，不上传服务端。 */
function readLocalFile(file: File, onText: (text: string) => void, onError: (message: string) => void) {
  const reader = new FileReader();
  reader.onload = () => onText(String(reader.result ?? ''));
  reader.onerror = () => onError(`读取文件失败：${reader.error?.message ?? '未知原因'}`);
  reader.readAsText(file);
}

/** 宿主事件调试：粘贴或读入 HostEvent 数组，逐条校验并高亮失败事件。 */
export default function HostEventsPanel() {
  const [raw, setRaw] = useState('');
  const [events, setEvents] = useState<HostEvent[] | null>(null);
  const [status, setStatus] = useState('待解析');
  const [bad, setBad] = useState(false);
  const [error, setError] = useState('');

  function render() {
    const trimmed = raw.trim();
    if (!trimmed) {
      setStatus('请先粘贴或上传 HostEvent 数组');
      return;
    }
    try {
      const parsed = parseHostEvents(trimmed);
      setEvents(parsed);
      setError('');
      const failed = parsed.filter(hostEventBad).length;
      setStatus(`共 ${parsed.length} 条事件${failed > 0 ? `，其中 ${failed} 条异常` : ''}`);
      setBad(failed > 0);
    } catch (parseError) {
      // 只影响调试区，不清空运行结果 / 回放 / 对比。
      setEvents(null);
      setError(`事件解析失败：${messageOf(parseError)}`);
      setStatus(`解析失败：${messageOf(parseError)}`);
      setBad(true);
    }
  }

  return (
    <section id="section-host">
      <h2>宿主事件调试</h2>
      <div className="section-bar">
        <label htmlFor="host-events-json">
          HostEvent 数组（粘贴宿主 subscribeEvents 收集到的事件，或选择本地 .json；只在浏览器内解析，不上传）
        </label>
        <textarea
          id="host-events-json"
          className="mono"
          value={raw}
          placeholder='例如：[{"type":"task_start","sessionId":"s1","turn":1,"task":"读文件","maxSteps":20,"tools":["read"]},{"type":"task_done","sessionId":"s1","turn":1,"result":{"status":"completed","steps":[]}}]'
          onChange={(event) => setRaw(event.target.value)}
        />
        <div className="row">
          <input
            id="host-events-file"
            type="file"
            accept=".json,application/json"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              readLocalFile(
                file,
                (content) => {
                  setRaw(content);
                  setStatus(`已读取 ${file.name}，点「解析事件」渲染`);
                  setBad(false);
                },
                (message) => {
                  setStatus(message);
                  setBad(true);
                },
              );
            }}
          />
          <button type="button" onClick={render}>
            解析事件
          </button>
          <span className={bad ? 'err' : 'muted'}>{status}</span>
        </div>
      </div>
      <div className="host-events-table">
        {error ? <div className="err">{error}</div> : null}
        {events ? (
          events.length === 0 ? (
            <div className="muted">（没有事件）</div>
          ) : (
            <table className="evt-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>类型</th>
                  <th>轮次</th>
                  <th>摘要</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event, index) => (
                  <tr key={index} className={hostEventBad(event) ? 'bad' : undefined}>
                    <td className="idx">{index + 1}</td>
                    <td className="kind">{event.type}</td>
                    <td className="turn">{event.turn ?? '—'}</td>
                    <td>{hostEventSummary(event)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : null}
      </div>
    </section>
  );
}
