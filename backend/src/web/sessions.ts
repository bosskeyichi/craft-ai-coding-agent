import fs from 'node:fs/promises';
import { parseSession } from '../session-store';
import type { SessionRecord, SessionTurnStatus } from '../session-store';
import { resolveInside, WorkspacePathError } from '../workspace/safe-path';

/** 默认会话目录（工作区相对路径）：与 CLI --session 的落盘位置约定一致。 */
export const DEFAULT_SESSIONS_DIR = '.sessions';

/** 会话名白名单：不允许空串、点开头、路径分隔符与 URL 编码片段。 */
export const SESSION_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 列表项：只含名字与摘要，不含任何目录或绝对路径。 */
export interface WebSessionSummary {
  /** 文件名去掉 .json；可直接用于 GET/DELETE /api/sessions/:name。 */
  name: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  lastTask?: string;
  lastStatus?: SessionTurnStatus;
  /** 该文件解析失败时的原因；坏的单个文件不会让整个列表失败。 */
  error?: string;
}

/** 会话端点错误：携带 HTTP 状态与稳定错误码，文案不回显真实路径。 */
export class SessionRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SessionRequestError';
  }
}

/** 解析会话目录；越界或非法一律拒绝（不静默回退到工作区根）。 */
export function resolveSessionsDir(root: string, dir: string = DEFAULT_SESSIONS_DIR): string {
  const relative = typeof dir === 'string' ? dir.trim() : '';
  if (!relative) {
    throw new SessionRequestError(500, 'INVALID_SESSIONS_DIR', '会话目录配置非法');
  }
  try {
    return resolveInside(root, relative);
  } catch (error) {
    if (error instanceof WorkspacePathError) {
      throw new SessionRequestError(500, 'SESSIONS_DIR_OUTSIDE_WORKSPACE', '会话目录必须位于工作区内');
    }
    throw error;
  }
}

/** 校验单个会话名；不合法直接 400，不进入文件系统。 */
export function assertSessionName(name: string): string {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!SESSION_NAME_PATTERN.test(value)) {
    throw new SessionRequestError(
      400,
      'INVALID_SESSION_NAME',
      '会话名只能包含字母、数字、点、下划线与连字符，且必须以字母或数字开头',
    );
  }
  return value;
}

/** 名字 → 绝对路径：字符串级越界校验，保证只在会话目录内取文件。 */
export function sessionFilePath(root: string, name: string, dir?: string): string {
  const safeName = assertSessionName(name);
  const sessionsDir = resolveSessionsDir(root, dir);
  return resolveInside(sessionsDir, `${safeName}.json`);
}

/** 判断一个目录项是否是普通文件（符号链接不算），避免通过软链跳出会话目录。 */
async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** 由会话记录生成列表项；名字即入参，不携带路径。 */
export function toSessionSummary(name: string, record: SessionRecord): WebSessionSummary {
  const last = record.turns.length > 0 ? record.turns[record.turns.length - 1] : undefined;
  return {
    name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    turnCount: record.turns.length,
    ...(last ? { lastTask: last.task, lastStatus: last.status } : {}),
  };
}

/**
 * 列出会话目录下的会话文件摘要。
 * 目录不存在 → 空数组（首次使用无历史是正常状态）；单个文件损坏 → 该条带 error 继续。
 */
export async function listSessions(root: string, dir?: string): Promise<WebSessionSummary[]> {
  const sessionsDir = resolveSessionsDir(root, dir);
  let entries: string[];
  try {
    const dirents = await fs.readdir(sessionsDir, { withFileTypes: true });
    entries = dirents.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new SessionRequestError(500, 'SESSION_LIST_FAILED', '读取会话目录失败');
  }

  const summaries: WebSessionSummary[] = [];
  for (const entry of entries.sort()) {
    const name = entry.slice(0, -'.json'.length);
    if (!SESSION_NAME_PATTERN.test(name)) continue;
    const filePath = resolveInside(sessionsDir, entry);
    if (!(await isRegularFile(filePath))) continue;
    try {
      const record = parseSession(await fs.readFile(filePath, 'utf8'));
      summaries.push(toSessionSummary(name, record));
    } catch (error) {
      summaries.push({
        name,
        createdAt: '',
        updatedAt: '',
        turnCount: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return summaries;
}

/** 读回单个会话；不存在 → 404，内容不是合法会话 → 400。 */
export async function readSession(root: string, name: string, dir?: string): Promise<SessionRecord> {
  const filePath = sessionFilePath(root, name, dir);
  let text: string;
  try {
    if (!(await isRegularFile(filePath))) throw new SessionRequestError(404, 'SESSION_NOT_FOUND', '会话不存在');
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error instanceof SessionRequestError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionRequestError(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    throw new SessionRequestError(500, 'SESSION_READ_FAILED', '读取会话失败');
  }
  try {
    return parseSession(text);
  } catch (error) {
    throw new SessionRequestError(
      400,
      'INVALID_SESSION',
      `会话内容不是合法格式：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 删除单个会话：先按会话格式校验通过才删除，避免误删同目录下的其他 JSON 文件。
 * 返回被删除的名字（不含路径）。
 */
export async function deleteSession(root: string, name: string, dir?: string): Promise<string> {
  const safeName = assertSessionName(name);
  const filePath = sessionFilePath(root, safeName, dir);
  // 解析不通过 → 400，且不执行删除。
  await readSession(root, safeName, dir);
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SessionRequestError(404, 'SESSION_NOT_FOUND', '会话不存在');
    }
    throw new SessionRequestError(500, 'SESSION_DELETE_FAILED', '删除会话失败');
  }
  return safeName;
}
