import { editTool } from '../tools/edit';
import { listDirTool } from '../tools/list-dir';
import { readTool } from '../tools/read';
import { writeTool } from '../tools/write';
import { WorkspacePathError, resolveInside, toPosixRel } from '../workspace/safe-path';

/**
 * 工作区文件树（B 产品层 B1）：浏览器浏览目录、打开文件。
 * 只读端点，直接复用内核的 list_dir / read 工具，不新增工具、不新增写入口。
 */

/** 文件树条目：与 list_dir 的 data.entries 同构，dir 无 size。 */
export interface WorkspaceEntry {
  path: string;
  name: string;
  type: 'file' | 'dir';
  size?: number;
}

export interface ListWorkspaceFilesResult {
  path: string;
  entries: WorkspaceEntry[];
  files: number;
  dirs: number;
  skipped: number;
}

export interface ReadWorkspaceFileResult {
  path: string;
  total_lines: number;
  start_line: number;
  end_line: number;
  /** 未编号原文，供编辑器保存与 edit 精确引用。 */
  content: string;
  /** 带行号视图，供页面直接展示。 */
  numbered: string;
  truncated: boolean;
}

export interface EditWorkspaceFileInput {
  path: string;
  /** 逐字来自最近一次 read 的 content（页面用打开时的基线原文）。 */
  oldContent: string;
  newContent: string;
  replaceAll?: boolean;
}

export interface EditWorkspaceFileResult {
  path: string;
  replacements: number;
  eol: 'lf' | 'crlf';
  lines_before: number;
  lines_after: number;
}

export interface WriteWorkspaceFileInput {
  path: string;
  content: string;
}

export interface WriteWorkspaceFileResult {
  path: string;
  bytes: number;
  lines: number;
  created: true;
}

/** 文件端点错误：携带 HTTP 状态与稳定错误码，文案不回显绝对路径。 */
export class FileRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'FileRequestError';
  }
}

/** 空值与纯空白一律落到工作区根；含 NUL 的路径直接拒绝。 */
function normalizePath(requested: string | null | undefined): string {
  if (requested === null || requested === undefined) return '.';
  const trimmed = requested.trim();
  if (!trimmed) return '.';
  if (trimmed.includes('\u0000')) {
    throw new FileRequestError(400, 'INVALID_PATH', '路径含非法字符（\\0）');
  }
  return trimmed;
}

/**
 * 第一重校验：字符串级越界检查。
 * 工具内部还会用 realpath 做第二重校验（resolveRealInside），两层都过才算合法。
 */
function assertInsideWorkspace(root: string, requested: string): void {
  try {
    resolveInside(root, requested);
  } catch (error) {
    if (error instanceof WorkspacePathError) {
      throw new FileRequestError(400, 'PATH_OUTSIDE_WORKSPACE', `路径越界：${requested} 不在工作区内`);
    }
    throw error;
  }
}

/** 从请求体里取 root 字段：只接受字符串，缺省交给 resolveWorkspaceRoot 兜底成工作区根。 */
export function readRootField(body: Record<string, unknown>): string | null {
  const value = body.root;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new FileRequestError(400, 'INVALID_ROOT', 'root 必须是字符串（相对工作区的目录路径）');
  }
  return value;
}

/**
 * 多工作区：把端点上的 root 参数解析成绝对工作区根。
 * - 缺省 / 空白 / '.' → 原工作区根；
 * - 其余一律先过 resolveInside（字符串级越界检查），越界 400 PATH_OUTSIDE_WORKSPACE；
 * - 返回绝对路径，端点和工具都以它为 root，工具内部还会再做 realpath 校验。
 */
export function resolveWorkspaceRoot(workspaceRoot: string, requested?: string | null): string {
  if (requested === null || requested === undefined) return resolveInside(workspaceRoot, '.');
  const trimmed = requested.trim();
  if (!trimmed || trimmed === '.') return resolveInside(workspaceRoot, '.');
  if (trimmed.includes('\u0000')) {
    throw new FileRequestError(400, 'INVALID_ROOT', 'root 含非法字符（\\0）');
  }
  try {
    return resolveInside(workspaceRoot, trimmed);
  } catch (error) {
    if (error instanceof WorkspacePathError) {
      throw new FileRequestError(400, 'PATH_OUTSIDE_WORKSPACE', `root 越界：${trimmed} 不在工作区内`);
    }
    throw error;
  }
}

