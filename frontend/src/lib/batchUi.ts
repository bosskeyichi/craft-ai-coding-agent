/**
 * 多文件批量编辑事务的前端纯逻辑层。
 *
 * 对标 VS Code / Linear 的「多文件改动单元」：一次提交就是一个事务，
 * 先 precheck（只读校验，磁盘零改动），再 apply；apply 中途失败会按逆序回滚。
 *
 * 边界（本文件只做只读推导，不写文件、不发请求）：
 * - 认的是内核 backend/src/workspace/batch-edit.ts 的 BatchEditOp / BatchEditResult 契约，
 *   字段名逐字对齐（kind / path / old_content / new_content / replace_all / phase /
 *   applied / rolledBack / error），不新增工具、不改七工具边界。
 * - 前端只做「形状与路径自检」：真正的路径安全（resolveInside + realpath）与磁盘原文比对
 *   必须由内核二次校验。本层结论只用于提前暴露明显错误，不能当作提交依据。
 * - 组件只拿 BATCH_CHECK_STATUS / BATCH_PHASE_INFO 的中文文案渲染，不在组件里另写判断。
 */

/** 单条操作种类，与内核 BatchEditOp 的 kind 逐字一致。 */
export type BatchOpKind = 'edit' | 'write';

/** 事务阶段：precheck 失败 / apply 失败已回滚 / 全部成功。 */
export type BatchPhase = 'precheck' | 'rollback' | 'done';

/** 面板的六种表现：未提交 / 预检中 / 执行中 / 已回滚 / 已提交 / 未执行。 */
export type BatchStatus = 'idle' | 'precheck' | 'apply' | 'rollback' | 'done' | 'failed';

/** UI 里一行编辑条目的原始输入（未规划前都是字符串，方便直接绑 input / textarea）。 */
export interface BatchEntryInput {
  id: string;
  kind: BatchOpKind;
  /** 工作区相对路径（POSIX），例如 src/app.ts。 */
  path: string;
  /** edit：被替换的原文，必须逐字来自最近一次 read。 */
  old: string;
  /** edit：替换后的新文；write：要写入的完整内容。 */
  next: string;
  /** edit：同一原文命中多处时是否全部替换，透传内核 replace_all。 */
  replaceAll: boolean;
}

/** 内核 BatchEditOp 的镜像：可直接序列化后交给提交回调，不需要再转一次形状。 */
export type BatchOp =
  | { kind: 'write'; path: string; content: string }
  | {
      kind: 'edit';
      path: string;
      old_content: string;
      new_content: string;
      replace_all?: boolean;
    };

/** 单条操作的自检结论。 */
export type BatchCheckStatus =
  | 'ready'
  | 'need_path'
  | 'path_unsafe'
  | 'need_old'
  | 'no_change'
  | 'empty_content'
  | 'stale_after_prev'
  | 'blank';

/** 自检状态的中文说明：组件只负责渲染，判定全部在 buildEntryViews 里。 */
export const BATCH_CHECK_STATUS: Record<BatchCheckStatus, { label: string; hint: string }> = {
  ready: {
    label: '待提交',
    hint: '形状与路径自检通过，提交后由内核做路径安全与原文匹配的最终校验',
  },
  need_path: { label: '缺路径', hint: '填工作区相对路径，例如 src/app.ts' },
  path_unsafe: {
    label: '路径越界',
    hint: '只接受工作区内相对路径：不能是绝对路径，不能含 ..，用 / 分隔',
  },
  need_old: {
    label: '缺原文',
    hint: '原文必须逐字来自最近一次 read 的 content（含缩进与空行）',
  },
  no_change: { label: '无改动', hint: '新旧内容相同，改成真正要替换的文本' },
  empty_content: {
    label: '空内容',
    hint: 'write 只新建文件；要建空文件也先写一行内容再提交',
  },
  stale_after_prev: {
    label: '原文过期',
    hint: '同一文件上一条改动后，这条的原文已不在文件里；按上一条的新文重取原文',
  },
  blank: { label: '空条目', hint: '补上路径与内容，或删掉这一行' },
};

