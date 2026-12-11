import fs from 'node:fs/promises';
import { fail, succeed, type ToolContext, type ToolResult } from '../tools/types';
import { editTool } from '../tools/edit';
import { writeTool } from '../tools/write';
import { resolveRealInside } from './real-path';
import { toPosixRel, WorkspacePathError } from './safe-path';
import { writeFileAtomic } from './atomic-write';

/**
 * 多文件批量编辑事务（对标 VS Code / Linear 的多文件改动单元）。
 *
 * 事务语义分两阶段：
 * 1. precheck：对每条操作做路径安全校验（resolveInside + realpath）与原文匹配校验，
 *    并在内存里按顺序投影出每个文件的最终内容。任何一条不成立即整体失败，磁盘零改动。
 * 2. apply：按声明顺序逐条调用现有 write / edit 工具（复用其完整契约，不新增第七、八工具）。
 *    任一条在执行期失败，按「已改动文件的逆序」写回原文（新建文件则删除）。
 *
 * 结构化结果始终给出 applied / rolledBack / error，供上层映射为 400/404/409。
 */

/** 单条批量编辑操作：write 只新建，edit 做精确局部替换，语义与七工具完全一致。 */
export type BatchEditOp =
  | { kind: 'write'; path: string; content: string }
  | {
      kind: 'edit';
      path: string;
      old_content: string;
      new_content: string;
      replace_all?: boolean;
    };

export interface BatchEditIssue {
  /** 失败操作在入参数组里的下标。 */
  index: number;
  /** 失败操作的 POSIX 相对路径（越界时为入参原样字符串）。 */
  path: string;
  code: string;
  message: string;
  hint?: string;
}

export interface BatchEditResult {
  ok: boolean;
  /** precheck 失败 / apply 失败并已回滚 / 全部成功。 */
  phase: 'precheck' | 'rollback' | 'done';
  /** 最终生效的改动（POSIX 相对路径，按首次出现顺序去重）。回滚后为空。 */
  applied: string[];
  /** 已回滚的文件（逆序即执行顺序的反序）。 */
  rolledBack: string[];
  error?: BatchEditIssue;
  text: string;
}

/** write / edit 的最小接口，默认实现就是真实工具。 */
export interface BatchEditToolset {
  edit(
    args: { path: string; old_content: string; new_content: string; replace_all?: boolean },
    ctx: ToolContext,
  ): Promise<ToolResult>;
  write(args: { path: string; content: string }, ctx: ToolContext): Promise<ToolResult>;
}

export interface BatchEditOptions {
  /** 仅供测试注入：用于验证「执行期失败 → 逆序回滚」这条路径。 */
  toolset?: BatchEditToolset;
}

interface FileSnapshot {
  rel: string;
  abs: string;
  /** 磁盘上原本是否存在（回滚依据，不随后续投影改变）。 */
  existed: boolean;
  /** 本批次投影里当前是否存在（write 成功后变 true）。 */
  present: boolean;
  eol: '\n' | '\r\n';
  /** 投影中的当前内容。 */
  current: string;
  /** 磁盘原文，回滚时逐字写回。 */
  original: string;
}

/**
 * 与 tools/edit.ts 保持逐字一致的 EOL 对齐：调用方给出的 old_content 常用 LF，
 * 崩溃在 CRLF 文件上时不会命中。改动 edit 工具时必须同步这里。
 */
