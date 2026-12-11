/**
 * 多文件批量编辑事务面板（对标 VS Code / Linear 的多文件改动单元）。
 *
 * 只读 UI + 回调：面板自己绝不写文件、不发请求。
 * 条目折成内核 BatchEditOp[] 后交给 onSubmit，结果（BatchEditResult）由调用方回传，
 * 面板只负责把 precheck / apply / rollback 三个阶段的状态语义讲清楚。
 */
import { useCallback, useMemo, useState } from "react";
import {
  BATCH_EMPTY_HINT,
  BATCH_PHASE_INFO,
  BATCH_STATUS_INFO,
  blockedHint,
  buildEntryViews,
  buildResultRows,
  describeOutcome,
  summarizeBatch,
  toBatchOps,
} from "../../lib/batchUi";
import type { BatchEntryInput, BatchOp, BatchPhase, BatchResultLike, BatchStatus } from "../../lib/batchUi";
import { BatchEntryRow } from "./BatchEntryRow";
import "./batch.css";

export interface BatchEditPanelProps {
  /** 初始条目；不传时给一条 edit + 一条 write 的示例，首屏就能读出条目形状。 */
  initialEntries?: BatchEntryInput[];
  /** 提交回调：面板把整批 ops 交出去，写文件的事由调用方决定。 */
  onSubmit: (ops: BatchOp[]) => Promise<BatchResultLike | void> | void;
  /** 可选预检回调（只读）；不传时点「预检」只跑前端自检。 */
  onPrecheck?: (ops: BatchOp[]) => Promise<BatchResultLike | void> | void;
  /** 外部禁用（例如工作区未打开）。 */
  disabled?: boolean;
  className?: string;
}

/** 阶段条的格子：三段事务语义，rollback 与 apply 同格两态。 */
const PHASES: { key: BatchPhase; title: string }[] = [
  { key: "precheck", title: "预检" },
  { key: "rollback", title: "执行 / 回滚" },
  { key: "done", title: "提交" },
];

function phaseClass(current: BatchStatus, phase: BatchPhase): string {
  const base = "wb-batch-phase";
  if (current === "idle") return base;
  if (phase === "precheck") {
    if (current === "precheck") return base + " is-now";
    if (current === "failed") return base + " is-fail";
    return base + " is-pass";
  }
  if (phase === "rollback") {
    if (current === "apply") return base + " is-now";
    if (current === "rollback") return base + " is-fail";
    if (current === "done") return base + " is-pass";
    return base;
  }
  if (current === "done") return base + " is-pass";
  return base;
}

let seed = 0;
function nextId(): string {
  seed += 1;
  return "batch-" + String(seed);
}

function emptyEntry(kind: BatchEntryInput["kind"], path: string): BatchEntryInput {
  return { id: nextId(), kind, path, old: "", next: "", replaceAll: false };
}

/** 首屏示例：一条 edit（改样式令牌）+ 一条 write（新建说明），覆盖两种操作形状。 */
function defaultEntries(): BatchEntryInput[] {
  return [
    {
      id: nextId(),
      kind: "edit",
      path: "frontend/src/styles/app.css",
      old: "gap: 8px;",
      next: "gap: var(--space-3);",
      replaceAll: false,
    },
    {
      id: nextId(),
      kind: "write",
      path: "docs/batch-demo.md",
      old: "",
      next: "# 批量编辑示例",
      replaceAll: false,
    },
  ];
}

