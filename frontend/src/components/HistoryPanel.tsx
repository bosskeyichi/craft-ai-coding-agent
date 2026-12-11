import { useCallback, useMemo, useState } from 'react';
import type { AgentTrace } from '../lib/trace';
import { loadUiSnapshot } from '../lib/localCache';
import {
  collectTaskHistory,
  copyText,
  downloadTraceFile,
  filterHistory,
  historyFileName,
  traceToJson,
} from '../lib/history';
import type { TaskHistoryEntry } from '../lib/history';
import EmptyState from './common/EmptyState';
import { useToast } from './common/Toast';

/** 集成入口：workspace 侧只需 `<HistoryPanel />`，需要复用已有通道时按需注入下面两个可选回调。 */
export interface HistoryPanelProps {
  /** 复用外层已有的下载通道（App 的 downloadTrace 固定文件名 trace.json）；不传则组件自建 Blob 下载。 */
  onDownload?: (trace: AgentTrace) => void;
  /** 复制 / 下载结果反馈；不传则用全局 Toast（main.tsx 的 ToastProvider）。 */
  notify?: (text: string, kind?: 'info' | 'ok' | 'error') => void;
  /**
   * 当前工作区绝对路径：历史面板只读该工作区的快照。
   * 不传则退回全局键（兼容旧调用点），但那样会把别的工作区的任务记录也列出来。
   */
  scopeRoot?: string;
}

interface Loaded {
  entries: TaskHistoryEntry[];
  savedAt: string;
  loadedAt: string;
}

/** 只读本地缓存快照，不触发任何请求；localStorage 不可用时自然退化为空列表。 */
function readHistory(scopeRoot?: string): Loaded {
  // 按工作区读：历史面板不该显示别的工作区的任务记录。
  const snapshot = loadUiSnapshot(scopeRoot);
  return {
    entries: collectTaskHistory(snapshot),
    savedAt: typeof snapshot?.savedAt === 'string' ? snapshot.savedAt : '',
    loadedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
  };
}

function toolLine(trace: AgentTrace): string {
  const byTool = trace.summary?.byTool ?? {};
  return Object.keys(byTool).map((name) => `${name}×${byTool[name]}`).join(' ／ ');
}

/**
 * 任务历史：把本地缓存里各会话最近一次任务按 .sess 卡形态列出，
 * trace 分享提供「复制 JSON 到剪贴板」与「下载 JSON」双通道，两条通道用同一份序列化文本。
 */
