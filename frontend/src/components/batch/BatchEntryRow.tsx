/**
 * 批量编辑的一行条目：路径 + 原文 + 新文。
 *
 * 只渲染输入控件与自检徽标，判定全部来自 lib/batchUi 的 buildEntryViews，
 * 本文件不做第二套规则，也不碰文件系统。
 */
import { BATCH_CHECK_STATUS } from "../../lib/batchUi";
import type { BatchEntryInput, BatchEntryView } from "../../lib/batchUi";

export interface BatchEntryRowProps {
  view: BatchEntryView;
  /** 提交中禁止编辑，避免改一批正在提交的条目。 */
  busy: boolean;
  /** 结果回来时高亮出错行 / 定位行。 */
  highlighted: boolean;
  onChange: (id: string, patch: Partial<BatchEntryInput>) => void;
  onRemove: (id: string) => void;
}

export function BatchEntryRow({ view, busy, highlighted, onChange, onRemove }: BatchEntryRowProps) {
  const status = BATCH_CHECK_STATUS[view.status];
  const isEdit = view.kind === "edit";
  const meta = [
    "#" + String(view.index + 1),
    view.samePathCount > 1 ? "同文件第 " + String(view.samePathCount) + " 步" : "单文件",
    String(view.bytes) + " 字符",
  ].join(" · ");
  return (
    <li className={"wb-batch-row" + (highlighted ? " is-hot" : "")} data-status={view.status}>
      <div className="wb-batch-row-head">
        <span className="wb-batch-idx">{String(view.index + 1).padStart(2, "0")}</span>
        <div className="wb-batch-kind" role="group" aria-label="操作类型">
          <button
            type="button"
            className={isEdit ? "is-on" : ""}
            aria-pressed={isEdit}
            disabled={busy}
            onClick={() => onChange(view.id, { kind: "edit" })}
          >
            edit
          </button>
          <button
            type="button"
            className={isEdit ? "" : "is-on"}
            aria-pressed={!isEdit}
            disabled={busy}
            onClick={() => onChange(view.id, { kind: "write" })}
          >
            write
          </button>
        </div>
        <input
          type="text"
          className="wb-batch-path"
          value={view.path}
          spellCheck={false}
          disabled={busy}
          placeholder="工作区相对路径，例如 src/app.ts"
          aria-label={"第 " + String(view.index + 1) + " 行路径"}
          onChange={(event) => onChange(view.id, { path: event.target.value })}
        />
        <span className={"wb-batch-tag wb-batch-tag-" + view.status} title={status.hint}>
          {status.label}
        </span>
        <span className="wb-batch-row-meta">{meta}</span>
        <button
          type="button"
          className="wb-batch-del"
          disabled={busy}
          onClick={() => onRemove(view.id)}
          aria-label={"删除第 " + String(view.index + 1) + " 行"}
        >
          删除
        </button>
      </div>
      <div className={isEdit ? "wb-batch-pair" : "wb-batch-single"}>
        {isEdit ? (
          <label className="wb-batch-field">
            <span>原文（逐字来自最近一次 read）</span>
            <textarea
              className="wb-batch-text"
              value={view.old}
              spellCheck={false}
              disabled={busy}
              placeholder="粘贴被替换的原文，含缩进与空行"
              onChange={(event) => onChange(view.id, { old: event.target.value })}
            />
          </label>
        ) : null}
        <label className="wb-batch-field">
          <span>{isEdit ? "新文" : "文件内容（write 只新建）"}</span>
          <textarea
            className="wb-batch-text"
            value={view.next}
            spellCheck={false}
            disabled={busy}
            placeholder={isEdit ? "替换后的文本" : "新文件的完整内容"}
            onChange={(event) => onChange(view.id, { next: event.target.value })}
          />
        </label>
      </div>
      {isEdit ? (
        <label className="wb-batch-all">
          <input
            type="checkbox"
            checked={view.replaceAll}
            disabled={busy}
            onChange={(event) => onChange(view.id, { replaceAll: event.target.checked })}
          />
          原文命中多处时全部替换（replace_all）
        </label>
      ) : null}
      {view.status === "ready" ? null : <p className="wb-batch-hint">{status.hint}</p>}
    </li>
  );
}