export function BatchEditPanel({
  initialEntries,
  onSubmit,
  onPrecheck,
  disabled = false,
  className,
}: BatchEditPanelProps) {
  const [entries, setEntries] = useState<BatchEntryInput[]>(() => initialEntries ?? defaultEntries());
  const [status, setStatus] = useState<BatchStatus>("idle");
  const [result, setResult] = useState<BatchResultLike | null>(null);
  const [notice, setNotice] = useState<string>("");

  const views = useMemo(() => buildEntryViews(entries), [entries]);
  const summary = useMemo(() => summarizeBatch(views), [views]);
  const rows = useMemo(() => buildResultRows(views, result), [views, result]);
  const outcome = useMemo(() => describeOutcome(result, status), [result, status]);

  const busy = disabled || status === "precheck" || status === "apply";

  /** 改条目即作废旧结果：上一次事务的 applied / rolledBack 不再对应当前输入。 */
  const touch = useCallback(() => {
    setResult(null);
    setStatus("idle");
    setNotice("");
  }, []);

  const onChange = useCallback(
    (id: string, patch: Partial<BatchEntryInput>) => {
      setEntries((prev) => prev.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));
      touch();
    },
    [touch],
  );

  const onRemove = useCallback(
    (id: string) => {
      setEntries((prev) => prev.filter((entry) => entry.id !== id));
      touch();
    },
    [touch],
  );

  const addEntry = useCallback(
    (kind: BatchEntryInput["kind"]) => {
      setEntries((prev) => [...prev, emptyEntry(kind, "")]);
      touch();
    },
    [touch],
  );

  const clearAll = useCallback(() => {
    setEntries([]);
    touch();
  }, [touch]);

  const runPrecheck = useCallback(async () => {
    if (!summary.canSubmit) {
      setNotice(blockedHint(summary) ?? "还有条目没填完，先按提示补齐");
      return;
    }
    const ops = toBatchOps(views);
    setStatus("precheck");
    setNotice("");
    setResult(null);
    try {
      const returned = await onPrecheck?.(ops);
      if (returned) {
        setResult(returned);
        setStatus(returned.ok ? "done" : returned.phase === "rollback" ? "rollback" : "failed");
      } else {
        setStatus("idle");
        setNotice("本地自检通过：路径与形状无问题。真正的路径安全与原文匹配要等提交时由内核校验。");
      }
    } catch (error) {
      setStatus("failed");
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }, [onPrecheck, summary, views]);

  const submit = useCallback(async () => {
    if (!summary.canSubmit) {
      setNotice(blockedHint(summary) ?? "还有条目没填完，先按提示补齐");
      return;
    }
    const ops = toBatchOps(views);
    setStatus("apply");
    setNotice("");
    setResult(null);
    try {
      const returned = await onSubmit(ops);
      if (returned) {
        setResult(returned);
        setStatus(returned.ok ? "done" : returned.phase === "rollback" ? "rollback" : "failed");
        setNotice(returned.text ?? "");
      } else {
        setStatus("idle");
        setNotice("已交给上层处理；返回值不回传时，面板不臆测事务结果。");
      }
    } catch (error) {
      setStatus("failed");
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }, [onSubmit, summary, views]);

  const canPrecheck = !busy && summary.canSubmit && Boolean(onPrecheck);

  return (
    <section className={"wb-batch" + (className ? " " + className : "")} aria-label="批量编辑事务">
      <header className="wb-batch-head">
        <h2 className="wb-batch-title">批量编辑事务</h2>
        <span className="wb-batch-sub">
          {String(summary.total)} 条 · {String(summary.files)} 个文件 · {String(summary.bytes)} 字符
        </span>
        <span className="wb-batch-spacer" />
        <span className={"wb-batch-state wb-batch-state-" + outcome.status} aria-live="polite">
          {BATCH_STATUS_INFO[status].label}
        </span>
      </header>

      <div className="wb-batch-phasebar" role="list" aria-label="事务阶段">
        {PHASES.map((phase) => {
          const info = BATCH_PHASE_INFO[phase.key];
          return (
            <div key={phase.key} className={phaseClass(status, phase.key)} role="listitem">
              <span className="wb-batch-phase-en">{info.en}</span>
              <span className="wb-batch-phase-title">{phase.title}</span>
              <span className="wb-batch-phase-detail">{info.detail}</span>
            </div>
          );
        })}
      </div>

      <div className="wb-batch-toolbar">
        <button type="button" onClick={() => addEntry("edit")} disabled={busy}>
          加一条 edit
        </button>
        <button type="button" onClick={() => addEntry("write")} disabled={busy}>
          加一条 write
        </button>
        <button type="button" onClick={clearAll} disabled={busy || summary.total === 0}>
          清空条目
        </button>
        <span className="wb-batch-spacer" />
        <span className="wb-batch-count">
          待提交 {String(summary.ready)} · 阻塞 {String(summary.blocked)}
        </span>
        <button type="button" onClick={() => void runPrecheck()} disabled={!canPrecheck}>
          预检
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => void submit()}
          disabled={busy || !summary.canSubmit}
        >
          提交事务
        </button>
      </div>

      {summary.repeatedPaths.length > 0 ? (
        <p className="wb-batch-note">
          同文件多步：{summary.repeatedPaths.join("、")}（按声明顺序投影，后一条的原文要基于前一条的新文）
        </p>
      ) : null}

      {summary.total === 0 ? (
        <p className="wb-batch-empty">{BATCH_EMPTY_HINT}</p>
      ) : (
        <ul className="wb-batch-list">
          {views.map((view) => (
            <BatchEntryRow
              key={view.id}
              view={view}
              busy={busy}
              highlighted={outcome.errorIndex === view.index}
              onChange={onChange}
              onRemove={onRemove}
            />
          ))}
        </ul>
      )}

      <div className={"wb-batch-result wb-batch-result-" + outcome.status} aria-live="polite">
        <div className="wb-batch-result-head">
          <span className="wb-batch-result-label">{outcome.label}</span>
          {outcome.errorCode ? <code className="wb-batch-code">{outcome.errorCode}</code> : null}
          <span className="wb-batch-spacer" />
          <span className="wb-batch-result-meta">
            改动 {String(outcome.applied)} · 回滚 {String(outcome.rolledBack)}
          </span>
        </div>
        <p className="wb-batch-result-detail">{outcome.detail}</p>
        {notice ? <p className="wb-batch-notice">{notice}</p> : null}
        {summary.total > 0 ? (
          <ul className="wb-batch-files">
            {rows.map((row) => (
              <li key={row.path} className={"wb-batch-file is-" + row.state}>
                <span className="wb-batch-file-state">
                  {row.state === "applied" ? "已改动" : row.state === "rolled_back" ? "已回滚" : "未改动"}
                </span>
                <code className="wb-batch-file-path">{row.path}</code>
                <span className="wb-batch-file-ops">{String(row.ops)} 步</span>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="wb-batch-foot">
          面板只读：不直接写文件。提交后由调用方把整批 ops 交给内核 batchEdit，
          预检失败磁盘零改动，执行失败按逆序回滚。
        </p>
      </div>
    </section>
  );
}