export default function HistoryPanel({ onDownload, notify, scopeRoot }: HistoryPanelProps) {
  const toast = useToast();
  const say = useCallback(
    (text: string, kind: 'info' | 'ok' | 'error' = 'info') => {
      if (notify) notify(text, kind);
      else toast(text, kind);
    },
    [notify, toast],
  );

  const [loaded, setLoaded] = useState<Loaded>(readHistory);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);

  const filtered = useMemo(() => filterHistory(loaded.entries, query), [loaded.entries, query]);
  const searching = query.trim() !== '';
  const withTrace = filtered.filter((entry) => entry.trace !== null).length;

  function refresh() {
    const next = readHistory(scopeRoot);
    setLoaded(next);
    setExpanded(null);
    say(`已读取本地缓存：${next.entries.length} 条任务`, 'ok');
  }

  async function share(entry: TaskHistoryEntry) {
    if (!entry.trace) {
      say('该条没有 trace 数据，先到「运行」视图跑一次任务再回来', 'error');
      return;
    }
    const copied = await copyText(traceToJson(entry.trace));
    if (copied) {
      say(`已复制 ${entry.trace.stepCount} 步 trace JSON（${entry.sessionId}）`, 'ok');
      return;
    }
    say('复制失败：浏览器未授予剪贴板权限，改用「下载 JSON」保存', 'error');
  }

  function save(entry: TaskHistoryEntry) {
    if (!entry.trace) {
      say('该条没有 trace 数据，先到「运行」视图跑一次任务再回来', 'error');
      return;
    }
    if (onDownload) {
      onDownload(entry.trace);
      say('已交接工作台下载通道，文件名 trace.json', 'ok');
      return;
    }
    const name = historyFileName(entry);
    downloadTraceFile(entry.trace, name);
    say(`已开始下载 ${name}`, 'ok');
  }

  return (
    <section id="section-history">
      <h2>任务历史</h2>
      <div className="section-bar">
        <label>
          最近任务来自浏览器本地缓存（每个工作区最多保留 8 个会话，刷新后仍在）；trace 分享的复制与下载是同一份 JSON。
        </label>
        <div className="row">
          <button type="button" onClick={refresh}>
            刷新
          </button>
          <span className="muted">
            {loaded.entries.length} 条 · 有 trace {loaded.entries.filter((entry) => entry.trace).length} 条 · 读取于 {loaded.loadedAt}
          </span>
        </div>
        <div className="row sess-search-row">
          <label className="sr-only" htmlFor="history-search">
            搜索任务历史
          </label>
          <input
            id="history-search"
            type="text"
            className="sess-search"
            placeholder="搜索任务文本或会话名…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {searching ? (
            <>
              <span className="muted">
                {filtered.length} / {loaded.entries.length}
              </span>
              <button type="button" onClick={() => setQuery('')}>
                清空
              </button>
            </>
          ) : null}
        </div>
      </div>
      <div className="sessions-list">
        {loaded.entries.length === 0 ? (
          <EmptyState
            title="本地缓存里还没有任务历史"
            hint="到「运行」视图跑一次任务，结果会写入本地缓存，回到这里即可查看并分享 trace。"
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            title="没有匹配的任务"
            hint="换个关键词，或清空搜索框查看全部历史。"
            action={
              <button type="button" onClick={() => setQuery('')}>
                清空搜索
              </button>
            }
          />
        ) : (
          filtered.map((entry) => {
            const open = expanded === entry.sessionId;
            return (
              <div className="sess" key={entry.sessionId}>
                <h4>{entry.task === '' ? `（未命名任务）${entry.sessionId}` : entry.task}</h4>
                <div className="meta">
                  会话 {entry.sessionId} · {entry.stepCount} 步 · 失败 {entry.failedSteps} 步 · exit{' '}
                  {entry.exitCode === null ? '—' : entry.exitCode} · root {entry.workspaceRoot}
                </div>
                <div className="meta">
                  {entry.trace ? `trace ${entry.trace.status} · ${entry.trace.stepCount} 步` : '该条没有 trace（只有任务草稿）'}
                  {entry.savedAt ? ` · 缓存于 ${entry.savedAt}` : ''}
                  {entry.runStatus ? ` · 状态 ${entry.runStatus}` : ''}
                </div>
                <div className="row">
                  <button type="button" onClick={() => void share(entry)} disabled={!entry.trace}>
                    复制 JSON
                  </button>
                  <button type="button" onClick={() => save(entry)} disabled={!entry.trace}>
                    下载 JSON
                  </button>
                  <button type="button" onClick={() => setExpanded(open ? null : entry.sessionId)}>
                    {open ? '收起' : '展开'}
                  </button>
                </div>
                {open ? (
                  <>
                    <div className="muted">任务全文：{entry.task === '' ? '（空）' : entry.task}</div>
                    <div className="muted">
                      工具分布：{entry.trace ? toolLine(entry.trace) || '（无工具调用）' : '（没有 trace）'}
                    </div>
                    {entry.trace?.finalMessage ? <pre>{entry.trace.finalMessage}</pre> : null}
                  </>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      <div className="muted">
        {searching ? `命中 ${filtered.length} 条，其中可分享 ${withTrace} 条。` : '复制与下载内容逐字一致，便于同事在「回放」视图核对同一份 trace。'}
      </div>
    </section>
  );
}