/** 回显用的规范化 root 标签：'.' 或 POSIX 相对路径，绝不回显绝对路径。 */
export function relativeRootLabel(workspaceRoot: string, absoluteRoot: string): string {
  return toPosixRel(workspaceRoot, absoluteRoot);
}

/** 工具失败码 → HTTP 状态：越界/参数/匹配类 400、不存在 404、已存在 409、未知 500。 */
function toFileError(code: string, message: string): FileRequestError {
  if (code === 'PATH_OUTSIDE_WORKSPACE') {
    return new FileRequestError(400, 'PATH_OUTSIDE_WORKSPACE', message);
  }
  if (code === 'NOT_FOUND') return new FileRequestError(404, 'NOT_FOUND', message);
  if (code === 'WRITE_EXISTS') return new FileRequestError(409, 'WRITE_EXISTS', message);
  if (code === 'IS_DIRECTORY') return new FileRequestError(400, 'IS_DIRECTORY', message);
  if (code === 'NOT_A_DIRECTORY') return new FileRequestError(400, 'NOT_A_DIRECTORY', message);
  if (code === 'INVALID_ARGS') return new FileRequestError(400, 'INVALID_ARGS', message);
  if (code === 'RANGE_OUT_OF_BOUNDS') return new FileRequestError(400, 'RANGE_OUT_OF_BOUNDS', message);
  if (code === 'EDIT_NO_MATCH') return new FileRequestError(400, 'EDIT_NO_MATCH', message);
  if (code === 'EDIT_AMBIGUOUS') return new FileRequestError(400, 'EDIT_AMBIGUOUS', message);
  return new FileRequestError(500, 'FILE_ERROR', message);
}

/** 列出某个目录的直接子项（depth=1）；目录由前端逐层展开，每次只取一层。 */
export async function listWorkspaceFiles(
  root: string,
  requested: string | null | undefined,
): Promise<ListWorkspaceFilesResult> {
  const target = normalizePath(requested);
  assertInsideWorkspace(root, target);

  const result = await listDirTool.run({ path: target, depth: 1 }, { root });
  if (!result.ok) {
    throw toFileError(result.error.code, result.error.message);
  }
  const data = result.data as {
    path?: string;
    entries?: WorkspaceEntry[];
    files?: number;
    dirs?: number;
    skipped?: number;
  };
  const entries = (data.entries ?? []).map((entry) =>
    entry.type === 'dir'
      ? { path: entry.path, name: entry.name, type: 'dir' as const }
      : { path: entry.path, name: entry.name, type: 'file' as const, ...(entry.size === undefined ? {} : { size: entry.size }) },
  );
  return {
    path: data.path ?? target,
    entries,
    files: data.files ?? entries.filter((entry) => entry.type === 'file').length,
    dirs: data.dirs ?? entries.filter((entry) => entry.type === 'dir').length,
    skipped: data.skipped ?? 0,
  };
}

export interface ReadWorkspaceFileOptions {
  startLine?: number;
  endLine?: number;
}

/** 读取一个文件：content 为未编号原文，numbered 为带行号视图。 */
export async function readWorkspaceFile(
  root: string,
  requested: string | null | undefined,
  options: ReadWorkspaceFileOptions = {},
): Promise<ReadWorkspaceFileResult> {
  if (requested === null || requested === undefined || !requested.trim()) {
    throw new FileRequestError(400, 'MISSING_PATH', 'path 必填：请给出相对工作区的文件路径');
  }
  const target = normalizePath(requested);
  assertInsideWorkspace(root, target);

  const args: { path: string; start_line?: number; end_line?: number } = { path: target };
  if (options.startLine !== undefined) args.start_line = options.startLine;
  if (options.endLine !== undefined) args.end_line = options.endLine;

  const result = await readTool.run(args, { root });
  if (!result.ok) {
    throw toFileError(result.error.code, result.error.message);
  }
  const data = result.data as Partial<ReadWorkspaceFileResult>;
  return {
    path: data.path ?? target,
    total_lines: data.total_lines ?? 0,
    start_line: data.start_line ?? 1,
    end_line: data.end_line ?? 0,
    content: data.content ?? '',
    numbered: data.numbered ?? '',
    truncated: data.truncated === true,
  };
}

