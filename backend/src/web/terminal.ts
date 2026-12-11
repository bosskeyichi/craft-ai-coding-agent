import { bashTool } from '../tools/bash';
import { WorkspacePathError, resolveInside } from '../workspace/safe-path';

/**
 * 终端 API（B 产品层 B3）：直接复用内核 bash 工具，不新增工具、不绕过路径安全。
 * 解析层只校验字段；执行层保留 bash.data 的 exit_code / stdout / stderr 等字段。
 */

export interface TerminalInput {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /** 多工作区：相对工作区的 root 目录；缺省即工作区根。由端点解析成有效工作区根后再执行。 */
  root?: string;
}

export interface TerminalResult {
  command: string;
  cwd: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  timed_out: boolean;
}

/** 终端端点错误：携带 HTTP 状态与稳定错误码，文案不回显绝对路径。 */
export class TerminalRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TerminalRequestError';
  }
}

/** 把请求体映射成 bash 工具入参；非法 JSON 与类型错误先在这里拦住。 */
export function parseTerminalBody(raw: string): TerminalInput {
  const text = raw.trim();
  if (!text) {
    throw new TerminalRequestError(400, 'INVALID_JSON', '请求体为空，需要 JSON 对象');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TerminalRequestError(400, 'INVALID_JSON', '请求体不是合法 JSON：' + detail);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TerminalRequestError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  const body = parsed as Record<string, unknown>;
  if (typeof body.command !== 'string' || !body.command.trim()) {
    throw new TerminalRequestError(400, 'INVALID_ARGS', 'command 必须是非空字符串');
  }
  if (body.cwd !== undefined && typeof body.cwd !== 'string') {
    throw new TerminalRequestError(400, 'INVALID_ARGS', 'cwd 必须是字符串（工作区相对路径）');
  }
  if (body.root !== undefined && body.root !== null && typeof body.root !== 'string') {
    throw new TerminalRequestError(400, 'INVALID_ROOT', 'root 必须是字符串（相对工作区的目录路径）');
  }
  if (body.timeout_ms !== undefined) {
    const value = body.timeout_ms;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1000 || value > 600000) {
      throw new TerminalRequestError(400, 'INVALID_ARGS', 'timeout_ms 必须是 1000–600000 的整数');
    }
  }
  return {
    command: body.command,
    ...(typeof body.cwd === 'string' ? { cwd: body.cwd.trim() || '.' } : {}),
    ...(typeof body.timeout_ms === 'number' ? { timeoutMs: body.timeout_ms } : {}),
    // root 只在显式给出时透出：缺省不写字段，避免改动既有入参形状。
    ...(typeof body.root === 'string' ? { root: body.root } : {}),
  };
}

/** 字符串级路径校验：与 5.1/5.2 同源，工具内部再走一次 realpath 校验。 */
function assertInsideWorkspace(root: string, cwd: string): void {
  try {
    resolveInside(root, cwd);
  } catch (error) {
    if (error instanceof WorkspacePathError) {
      throw new TerminalRequestError(400, 'PATH_OUTSIDE_WORKSPACE', '路径越界：' + cwd + ' 不在工作区内');
    }
    throw error;
  }
}

/** 工具失败码映射为 HTTP 状态：越界/参数/启动失败 400，目录不存在 404，未知 500。 */
function toTerminalError(code: string, message: string): TerminalRequestError {
  if (code === 'PATH_OUTSIDE_WORKSPACE') {
    return new TerminalRequestError(400, 'PATH_OUTSIDE_WORKSPACE', message);
  }
  if (code === 'NOT_FOUND') return new TerminalRequestError(404, 'NOT_FOUND', message);
  if (code === 'NOT_A_DIRECTORY') return new TerminalRequestError(400, 'NOT_A_DIRECTORY', message);
  if (code === 'INVALID_ARGS') return new TerminalRequestError(400, 'INVALID_ARGS', message);
  if (code === 'BASH_SPAWN_FAILED') return new TerminalRequestError(400, 'BASH_SPAWN_FAILED', message);
  // 命令长度护栏属于参数问题：复用 400，错误码原样透出，前端可据此提示拆分命令。
  if (code === 'COMMAND_TOO_LONG') return new TerminalRequestError(400, 'COMMAND_TOO_LONG', message);
  return new TerminalRequestError(500, 'TERMINAL_ERROR', message);
}

/** 执行单条命令：命令非 0 退出也返回结果，由前端展示 exit code。 */
export async function runWorkspaceCommand(root: string, input: TerminalInput): Promise<TerminalResult> {
  const cwd = input.cwd ?? '.';
  assertInsideWorkspace(root, cwd);
  const result = await bashTool.run(
    {
      command: input.command,
      cwd,
      ...(input.timeoutMs === undefined ? {} : { timeout_ms: input.timeoutMs }),
    },
    { root },
  );
  if (!result.ok) {
    throw toTerminalError(result.error.code, result.error.message);
  }
  const data = result.data as Partial<TerminalResult>;
  return {
    command: data.command ?? input.command,
    cwd: data.cwd ?? cwd,
    exit_code: typeof data.exit_code === 'number' ? data.exit_code : -1,
    stdout: data.stdout ?? '',
    stderr: data.stderr ?? '',
    duration_ms: typeof data.duration_ms === 'number' ? data.duration_ms : 0,
    timed_out: data.timed_out === true,
  };
}