/** 事务三个阶段的语义：面板顶部的阶段条直接渲染这张表。 */
export const BATCH_PHASE_INFO: Record<BatchPhase, { label: string; en: string; detail: string }> = {
  precheck: {
    label: '预检失败',
    en: 'PRECHECK',
    detail: '磁盘零改动：任一条校验不通过，整批不执行',
  },
  rollback: {
    label: '执行失败已回滚',
    en: 'ROLLBACK',
    detail: '执行途中失败，已按逆序把改动过的文件写回原文，新建文件删除',
  },
  done: {
    label: '事务提交成功',
    en: 'DONE',
    detail: '全部操作按声明顺序生效',
  },
};

export const BATCH_STATUS_INFO: Record<BatchStatus, { label: string; detail: string }> = {
  idle: { label: '未提交', detail: '补全条目后提交：先预检，再执行' },
  precheck: { label: '预检中', detail: '内核只读校验路径与原文匹配，磁盘还没有改动' },
  apply: { label: '执行中', detail: '按声明顺序逐条写入，任一步失败会触发逆序回滚' },
  rollback: { label: '已回滚', detail: '执行失败，已改动文件按逆序写回原文' },
  done: { label: '已提交', detail: '整批改动已生效' },
  failed: { label: '未执行', detail: '预检不通过，磁盘零改动' },
};

/** 提交回调返回的结构化结果（与内核 BatchEditResult 同形，测试可直接对拍）。 */
export interface BatchResultLike {
  ok: boolean;
  phase: BatchPhase;
  applied: string[];
  rolledBack: string[];
  error?: { index: number; path: string; code: string; message: string; hint?: string };
  text?: string;
}

const LF = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);

