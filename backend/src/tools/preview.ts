import fs from 'node:fs/promises';
import { resolveRealInside } from '../workspace/real-path';
import { toPosixRel, WorkspacePathError } from '../workspace/safe-path';
import { diffLines, formatPatch, DEFAULT_CONTEXT_LINES } from './diff';
import type { WritePreview } from './types';

/**
 * 写盘预览（铁律3「先出补丁、再预览、确认后才落盘」的计算层）。
 *
 * 边界：
 * - 只读文件、只算补丁，绝不写盘；真正落盘仍在 edit / write 里走 atomic-write；
 * - 匹配语义（EOL 对齐、唯一性、replace_all）与落盘共用同一份实现：
 *   预览看到什么，落盘就写什么，不会出现「预览和实际不一致」；
 * - 七工具集合不变：预览不是新工具，只是 edit / write 的内部阶段。
 */

/** 预览里 before / after 全文的最大字符数；超过截断，patch 仍按真实内容生成。 */
const MAX_CONTENT_CHARS = 4000;
/** 单次预览返回的 patch 最大行数；超出截断并标记。 */
const MAX_PATCH_LINES = 400;

/** 修改计划无法成立的原因：错误码直接对应工具失败码，预览与落盘共用。 */
export class ModifyPlanError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = 'ModifyPlanError';
    this.code = code;
    this.hint = hint;
  }
}

export interface EditPlan {
  kind: 'update';
  relPath: string;
  absPath: string;
  before: string;
  after: string;
  eol: 'lf' | 'crlf';
  replacements: number;
}

export interface WritePlan {
  kind: 'create';
  relPath: string;
  absPath: string;
  before: string;
  after: string;
  eol: 'lf' | 'crlf';
}

export type PreviewOutcome =
  | { ok: true; preview: WritePreview }
  | { ok: false; code: string; message: string; hint?: string };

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

/** 行数统计：与 read 的口径一致（末尾换行不算一行）。 */
export function countLines(content: string): number {
  if (content === '') return 0;
  const lines = content.split(/\r?\n/);
  return content.endsWith('\n') ? lines.length - 1 : lines.length;
}

function truncate(value: string): { text: string; truncated: boolean } {
  if (value.length <= MAX_CONTENT_CHARS) return { text: value, truncated: false };
  return { text: value.slice(0, MAX_CONTENT_CHARS), truncated: true };
}

/**
 * 解析 edit 的修改计划：校验参数、读取原文、定位唯一片段、算出替换后的全文。
 * 失败一律抛 ModifyPlanError，错误码与既有 edit 契约保持一致。
 */
export async function planEdit(
  root: string,
  args: { path?: unknown; old_content?: unknown; new_content?: unknown; replace_all?: unknown },
): Promise<EditPlan> {
  if (typeof args.path !== 'string' || args.path === '') {
    throw new ModifyPlanError('INVALID_ARGS', 'path 必填');
  }
  if (typeof args.old_content !== 'string' || args.old_content === '') {
    throw new ModifyPlanError(
      'INVALID_ARGS',
      'old_content 必须是非空字符串',
      'old_content 必须逐字来自最近一次 read 的 content',
    );
  }
  if (typeof args.new_content !== 'string') {
    throw new ModifyPlanError('INVALID_ARGS', 'new_content 必须是字符串');
  }
  if (args.old_content === args.new_content) {
    // 小模型想「改文件名」时最常写出的形态就是 old=new（它以为改 path 的属性）。
    // 这里必须点破：改文件名不是 edit 的事，否则它会一直重试到收敛，用户什么也得不到。
    throw new ModifyPlanError(
      'INVALID_ARGS',
      'old_content 与 new_content 相同，没有产生修改',
      '如果你是想改文件名/目录名，edit 做不到——请用 bash: mv 旧名 新名；'
        + '如果是想改文件内容，old_content 与 new_content 必须不同，且 old_content 要逐字来自最近一次 read',
    );
  }

  const absPath = await resolveRealInside(root, args.path);
  const stat = await fs.stat(absPath).catch(() => null);
  if (!stat) {
    throw new ModifyPlanError('NOT_FOUND', '文件不存在：' + args.path, '新文件请用 write 创建');
  }
  if (stat.isDirectory()) {
    throw new ModifyPlanError('IS_DIRECTORY', '这是一个目录：' + args.path);
  }

  const raw = await fs.readFile(absPath, 'utf8');
  const eol = raw.includes('\r\n') ? 'crlf' : 'lf';
  const eolValue = eol === 'crlf' ? '\r\n' : '\n';
  const oldAligned = alignEol(args.old_content, eolValue);
  const newAligned = alignEol(args.new_content, eolValue);

  const occurrences = countOccurrences(raw, oldAligned);
  if (occurrences === 0) {
    throw new ModifyPlanError(
      'EDIT_NO_MATCH',
      'old_content 在 ' + args.path + ' 中未命中',
      'old_content 必须逐字来自最近一次 read 的 content（含缩进与空行）；先重新 read 再重试。'
        + '若你的目标其实是改文件名而不是改内容，请用 bash: mv 旧名 新名',
    );
  }

  const replaceAll = args.replace_all === true;
  if (occurrences > 1 && !replaceAll) {
    throw new ModifyPlanError(
      'EDIT_AMBIGUOUS',
      'old_content 命中 ' + occurrences + ' 处，无法确定替换目标',
      '扩大 old_content 上下文使其唯一，或显式传 replace_all: true',
    );
  }

  const after = replaceAll ? raw.split(oldAligned).join(newAligned) : raw.replace(oldAligned, () => newAligned);

  return {
    kind: 'update',
    relPath: toPosixRel(root, absPath),
    absPath,
    before: raw,
    after,
    eol,
    replacements: replaceAll ? occurrences : 1,
  };
}