function alignEol(value: string, eol: string): string {
  const lf = value.replace(/\r\n/g, '\n');
  return eol === '\n' ? lf : lf.replace(/\n/g, '\r\n');
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

/** 单条操作的规则校验，并在通过后推进该文件的投影内容。 */
function checkOp(op: BatchEditOp, index: number, snap: FileSnapshot): BatchEditIssue | null {
  const at = (code: string, message: string, hint?: string): BatchEditIssue => ({
    index,
    path: snap.rel,
    code,
    message,
    ...(hint ? { hint } : {}),
  });

  if (op.kind === 'write') {
    if (typeof op.content !== 'string') return at('INVALID_ARGS', 'content 必须是字符串');
    if (snap.present) {
      return at('WRITE_EXISTS', `文件已存在：${snap.rel}`, 'write 只用于新建；修改已有文件请用 edit');
    }
    snap.present = true;
    snap.current = op.content;
    return null;
  }

  if (typeof op.old_content !== 'string' || op.old_content === '') {
    return at('INVALID_ARGS', 'old_content 必须是非空字符串', 'old_content 必须逐字来自最近一次 read 的 content');
  }
  if (typeof op.new_content !== 'string') {
    return at('INVALID_ARGS', 'new_content 必须是字符串');
  }
  if (op.old_content === op.new_content) {
    return at('INVALID_ARGS', 'old_content 与 new_content 相同，没有产生修改');
  }
  if (!snap.present) {
    return at('NOT_FOUND', `文件不存在：${snap.rel}`, '新文件请用 write 创建');
  }

  const oldAligned = alignEol(op.old_content, snap.eol);
  const newAligned = alignEol(op.new_content, snap.eol);
  const occurrences = countOccurrences(snap.current, oldAligned);
  if (occurrences === 0) {
    return at('EDIT_NO_MATCH', `old_content 在 ${snap.rel} 中未命中`, 'old_content 必须逐字来自最近一次 read 的 content（含缩进与空行）；先重新 read 再重试');
  }
  const replaceAll = op.replace_all ?? false;
  if (occurrences > 1 && !replaceAll) {
    return at('EDIT_AMBIGUOUS', `old_content 命中 ${occurrences} 处，无法确定替换目标`, '扩大 old_content 上下文使其唯一，或显式传 replace_all: true');
  }
  snap.current = replaceAll
    ? snap.current.split(oldAligned).join(newAligned)
    : snap.current.replace(oldAligned, () => newAligned);
  return null;
}

/**
 * 只读预检：路径安全 + 原文匹配 + 批次内同文件的顺序投影。
 * 失败返回 issue（磁盘保持原样），成功时 rels 与 edits 等长且逐条对齐。
 */
async function precheck(
  root: string,
  edits: readonly BatchEditOp[],
  rels: string[],
  snapshots: Map<string, FileSnapshot>,
): Promise<BatchEditIssue | null> {
  for (let index = 0; index < edits.length; index += 1) {
    // 入参来自网络/LLM，先按 unknown 校验形状，再收窄成 BatchEditOp。
    const candidate: unknown = edits[index];
    const shape = candidate as { kind?: unknown; path?: unknown } | null;
    if (!shape || typeof shape !== 'object' || (shape.kind !== 'write' && shape.kind !== 'edit')) {
      return {
        index,
        path: typeof shape?.path === 'string' ? shape.path : '',
        code: 'INVALID_ARGS',
        message: 'kind 必须是 write 或 edit',
      };
    }
    const op = candidate as BatchEditOp;
    if (typeof op.path !== 'string' || op.path === '') {
      return { index, path: '', code: 'INVALID_ARGS', message: 'path 必填' };
    }

    let abs: string;
    try {
      abs = await resolveRealInside(root, op.path);
    } catch (error) {
      if (error instanceof WorkspacePathError) {
        return { index, path: op.path, code: error.code, message: error.message };
      }
      throw error;
    }

    const rel = toPosixRel(root, abs);
    rels[index] = rel;

    let snap = snapshots.get(rel);
    if (!snap) {
      const stat = await fs.stat(abs).catch(() => null);
      if (stat?.isDirectory()) {
        return { index, path: rel, code: 'IS_DIRECTORY', message: `这是一个目录：${rel}` };
      }
      const original = stat ? await fs.readFile(abs, 'utf8') : '';
      snap = {
        rel,
        abs,
        existed: Boolean(stat),
        present: Boolean(stat),
        eol: original.includes('\r\n') ? '\r\n' : '\n',
        current: original,
        original,
      };
      snapshots.set(rel, snap);
    }

    const issue = checkOp(op, index, snap);
    if (issue) return issue;
  }
  return null;
}

/** 按已改动文件的逆序写回原文；本批次新建的文件直接删除。 */
async function rollback(
  root: string,
  applied: readonly string[],
  snapshots: Map<string, FileSnapshot>,
): Promise<{ rolledBack: string[]; failures: string[] }> {
  const rolledBack: string[] = [];
  const failures: string[] = [];
  for (let i = applied.length - 1; i >= 0; i -= 1) {
    const rel = applied[i];
    const snap = snapshots.get(rel);
    if (!snap) continue;
    try {
      if (snap.existed) {
        await writeFileAtomic(snap.abs, snap.original, root);
      } else {
        await fs.rm(snap.abs, { force: true });
      }
      rolledBack.push(rel);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${rel}：${detail}`);
    }
  }
  return { rolledBack, failures };
}

function summarize(result: Omit<BatchEditResult, 'text'>): string {
  if (result.ok) {
    return `[batch_edit] 事务提交：${result.applied.length} 个文件已改动（${result.applied.join('、') || '无'}）`;
  }
  const issue = result.error;
  const head = `[batch_edit] 事务失败(${issue?.code ?? 'UNKNOWN'})：${issue?.message ?? '未知错误'}`;
  const tail = result.rolledBack.length > 0
    ? `；已按逆序回滚 ${result.rolledBack.length} 个文件（${result.rolledBack.join('、')}）`
    : '；磁盘未发生改动';
  const hint = issue?.hint ? `\n提示：${issue.hint}` : '';
  return head + tail + hint;
}

/**
 * 执行一次批量编辑事务。
 * 返回结构化结果而不是抛异常：越界 / 未命中 / 歧义 / 已存在都通过 error.code 表达，
 * 上层沿用现有「工具失败码 → HTTP 状态」映射即可（越界与匹配类 400、不存在 404、已存在 409）。
 */
export async function batchEdit(
  root: string,
  edits: readonly BatchEditOp[],
  options: BatchEditOptions = {},
): Promise<BatchEditResult> {
  const toolset: BatchEditToolset = options.toolset ?? {
    edit: (args, ctx) => editTool.run(args, ctx),
    write: (args, ctx) => writeTool.run(args, ctx),
  };

  const rels: string[] = new Array(edits.length).fill('');
  const snapshots = new Map<string, FileSnapshot>();

  const issue = await precheck(root, edits, rels, snapshots);
  if (issue) {
    const failed: Omit<BatchEditResult, 'text'> = {
      ok: false,
      phase: 'precheck',
      applied: [],
      rolledBack: [],
      error: issue,
    };
    return { ...failed, text: summarize(failed) };
  }

  const applied: string[] = [];
  for (let index = 0; index < edits.length; index += 1) {
    const op = edits[index];
    const result = op.kind === 'write'
      ? await toolset.write({ path: op.path, content: op.content }, { root })
      : await toolset.edit(
          {
            path: op.path,
            old_content: op.old_content,
            new_content: op.new_content,
            replace_all: op.replace_all,
          },
          { root },
        );

    if (!result.ok) {
      const { rolledBack, failures } = await rollback(root, applied, snapshots);
      const baseHint = result.error.hint;
      const rollbackHint = failures.length > 0
        ? `回滚未完全成功：${failures.join('；')}`
        : undefined;
      const hint = [baseHint, rollbackHint].filter(Boolean).join('；');
      const failed: Omit<BatchEditResult, 'text'> = {
        ok: false,
        phase: 'rollback',
        applied: [],
        rolledBack,
        error: {
          index,
          path: rels[index] || op.path,
          code: result.error.code,
          message: result.error.message,
          ...(hint ? { hint } : {}),
        },
      };
      return { ...failed, text: summarize(failed) };
    }

    const rel = rels[index];
    if (rel && !applied.includes(rel)) applied.push(rel);
  }

  const done: Omit<BatchEditResult, 'text'> = {
    ok: true,
    phase: 'done',
    applied,
    rolledBack: [],
  };
  return { ...done, text: summarize(done) };
}

/** 把事务结果转成统一的 ToolResult，便于端点层复用现有错误码→HTTP 状态映射。 */
export function batchEditToolResult(result: BatchEditResult): ToolResult<{
  phase: BatchEditResult['phase'];
  applied: string[];
  rolledBack: string[];
  index?: number;
}> {
  const data = {
    phase: result.phase,
    applied: result.applied,
    rolledBack: result.rolledBack,
    ...(result.error ? { index: result.error.index } : {}),
  };
  if (result.ok) return succeed('modify', 'batch_edit', data, result.text);
  const issue = result.error;
  return fail('modify', 'batch_edit', {
    code: issue?.code ?? 'BATCH_EDIT_FAILED',
    message: issue?.message ?? '批量编辑事务失败',
    ...(issue?.hint ? { hint: issue.hint } : {}),
  });
}