/** 把 JSON 请求体解析成对象；非法 JSON 与空体一律 400，并给出稳定错误码。 */
export function parseJsonBody(raw: string): Record<string, unknown> {
  const text = raw.trim();
  if (!text) {
    throw new FileRequestError(400, 'INVALID_JSON', '请求体为空，需要 JSON 对象');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new FileRequestError(400, 'INVALID_JSON', `请求体不是合法 JSON：${detail}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FileRequestError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string') {
    throw new FileRequestError(400, 'INVALID_ARGS', `${key} 必须是字符串`);
  }
  return value;
}

/** 把请求体映射成 edit 工具入参：只做类型校验，匹配规则完全交给内核。 */
export function parseEditBody(body: Record<string, unknown>): EditWorkspaceFileInput {
  const path = requireString(body, 'path');
  if (!path.trim()) {
    throw new FileRequestError(400, 'INVALID_ARGS', 'path 必须是非空字符串');
  }
  const oldContent = requireString(body, 'old_content');
  if (!oldContent) {
    throw new FileRequestError(400, 'INVALID_ARGS', 'old_content 必须是非空字符串：它必须逐字来自 read 的 content');
  }
  const newContent = requireString(body, 'new_content');
  const replaceAllRaw = body.replace_all;
  if (replaceAllRaw !== undefined && typeof replaceAllRaw !== 'boolean') {
    throw new FileRequestError(400, 'INVALID_ARGS', 'replace_all 必须是布尔值');
  }
  return {
    path: path.trim(),
    oldContent,
    newContent,
    ...(replaceAllRaw === undefined ? {} : { replaceAll: replaceAllRaw }),
  };
}

/** 把请求体映射成 write 工具入参：write 只用于新建，已存在由工具返回 WRITE_EXISTS。 */
export function parseWriteBody(body: Record<string, unknown>): WriteWorkspaceFileInput {
  const path = requireString(body, 'path');
  if (!path.trim()) {
    throw new FileRequestError(400, 'INVALID_ARGS', 'path 必须是非空字符串');
  }
  return { path: path.trim(), content: requireString(body, 'content') };
}

/**
 * 修改已有文件：直接复用 edit 工具（精确匹配 + 原子写入）。
 * EDIT_NO_MATCH / EDIT_AMBIGUOUS 原样透出为 400，不包装成通用错误。
 */
export async function editWorkspaceFile(
  root: string,
  input: EditWorkspaceFileInput,
): Promise<EditWorkspaceFileResult> {
  assertInsideWorkspace(root, input.path);
  const result = await editTool.run(
    {
      path: input.path,
      old_content: input.oldContent,
      new_content: input.newContent,
      ...(input.replaceAll === undefined ? {} : { replace_all: input.replaceAll }),
    },
    { root },
  );
  if (!result.ok) {
    throw toFileError(result.error.code, result.error.message);
  }
  const data = result.data as Partial<EditWorkspaceFileResult>;
  return {
    path: data.path ?? input.path,
    replacements: data.replacements ?? 0,
    eol: data.eol === 'crlf' ? 'crlf' : 'lf',
    lines_before: data.lines_before ?? 0,
    lines_after: data.lines_after ?? 0,
  };
}

/** 新建文件：直接复用 write 工具；目标已存在时由工具返回 WRITE_EXISTS（409）。 */
export async function writeWorkspaceFile(
  root: string,
  input: WriteWorkspaceFileInput,
): Promise<WriteWorkspaceFileResult> {
  assertInsideWorkspace(root, input.path);
  const result = await writeTool.run({ path: input.path, content: input.content }, { root });
  if (!result.ok) {
    throw toFileError(result.error.code, result.error.message);
  }
  const data = result.data as Partial<WriteWorkspaceFileResult>;
  return {
    path: data.path ?? input.path,
    bytes: data.bytes ?? Buffer.byteLength(input.content, 'utf8'),
    lines: data.lines ?? 0,
    created: true,
  };
}

/** 把 query 里的行号解析为正整数；非法直接 400，不做静默兜底。 */
export function parseLineNumber(raw: string | null, name: string): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new FileRequestError(400, 'INVALID_ARGS', `${name} 必须是正整数：${raw}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new FileRequestError(400, 'INVALID_ARGS', `${name} 必须是正整数：${raw}`);
  }
  return value;
}