function isDriveLetter(value: string): boolean {
  if (value.length < 2 || value.charAt(1) !== ':') return false;
  const code = value.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * 形状自检用的路径判定：只拦明显越界（绝对路径、盘符、反斜杠、.. 段）。
 * 软链接、真实路径这些必须由内核 resolveInside + realpath 判定，本层不假装能算。
 */
export function isWorkspaceRelativePath(value: string): boolean {
  const raw = value.trim();
  if (raw === '' || raw === '.') return false;
  if (raw.charAt(0) === '/' || raw.charAt(0) === BACKSLASH) return false;
  if (isDriveLetter(raw)) return false;
  if (raw.indexOf(BACKSLASH) >= 0) return false;
  if (raw.split('/').indexOf('..') >= 0) return false;
  return true;
}

/** 归一化路径：去首尾空白、去开头 ./、折叠重复 /，让同一文件的多条操作能归到一组。 */
export function normalizePath(value: string): string {
  let out = value.trim();
  while (out.startsWith('./')) out = out.slice(2);
  while (out.indexOf('//') >= 0) out = out.split('//').join('/');
  if (out.length > 1 && out.charAt(out.length - 1) === '/') out = out.slice(0, -1);
  return out;
}

/** 给 UI 用的一行视图：条目 + 自检结论 + 批次内上下文。 */
export interface BatchEntryView extends BatchEntryInput {
  index: number;
  pathNorm: string;
  status: BatchCheckStatus;
  /** 该路径在本批次里出现的次数，大于 1 时面板标注「同文件多步」。 */
  samePathCount: number;
  /** 该条目产出的文本体量（新旧内容字符数之和）。 */
  bytes: number;
}

/** 统计子串出现次数：与内核 countOccurrences 同口径（不重叠、区分大小写）。 */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function classifyEntry(entry: BatchEntryInput): BatchCheckStatus {
  if (entry.path.trim() === '') return 'need_path';
  if (!isWorkspaceRelativePath(entry.path)) return 'path_unsafe';
  if (entry.kind === 'write') {
    return entry.next.trim() === '' ? 'empty_content' : 'ready';
  }
  if (entry.old === '' && entry.next === '') return 'blank';
  if (entry.old === '') return 'need_old';
  if (entry.old === entry.next) return 'no_change';
  return 'ready';
}

/**
 * 把 UI 条目折成视图：先逐条自检，再做批次内同文件的顺序核对。
 *
 * 顺序核对只覆盖「明显过期」这一种情况：同一文件上一条是 edit，且它的新文里
 * 不含下一条要用的原文——说明下一条的原文取自改动前的旧内容。
 * 真实替换结果由内核按顺序投影，本层不模拟，避免出现两套真相。
 */
export function buildEntryViews(entries: readonly BatchEntryInput[]): BatchEntryView[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const key = normalizePath(entry.path);
    if (key === '') continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const lastNew = new Map<string, string>();
  const views: BatchEntryView[] = [];
  entries.forEach((entry, index) => {
    const pathNorm = normalizePath(entry.path);
    let status = classifyEntry(entry);
    if (status === 'ready' && entry.kind === 'edit' && pathNorm !== '') {
      const prev = lastNew.get(pathNorm);
      if (prev !== undefined && prev.indexOf(entry.old) === -1) status = 'stale_after_prev';
    }
    if (entry.kind === 'edit' && pathNorm !== '') lastNew.set(pathNorm, entry.next);
    views.push({
      ...entry,
      index,
      pathNorm,
      status,
      samePathCount: pathNorm === '' ? 0 : counts.get(pathNorm) ?? 1,
      bytes: entry.old.length + entry.next.length,
    });
  });
  return views;
}

/** 批次汇总：面板顶部的计数与「提交」按钮的可用性都由它决定。 */
export interface BatchSummary {
  total: number;
  ready: number;
  blocked: number;
  /** 涉及的去重文件数（按归一化路径算）。 */
  files: number;
  /** 同文件多步的路径（出现次数大于 1）。 */
  repeatedPaths: string[];
  bytes: number;
  canSubmit: boolean;
  /** 第一条阻塞条目的下标与状态，面板据此定位过去。 */
  firstBlocked: { index: number; status: BatchCheckStatus } | null;
}

export function summarizeBatch(views: readonly BatchEntryView[]): BatchSummary {
  const perPath = new Map<string, number>();
  let ready = 0;
  let blocked = 0;
  let bytes = 0;
  let firstBlocked: BatchSummary['firstBlocked'] = null;
  for (const view of views) {
    bytes += view.bytes;
    if (view.pathNorm !== '') perPath.set(view.pathNorm, (perPath.get(view.pathNorm) ?? 0) + 1);
    if (view.status === 'ready') {
      ready += 1;
    } else {
      blocked += 1;
      if (!firstBlocked) firstBlocked = { index: view.index, status: view.status };
    }
  }
  const repeatedPaths = [...perPath.entries()].filter((pair) => pair[1] > 1).map((pair) => pair[0]);
  return {
    total: views.length,
    ready,
    blocked,
    files: perPath.size,
    repeatedPaths,
    bytes,
    // 事务全有或全无：空批次与任一阻塞都不允许提交。
    canSubmit: views.length > 0 && blocked === 0,
    firstBlocked,
  };
}

/**
 * 把视图折成内核 BatchEditOp[]：只有通过自检的条目才转换。
 * 有阻塞就抛错，而不是返回半成品，避免把不完整的事务发给后端。
 */
export function toBatchOps(views: readonly BatchEntryView[]): BatchOp[] {
  return views.map((view) => {
    if (view.status !== 'ready') {
      throw new Error(
        '第 ' + String(view.index + 1) + ' 行未通过自检（' + BATCH_CHECK_STATUS[view.status].label + '），不能提交',
      );
    }
    if (view.kind === 'write') {
      return { kind: 'write' as const, path: view.pathNorm, content: view.next };
    }
    const op: BatchOp = {
      kind: 'edit',
      path: view.pathNorm,
      old_content: view.old,
      new_content: view.next,
    };
    // 与内核一致：只在显式要求全量替换时带 replace_all，默认省略。
    if (view.replaceAll) op.replace_all = true;
    return op;
  });
}

/** 结果里单个文件的状态：谁改成了、谁回滚了、谁没动。 */
export type BatchFileState = 'applied' | 'rolled_back' | 'untouched';

export interface BatchFileRow {
  path: string;
  state: BatchFileState;
  /** 该文件在入参数组里的条目下标（按首次出现顺序）。 */
  indexes: number[];
  /** 该文件上的操作条数。 */
  ops: number;
}

/** 事务结果 → 文件级状态表，供结果区按文件列出改动与回滚。 */
export function buildResultRows(
  views: readonly BatchEntryView[],
  result: BatchResultLike | null,
): BatchFileRow[] {
  const rows = new Map<string, BatchFileRow>();
  for (const view of views) {
    if (view.pathNorm === '') continue;
    const row = rows.get(view.pathNorm) ?? {
      path: view.pathNorm,
      state: 'untouched' as BatchFileState,
      indexes: [],
      ops: 0,
    };
    row.indexes.push(view.index);
    row.ops += 1;
    rows.set(view.pathNorm, row);
  }
  if (result) {
    for (const path of result.applied) {
      const row = rows.get(path);
      if (row) row.state = 'applied';
    }
    for (const path of result.rolledBack) {
      const row = rows.get(path);
      if (row) row.state = 'rolled_back';
    }
  }
  return [...rows.values()];
}

/** 事务结果的整体判定：面板据此切配色与文案。 */
export interface BatchOutcome {
  status: BatchStatus;
  label: string;
  detail: string;
  /** 出错的条目下标（预检失败的那一条 / 执行失败的那一条）。 */
  errorIndex: number | null;
  errorCode: string | null;
  applied: number;
  rolledBack: number;
  ok: boolean;
}

export function describeOutcome(result: BatchResultLike | null, status: BatchStatus): BatchOutcome {
  if (!result) {
    const info = BATCH_STATUS_INFO[status];
    return {
      status,
      label: info.label,
      detail: info.detail,
      errorIndex: null,
      errorCode: null,
      applied: 0,
      rolledBack: 0,
      ok: false,
    };
  }
  const phase = BATCH_PHASE_INFO[result.phase];
  return {
    status: result.ok ? 'done' : result.phase === 'rollback' ? 'rollback' : 'failed',
    label: phase.label + '：' + String(result.applied.length) + ' 改 / ' + String(result.rolledBack.length) + ' 回滚',
    detail: result.error ? result.error.message : phase.detail,
    errorIndex: result.error ? result.error.index : null,
    errorCode: result.error ? result.error.code : null,
    applied: result.applied.length,
    rolledBack: result.rolledBack.length,
    ok: result.ok,
  };
}

/** 行数体量：结果区显示这条改动会动多少行（不做逐行 diff，只报两个行数）。 */
export function lineSpan(oldText: string, newText: string): { before: number; after: number; delta: number } {
  const count = (text: string) => (text === '' ? 0 : text.split(LF).length);
  const before = count(oldText);
  const after = count(newText);
  return { before, after, delta: after - before };
}

/** 第一条阻塞条目的定位文案，面板点「定位」时用它提示并滚到那一行。 */
export function blockedHint(summary: BatchSummary): string | null {
  if (!summary.firstBlocked) return null;
  const info = BATCH_CHECK_STATUS[summary.firstBlocked.status];
  return '第 ' + String(summary.firstBlocked.index + 1) + ' 行：' + info.label + ' · ' + info.hint;
}

/** 空批次时的引导文案（面板空态直接渲染）。 */
export const BATCH_EMPTY_HINT =
  '还没有条目。一次提交是一个事务：全部通过预检才会写入，任一条失败就整批回滚。先加一行路径 + 原文 + 新文。';
