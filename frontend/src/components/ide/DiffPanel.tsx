/**
 * 写盘补丁预览（DiffPanel）：铁律3 的人眼闸门——先看补丁，再决定是否落盘。
 *
 * 三条真实语义都落在这里：
 * - 补丁按行渲染：@@ hunk 头灰、新增行带 +、删除行带 -，上下文行只淡显；
 * - 头部给出一句话摘要（新建/修改哪个文件、+N / -M 行、行数变化）；
 * - 确认与拒绝是两个独立回调，组件自己不调接口、不写文件，由上层接线。
 *
 * 只读组件：props 进、回调出；补丁文本直接来自后端 preview，前端不重算差异。
 */
import '../../styles/ide.css';
import './diff.css';
import { diffStat, parsePatchRows } from './diffRows';
import type { WriteDiffPreview } from './diffRows';

export type { DiffRow, DiffRowKind, WriteDiffPreview } from './diffRows';

export interface DiffPanelProps {
  preview: WriteDiffPreview;
  /** 提供时渲染「确认落盘」，否则只做展示（审批卡自带按钮时用这一档）。 */
  onConfirm?: () => void;
  /** 提供时渲染「拒绝」。 */
  onReject?: () => void;
  /** 补丁行数上限，默认 200；超出折叠并提示完整补丁在后端。 */
  maxRows?: number;
  title?: string;
  className?: string;
}

export function DiffPanel(props: DiffPanelProps) {
  const { preview, onConfirm, onReject, className } = props;
  const title = props.title ?? '落盘前预览';
  const maxRows = props.maxRows ?? 200;
  const rows = parsePatchRows(preview.patch);
  const shown = rows.slice(0, maxRows);
  const hidden = rows.length - shown.length;
  const hasActions = Boolean(onConfirm || onReject);

  return (
    <section className={'ide-diff' + (className ? ' ' + className : '')} aria-label={title}>
      <header className="ide-diff-head">
        <span className="ide-diff-title">{title}</span>
        <span className={'ide-diff-kind ' + preview.kind}>{preview.kind === 'create' ? '新建' : '修改'}</span>
        <code className="ide-diff-path">{preview.path}</code>
      </header>
      <p className="ide-diff-summary">{preview.summary || diffStat(preview)}</p>
      <p className="ide-diff-stat">
        {diffStat(preview)}
        {preview.beforeTruncated || preview.afterTruncated ? '；全文较长，已截断显示' : ''}
        {preview.eol === 'crlf' ? '；CRLF' : '；LF'}
      </p>
      <ol className="ide-diff-body">
        {shown.length === 0 ? (
          <li className="ide-diff-row context">（补丁为空：内容没有变化）</li>
        ) : (
          shown.map((row, index) => (
            <li key={index} className={'ide-diff-row ' + row.kind}>
              <span className="ide-diff-gutter">{row.label}</span>
              <code className="ide-diff-text">{row.text}</code>
            </li>
          ))
        )}
      </ol>
      {hidden > 0 ? (
        <p className="ide-diff-more">还有 {hidden} 行未展开：确认前请在后端 preview 里核对完整补丁。</p>
      ) : null}
      {preview.patchTruncated ? (
        <p className="ide-diff-more">后端已截断补丁（共 {preview.patchLines} 行），完整内容以 diff 为准。</p>
      ) : null}
      {hasActions ? (
        <div className="ide-diff-actions">
          <button type="button" className="ide-btn primary" onClick={onConfirm}>
            确认落盘
          </button>
          <button type="button" className="ide-btn" onClick={onReject}>
            拒绝
          </button>
        </div>
      ) : null}
    </section>
  );
}
