/**
 * 轻量 unified diff（行级 LCS）：为「先出补丁、再确认、最后落盘」服务，不引第三方依赖。
 *
 * 边界：
 * - 纯函数：不读盘、不联网、不改任何文件；
 * - 输入是两段文本（变更前 / 变更后），输出是行序列、hunk 头与可展示的 patch 文本；
 * - 超大文件退化为「公共前后缀 + 中间整体替换」，避免 O(n*m) 的表把进程拖死；
 * - patch 只用于人看与审计，不参与落盘（真正写盘仍走 atomic-write）。
 */

export type DiffLineType = 'context' | 'add' | 'del';

export interface DiffLine {
  type: DiffLineType;
  /** 旧文件行号（1-based）；新增行为 null。 */
  oldLine: number | null;
  /** 新文件行号（1-based）；删除行为 null。 */
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** 形如 @@ -1,3 +1,4 @@ 的 hunk 头。 */
  header: string;
  lines: DiffLine[];
}

export interface DiffResult {
  /** 全文行序列（含上下文行），按新旧两侧行号交错。 */
  lines: DiffLine[];
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  /** 两侧完全一致时为 true（hunks 为空）。 */
  empty: boolean;
}

/** hunk 前后各保留的上下文行数，与 git 默认一致。 */
export const DEFAULT_CONTEXT_LINES = 3;

/** 单次 LCS 表的单元格上限：超过就退化为前后缀比对（大文件只求可用，不求最小）。 */
const MAX_DP_CELLS = 2500000;

type RawOpType = 'equal' | 'add' | 'del';

interface RawOp {
  type: RawOpType;
  text: string;
}

/** 切行：末尾换行单独标记，不把「文件末尾空行」当成一行内容。 */
function splitText(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** 标准 LCS：从后往前填表，再正序回溯，得到最小的增删序列。 */
function lcsOps(a: string[], b: string[]): RawOp[] {
  const n = a.length;
  const m = b.length;
  const table: Int32Array[] = [];
  for (let i = 0; i <= n; i += 1) table.push(new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = table[i];
    const next = table[i + 1];
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j] ? next[j + 1] + 1 : Math.max(next[j], row[j + 1]);
    }
  }
  const ops: RawOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', text: a[i] });
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      ops.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'del', text: a[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'add', text: b[j] });
    j += 1;
  }
  return ops;
}

/** 大文件退化：保留公共前缀与公共后缀，中间整块替换（结果可应用，只是不一定最小）。 */
function coarseOps(a: string[], b: string[]): RawOp[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > prefix && endB > prefix && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ type: 'equal', text: a[i] });
  for (let i = prefix; i < endA; i += 1) ops.push({ type: 'del', text: a[i] });
  for (let j = prefix; j < endB; j += 1) ops.push({ type: 'add', text: b[j] });
  for (let i = endA; i < a.length; i += 1) ops.push({ type: 'equal', text: a[i] });
  return ops;
}

interface HunkRange {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

/** 一段行区间的 hunk 头数字：没有任何旧行（纯新增）时，起点取前一条旧行号。 */
function rangeOf(lines: DiffLine[], from: number, to: number): HunkRange {
  const slice = lines.slice(from, to + 1);
  const oldNumbers = slice.map((line) => line.oldLine).filter((value): value is number => value !== null);
  const newNumbers = slice.map((line) => line.newLine).filter((value): value is number => value !== null);
  const previous = from > 0 ? lines[from - 1] : undefined;
  const oldStart =
    oldNumbers.length > 0 ? oldNumbers[0] : previous && previous.oldLine !== null ? previous.oldLine : 0;
  const newStart =
    newNumbers.length > 0 ? newNumbers[0] : previous && previous.newLine !== null ? previous.newLine : 0;
  return {
    oldStart,
    oldLines: oldNumbers.length,
    newStart,
    newLines: newNumbers.length,
  };
}

function buildHunks(lines: DiffLine[], context: number): DiffHunk[] {
  const changed: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].type !== 'context') changed.push(index);
  }
  if (changed.length === 0) return [];

  // 变更点前后各取 context 行；区间相邻或重叠就合并成一个 hunk。
  const ranges: { from: number; to: number }[] = [];
  for (const index of changed) {
    const from = Math.max(0, index - context);
    const to = Math.min(lines.length - 1, index + context);
    const last = ranges[ranges.length - 1];
    if (last && from <= last.to + 1) {
      if (to > last.to) last.to = to;
    } else {
      ranges.push({ from, to });
    }
  }

  return ranges.map((range) => {
    const numbers = rangeOf(lines, range.from, range.to);
    const header =
      '@@ -' + numbers.oldStart + ',' + numbers.oldLines + ' +' + numbers.newStart + ',' + numbers.newLines + ' @@';
    return {
      oldStart: numbers.oldStart,
      oldLines: numbers.oldLines,
      newStart: numbers.newStart,
      newLines: numbers.newLines,
      header,
      lines: lines.slice(range.from, range.to + 1),
    };
  });
}

/** 计算两段文本的行级差异；context 是每个 hunk 前后保留的上下文行数。 */
export function diffLines(before: string, after: string, options: { context?: number } = {}): DiffResult {
  const context = options.context === undefined ? DEFAULT_CONTEXT_LINES : options.context;
  const left = splitText(before);
  const right = splitText(after);
  const ops = left.length * right.length > MAX_DP_CELLS ? coarseOps(left, right) : lcsOps(left, right);

  const lines: DiffLine[] = [];
  let oldNo = 1;
  let newNo = 1;
  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.type === 'equal') {
      lines.push({ type: 'context', oldLine: oldNo, newLine: newNo, text: op.text });
      oldNo += 1;
      newNo += 1;
    } else if (op.type === 'del') {
      lines.push({ type: 'del', oldLine: oldNo, newLine: null, text: op.text });
      oldNo += 1;
      deletions += 1;
    } else {
      lines.push({ type: 'add', oldLine: null, newLine: newNo, text: op.text });
      newNo += 1;
      additions += 1;
    }
  }

  const hunks = buildHunks(lines, context);
  return { lines, hunks, additions, deletions, empty: hunks.length === 0 };
}

/** 生成统一 diff 文本；新建文件的旧侧写作 /dev/null。 */
export function formatPatch(path: string, diff: DiffResult, options: { create?: boolean } = {}): string {
  const out: string[] = [];
  out.push(options.create === true ? '--- /dev/null' : '--- a/' + path);
  out.push('+++ b/' + path);
  for (const hunk of diff.hunks) {
    out.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
      out.push(prefix + line.text);
    }
  }
  return out.join('\n');
}

/** 截断 patch 供界面与模型阅读；totalLines 是截断前的行数，便于提示还有多少行没显示。 */
export function limitPatchLines(
  patch: string,
  maxLines: number,
): { text: string; truncated: boolean; totalLines: number } {
  const lines = patch.split('\n');
  if (lines.length <= maxLines) return { text: patch, truncated: false, totalLines: lines.length };
  return { text: lines.slice(0, maxLines).join('\n'), truncated: true, totalLines: lines.length };
}
