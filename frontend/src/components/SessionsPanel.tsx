import { useEffect, useMemo, useState } from 'react';
import type { SessionRecordView, SessionSummary } from '../api/client';
import { deleteSession, readSession } from '../api/client';
import { searchSessions } from '../lib/sessionSearch';
import { statusClass, statusKind } from '../lib/statusKind';
import EmptyState from './common/EmptyState';
import Popconfirm from './common/Popconfirm';
import Skeleton from './common/Skeleton';

interface Props {
  hostSessions: { id: string; turns: number; running: boolean }[];
  hostCurrent: string | null;
  hostStatus: string;
  hostBad: boolean;
  diskSessions: SessionSummary[];
  diskStatus: string;
  diskBad: boolean;
  onSelectHost: (id: string) => void;
  onNewHost: () => void;
  onCloseHost: () => void;
  onRefreshDisk: () => void;
  onDiskChanged: () => void;
}

/** 会话历史：上半是宿主内存会话，下半是 .sessions/ 里的磁盘会话文件，两套语义分开显示。 */
export default function SessionsPanel(props: Props) {
  const [detail, setDetail] = useState<SessionRecordView | null>(null);
  const [detailName, setDetailName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 磁盘会话列表的加载态：首载未返回或点「刷新」后尚未回结果时为 true，用卡片骨架占位。
  const [diskLoading, setDiskLoading] = useState(props.diskStatus === '未加载');
  // 搜索只过滤磁盘会话列表（宿主会话是下拉选择器，过滤会破坏当前选中项）。
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => searchSessions(props.diskSessions, query), [props.diskSessions, query]);
  const searching = query.trim() !== '';

  // diskStatus 变化即代表这一次刷新落地（成功或失败），收起骨架换真实列表/错误。
  useEffect(() => {
    setDiskLoading(false);
  }, [props.diskStatus]);

  async function view(name: string) {
    setBusy(true);
    try {
      const data = await readSession(name);
      setDetail(data.session);
      setDetailName(name);
      props.onDiskChanged();
    } catch (error) {
      setDetail(null);
      setDetailName(null);
      props.onDiskChanged();
      setBusy(false);
      return;
    }
    setBusy(false);
  }

  async function remove(name: string) {
    // 二次确认由 Popconfirm 浮层负责：只有点「删除」才会走到这里，取消不发请求。
    setBusy(true);
    try {
      await deleteSession(name);
      setDetail(null);
      setDetailName(null);
      props.onDiskChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="section-sessions">
      <h2>会话历史</h2>
      <div className="section-bar">
        <label>
          多会话工作台：每个会话各自保存任务输入、运行结果与终端输出；下方另列 .sessions/ 里的磁盘会话文件
        </label>
        <div className="row">
          <label className="sr-only" htmlFor="host-session-select">
            当前会话
          </label>
          <select
            id="host-session-select"
            className="host-select"
            value={props.hostCurrent ?? ''}
            onChange={(event) => props.onSelectHost(event.target.value)}
          >
            {props.hostSessions.length === 0 ? <option value="">（没有打开的会话）</option> : null}
            {props.hostSessions.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id}（{item.turns} 轮{item.running ? '，运行中' : ''}）
              </option>
            ))}
          </select>
          <button type="button" onClick={props.onNewHost}>
            新建会话
          </button>
          <Popconfirm title={`关闭会话 ${props.hostCurrent ?? ''}？任务与终端上下文一并丢弃。`} onConfirm={props.onCloseHost}>
            <button type="button" disabled={!props.hostCurrent}>
              关闭会话
            </button>
          </Popconfirm>
          <span className={props.hostBad ? 'err' : 'muted'}>{props.hostStatus}</span>
        </div>
      </div>
      <div className="section-bar">
        <label>磁盘会话文件（.sessions/）：查看每轮记录或删除文件，与上面的内存会话不是同一套</label>
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setDiskLoading(true);
              props.onRefreshDisk();
            }}
            disabled={diskLoading}
          >
            刷新
          </button>
          <span className={props.diskBad ? 'err' : 'muted'}>{props.diskStatus}</span>
        </div>
        <div className="row sess-search-row">
          <label className="sr-only" htmlFor="sessions-search">
            搜索会话
          </label>
          <input
            id="sessions-search"
            type="text"
            className="sess-search"
            placeholder="搜索会话名或最近任务…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {searching ? (
            <>
              <span className="muted">
                {filtered.length} / {props.diskSessions.length}
              </span>
              <button type="button" onClick={() => setQuery('')}>
                清空
              </button>
            </>
          ) : null}
        </div>
      </div>
      <div className="sessions-list">
        {diskLoading ? (
          /* S16：磁盘会话尚未返回（首载或刷新中）时用卡片骨架占位，与 .sess 同形态。 */
          <Skeleton variant="sessions" />
        ) : props.diskSessions.length === 0 ? (
          <div className="muted">暂无会话（用 CLI --interactive --session 落盘后会出现在这里）</div>
        ) : filtered.length === 0 ? (
          <EmptyState
            title="没有匹配的会话"
            hint="换个关键词，或清空搜索框查看全部会话。"
            action={
              <button type="button" onClick={() => setQuery('')}>
                清空搜索
              </button>
            }
          />
        ) : (
          filtered.map((summary) => (
            <div className="sess" key={summary.name}>
              <h4>{summary.name}</h4>
              {summary.error ? (
                <div className="meta err">解析失败：{summary.error}</div>
              ) : (
                <div className="meta">
                  {summary.turnCount} 轮 · 更新于 {summary.updatedAt}
                  {summary.lastTask ? ` · 最近：${summary.lastTask}` : ''}
                </div>
              )}
              <div className="row">
                <button type="button" onClick={() => void view(summary.name)} disabled={busy}>
                  查看
                </button>
                <Popconfirm title={`删除会话 ${summary.name}？`} onConfirm={() => void remove(summary.name)}>
                  <button type="button" className="danger" disabled={busy}>
                    删除
                  </button>
                </Popconfirm>
              </div>
            </div>
          ))
        )}
      </div>
      <div className="sessions-detail">
        {detail ? (
          <>
            <h3>会话 #{detailName}</h3>
            <div className="muted">
              创建：{detail.createdAt}；更新：{detail.updatedAt}
            </div>
            <div className="muted">共 {detail.turns.length} 轮</div>
            {detail.turns.map((turn) => (
              // S13：轮次状态按枚举着色，服务端新增的故障态无需再改判定。
              <div className={'turn' + statusClass(statusKind(turn.status))} key={turn.index}>
                <h4>
                  #{turn.index} {turn.status}
                  <span className="badge">{turn.steps} 步</span>
                </h4>
                <pre>
                  任务：{turn.task}
                  {'\n'}
                  消息：{turn.message}
                </pre>
                <div className="muted">结束于 {turn.finishedAt}</div>
              </div>
            ))}
            {detail.turns.length === 0 ? <div className="muted">（该会话还没有任何轮次）</div> : null}
          </>
        ) : null}
      </div>
    </section>
  );
}
