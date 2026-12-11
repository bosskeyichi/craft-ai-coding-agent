import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  listCheckpoints,
  undoCheckpoints,
  type CheckpointRecordView,
  type UndoFileView,
} from '../api/client';

/**
 * 「撤销本次改动」入口（实测：Agent 改错了无法回退）。
 *
 * 只做一件事：把本轮运行留下的文件快照回滚，并把真实结果（恢复了哪些文件、
 * 行数怎么变）如实展示。不自造成功：接口报错就把错误码原样显示出来。
 */
export interface UndoChangePanelProps {
  /** 指定只撤销这一轮（runId）；缺省撤销最近一批。 */
  runId?: string;
  /** 多工作区：相对工作区的目录。 */
  root?: string;
  /** 撤销成功后的回调，供外层刷新文件树/编辑器。 */
  onUndone?: (files: UndoFileView[]) => void;
  /** 统一提示出口（App 的 toast）。 */
  onNotice?: (message: string) => void;
}

/** 一句话描述单条快照：工具 + 路径 + 行数变化。 */
function describe(row: CheckpointRecordView): string {
  const delta = row.linesAfter - row.linesBefore;
  const sign = delta === 0 ? '±0' : delta > 0 ? '+' + delta : String(delta);
  return row.tool + ' ' + row.path + '（' + row.linesBefore + ' → ' + row.linesAfter + ' 行，' + sign + '）';
}

export default function UndoChangePanel({ runId, root, onUndone, onNotice }: UndoChangePanelProps) {
  const [pending, setPending] = useState<CheckpointRecordView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const listed = await listCheckpoints(root);
      setPending(listed.checkpoints);
    } catch (error) {
      // 未启用快照（404 CHECKPOINT_DISABLED）不当作错误：安静隐藏入口。
      if (error instanceof ApiError && error.code === 'CHECKPOINT_DISABLED') {
        setPending([]);
        return;
      }
      if (error instanceof ApiError && error.code === 'CHECKPOINT_NOT_FOUND') {
        setPending([]);
        return;
      }
      setPending([]);
      setMessage({ tone: 'err', text: error instanceof ApiError ? error.code + '：' + error.message : String(error) });
    }
  }, [root]);

  useEffect(() => {
    void refresh();
  }, [refresh, runId]);

  const undo = useCallback(async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await undoCheckpoints({ ...(runId === undefined ? {} : { runId }), ...(root === undefined ? {} : { root }) });
      const summary = result.files
        .map((file) => file.path + '（' + file.linesAfter + ' → ' + file.linesNow + ' 行）')
        .join('、');
      setMessage({ tone: 'ok', text: '已恢复 ' + result.files.length + ' 个文件：' + summary });
      onNotice?.('已撤销改动：' + result.files.length + ' 个文件');
      onUndone?.(result.files);
      await refresh();
    } catch (error) {
      if (error instanceof ApiError) {
        setMessage({ tone: 'err', text: error.code + '：' + error.message });
      } else {
        setMessage({ tone: 'err', text: String(error) });
      }
    } finally {
      setBusy(false);
    }
  }, [onNotice, onUndone, refresh, root, runId]);

  // 没有待撤销记录时不占位（未启用快照的工作区不显示空壳）。
  if (pending !== null && pending.length === 0 && message === null) return null;

  const count = pending?.length ?? 0;
  const preview = (pending ?? []).slice(0, 3).map(describe);

  return (
    <div className="undo-panel">
      <div className="undo-head">
        <h3>撤销本次改动</h3>
        <span className="muted">{count > 0 ? count + ' 处改动可回滚' : '正在读取快照'}</span>
      </div>
      {preview.length > 0 ? (
        <ul className="undo-list">
          {preview.map((line) => (
            <li key={line}>{line}</li>
          ))}
          {count > preview.length ? <li className="muted">还有 {count - preview.length} 处…</li> : null}
        </ul>
      ) : null}
      <div className="row">
        <button type="button" onClick={() => void undo()} disabled={busy || count === 0}>
          {busy ? '正在撤销…' : '撤销本次改动'}
        </button>
        <button type="button" onClick={() => void refresh()} disabled={busy}>
          刷新快照
        </button>
      </div>
      {message ? <p className={message.tone === 'ok' ? 'ok' : 'err'}>{message.text}</p> : null}
    </div>
  );
}