/** 解析 write 的创建计划：目标已存在直接失败（write 只新建）。 */
export async function planWrite(
  root: string,
  args: { path?: unknown; content?: unknown },
): Promise<WritePlan> {
  if (typeof args.path !== 'string' || args.path === '') {
    throw new ModifyPlanError('INVALID_ARGS', 'path 必填');
  }
  if (typeof args.content !== 'string') {
    throw new ModifyPlanError('INVALID_ARGS', 'content 必须是字符串');
  }
  const absPath = await resolveRealInside(root, args.path);
  const existing = await fs.stat(absPath).catch(() => null);
  if (existing) {
    /*
     * 失败时把现有内容一并交回。
     *
     * 问题记录：任务「创建一个 hsy.txt，内容随意」因文件已存在而
     * 反复 write 失败，模型收到「请用 edit」却拿不到 old_content，无从下手，
     * 最后收敛成「运行失败」，而磁盘上那个文件其实是旧内容 —— 用户完全看不懂。
     * 把现有正文直接给出来，模型下一步就能构造出精确的 edit。
     */
    const preview = existing.isFile()
      ? (await fs.readFile(absPath, 'utf8').catch(() => '')).slice(0, 800)
      : '';
    throw new ModifyPlanError(
      'WRITE_EXISTS',
      '文件已存在：' + args.path,
      'write 只用于新建；修改已有文件必须用 edit(old_content, new_content)。'
        + (preview
          ? '\n现有内容（可直接作为 edit 的 old_content）：\n' + preview
          : '\n目标是目录或无法读取文本内容。'),
    );
  }
  return {
    kind: 'create',
    relPath: toPosixRel(root, absPath),
    absPath,
    before: '',
    after: args.content,
    eol: args.content.includes('\r\n') ? 'crlf' : 'lf',
  };
}

function buildPreview(
  tool: 'write' | 'edit',
  plan: { kind: 'create' | 'update'; relPath: string; before: string; after: string; eol: 'lf' | 'crlf' },
  context: number,
): WritePreview {
  const diff = diffLines(plan.before, plan.after, { context });
  const patch = formatPatch(plan.relPath, diff, { create: plan.kind === 'create' });
  const patchLines = patch.split('\n');
  const before = truncate(plan.before);
  const after = truncate(plan.after);
  const summary =
    plan.kind === 'create'
      ? '新建 ' + plan.relPath + '：+' + diff.additions + ' 行'
      : '修改 ' + plan.relPath + '：+' + diff.additions + ' / -' + diff.deletions + ' 行';

  return {
    tool,
    kind: plan.kind,
    path: plan.relPath,
    before: before.text,
    beforeTruncated: before.truncated,
    after: after.text,
    afterTruncated: after.truncated,
    patch: patchLines.slice(0, MAX_PATCH_LINES).join('\n'),
    patchTruncated: patchLines.length > MAX_PATCH_LINES,
    patchLines: patchLines.length,
    additions: diff.additions,
    deletions: diff.deletions,
    hunks: diff.hunks.length,
    linesBefore: countLines(plan.before),
    linesAfter: countLines(plan.after),
    eol: plan.eol,
    summary,
  };
}

/** edit 的预览（可直接交给落盘前闸门确认）。 */
export function previewOfEdit(plan: EditPlan, context: number = DEFAULT_CONTEXT_LINES): WritePreview {
  return buildPreview('edit', plan, context);
}

/** write 的预览（旧侧为空，补丁全是新增行）。 */
export function previewOfWrite(plan: WritePlan, context: number = DEFAULT_CONTEXT_LINES): WritePreview {
  return buildPreview('write', plan, context);
}

/**
 * 按工具名构建预览：审批闸门与前端面板都用它，保证「看到的补丁」与「即将落盘的内容」同源。
 * 参数不合法、文件不匹配等一律变成 ok:false（不抛错），调用方据此展示原因而不是崩溃。
 */
export async function buildModifyPreview(
  root: string,
  tool: 'write' | 'edit',
  args: Record<string, unknown>,
): Promise<PreviewOutcome> {
  try {
    if (tool === 'write') {
      const plan = await planWrite(root, args as { path?: unknown; content?: unknown });
      return { ok: true, preview: previewOfWrite(plan) };
    }
    const plan = await planEdit(root, args as {
      path?: unknown;
      old_content?: unknown;
      new_content?: unknown;
      replace_all?: unknown;
    });
    return { ok: true, preview: previewOfEdit(plan) };
  } catch (error) {
    if (error instanceof ModifyPlanError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.hint === undefined ? {} : { hint: error.hint }),
      };
    }
    if (error instanceof WorkspacePathError) {
      return { ok: false, code: error.code, message: error.message };
    }
    throw error;
  }
}
