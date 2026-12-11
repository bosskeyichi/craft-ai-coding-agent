/**
 * 工具卡的改动摘要：把后端 edit / write 已经回给模型的 result.data 归纳成
 * 「文件名 +N -M」一行，并按本轮聚合所有落盘改动，供「本轮改动汇总」折叠区渲染。
 *
 * 设计约束（实测缺陷的直接修复）：
 * - 纯前端、纯函数：只读 backend/src/tools/{edit,write}.ts 现有的 data 字段
 *   （path / additions / deletions / patch），不改后端契约、不重算差异；
 * - 只认 edit / write 两种会落盘的工具，其它工具保持原样、不补摘要；
 * - 形状不对（没有成功、没有 path、行数不是有限非负数）一律返回 null，
 *   宁可不出摘要，也不伪造「+0 -0」这种假证据。
 */

import type { ChatMessage } from './chat';
import type { TraceStepResult } from './trace';

/** 一条落盘改动的摘要：后端给什么就展示什么，前端不推导。 */
export interface FileChangeSummary {
  /** 工作区相对路径（edit 的 plan.relPath / write 的 plan.relPath）。 */
  path: string;
  additions: number;
  deletions: number;
  /** unified diff 原文；后端可能截断，只有展开时才用得到。 */
  patch: string;
  /** 产生这条改动的工具名：edit 是修改，write 是新建。 */
  tool: 'edit' | 'write';
}

/** 汇总里的一行：同一路径在多步里被改多次时合并成一行，行数累加。 */
export interface RunDiffFile extends FileChangeSummary {
  /** 本轮对该文件的改动次数（>1 时摘要行补「×N」）。 */
  edits: number;
}

/** 摘要里路径最多占多少字符：停靠侧栏 320px 宽时仍能一眼看清文件名。 */
const SUMMARY_PATH_MAX = 28;

/** 只认 edit / write：其余工具（read / bash / grep…）不产生改动摘要。 */
function isDirtyTool(name: string): name is 'edit' | 'write' {
  return name === 'edit' || name === 'write';
}

/** 行数只接受有限非负数；null / 字符串 / 负数都当作「没有可用数据」。 */
function countOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/**
 * 路径截断：保留末尾（文件名最有辨识度），截掉的部分用省略号前缀标记。
 * 只影响展示，不改数据——title 属性里仍是完整路径。
 */
export function shortenPath(path: string, max = SUMMARY_PATH_MAX): string {
  if (max <= 0 || path.length <= max) return path;
  return '…' + path.slice(path.length - (max - 1));
}

/**
 * 单步改动摘要：工具名 + 该步的 result → 摘要；不满足条件返回 null。
 * 一步失败（ok=false）时后端不会落盘，因此不产出摘要。
 */
export function fileChangeOf(name: string, result: TraceStepResult | undefined): FileChangeSummary | null {
  if (!result || result.ok !== true) return null;
  if (!isDirtyTool(name)) return null;
  const data = result.data;
  if (data === null || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const path = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (!path) return null;
  const additions = countOf(raw.additions);
  const deletions = countOf(raw.deletions);
  if (additions === null || deletions === null) return null;
  return {
    path,
    additions,
    deletions,
    patch: typeof raw.patch === 'string' ? raw.patch : '',
    tool: name,
  };
}

/** 卡片折叠态摘要行：「a.txt +1 -1」。窄屏由 CSS 截断路径，数字不换行。 */
export function changeSummaryLabel(change: FileChangeSummary, maxPath = SUMMARY_PATH_MAX): string {
  return shortenPath(change.path, maxPath) + ' +' + change.additions + ' -' + change.deletions;
}

/**
 * 本轮改动汇总：从最后一条提问之后开始聚合（本轮 = 最后一次提问发起的这一次运行），
 * 同一路径合并成一行并累加行数，后一次补丁覆盖前一次（展开看最近一次的原文）。
 * 返回顺序 = 首次出现顺序，便于对照执行时间线。
 */
export function collectRunDiff(messages: readonly ChatMessage[]): RunDiffFile[] {
  let start = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') {
      start = index + 1;
      break;
    }
  }
  const order: string[] = [];
  const byPath = new Map<string, RunDiffFile>();
  for (const message of messages.slice(start)) {
    if (message.role !== 'tool') continue;
    const change = fileChangeOf(message.name, message.step?.result);
    if (!change) continue;
    const existing = byPath.get(change.path);
    if (!existing) {
      order.push(change.path);
      byPath.set(change.path, { ...change, edits: 1 });
      continue;
    }
    existing.additions += change.additions;
    existing.deletions += change.deletions;
    existing.edits += 1;
    if (change.patch) existing.patch = change.patch;
  }
  return order.map((path) => byPath.get(path) as RunDiffFile);
}

/** 汇总里单个文件的行文案：「a.txt +1 -1」，改多次时补「×N」。 */
export function runDiffLabel(file: RunDiffFile, maxPath = SUMMARY_PATH_MAX): string {
  const base = shortenPath(file.path, maxPath) + ' +' + file.additions + ' -' + file.deletions;
  return file.edits > 1 ? base + ' ×' + file.edits : base;
}

/** 汇总标题右侧总量：「3 个文件，+12 / -4 行」。 */
export function runDiffTotals(files: readonly RunDiffFile[]): string {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return files.length + ' 个文件，+' + additions + ' / -' + deletions + ' 行';
}
