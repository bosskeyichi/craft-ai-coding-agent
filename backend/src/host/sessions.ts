import fs from 'node:fs/promises';
import { parseSession, writeSessionFile } from '../session-store';
import type { SessionRecord, SessionTurnStatus } from '../session-store';
import {
  DEFAULT_SESSIONS_DIR,
  SESSION_NAME_PATTERN,
  SessionRequestError,
  assertSessionName,
  deleteSession as deleteStoredSession,
  listSessions as listStoredSessions,
  readSession as readStoredSession,
  sessionFilePath,
} from '../web/sessions';

/**
 * 会话文件 API：把 3.12 的磁盘会话能力整理成宿主可直接调用的五个函数。
 *
 * 边界：
 * - 校验全部复用 web/sessions 与 session-store，不复制第二套规则；
 * - 只碰 sessionsDir 下的 .json，不注册工具、不联网、不读环境变量；
 * - 返回值只含 name，不含目录、工作区根或绝对路径。
 */

/** 会话文件摘要：与 Web /api/sessions 的列表项同构。 */
export type HostStoredSessionSummary = {
  name: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  lastTask?: string;
  lastStatus?: SessionTurnStatus;
  error?: string;
};

export interface ImportSessionOptions {
  /** 会话目录（工作区相对路径），默认 '.sessions'。 */
  dir?: string;
  /** 目标已存在时是否覆盖，默认 false。 */
  overwrite?: boolean;
}

export interface ImportSessionResult {
  name: string;
  turnCount: number;
  /** 是否覆盖了同名旧文件。 */
  overwritten: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ExportSessionResult {
  name: string;
  /** 可直接保存或再导入的 JSON 文本（2 空格缩进 + 结尾换行）。 */
  json: string;
  /** UTF-8 字节数，便于宿主提示文件大小。 */
  bytes: number;
}

/** 列表：目录不存在返回空数组；单个坏文件带 error 继续，不整体失败。 */
export async function listSessions(
  root: string,
  dir: string = DEFAULT_SESSIONS_DIR,
): Promise<HostStoredSessionSummary[]> {
  const summaries = await listStoredSessions(root, dir);
  return summaries.map((item) => ({ ...item }));
}

/** 读回：名字不合法 → INVALID_SESSION_NAME，不存在 → SESSION_NOT_FOUND，格式不对 → INVALID_SESSION。 */
export async function readSession(
  root: string,
  name: string,
  dir: string = DEFAULT_SESSIONS_DIR,
): Promise<SessionRecord> {
  return readStoredSession(root, name, dir);
}

/** 删除：解析通过才删，坏文件拒绝删除；返回删除的名字（不含路径）。 */
export async function deleteSession(
  root: string,
  name: string,
  dir: string = DEFAULT_SESSIONS_DIR,
): Promise<string> {
  return deleteStoredSession(root, name, dir);
}

/** 导出：返回与磁盘文件逐字一致的 JSON 文本，便于备份或跨机器搬运。 */
export async function exportSession(
  root: string,
  name: string,
  dir: string = DEFAULT_SESSIONS_DIR,
): Promise<ExportSessionResult> {
  // readSession 已做名字/路径/内容三重校验，这里只需要重新序列化。
  const record = await readStoredSession(root, name, dir);
  const safeName = assertSessionName(name);
  const json = `${JSON.stringify(record, null, 2)}\n`;
  return { name: safeName, json, bytes: Buffer.byteLength(json, 'utf8') };
}

/** 会话文件是否已存在（符号链接不算，避免绕过会话目录）。 */
async function exists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * 导入：先 parseSession 校验，通过后用 writeSessionFile 原子写入。
 * 校验失败不会改动目标文件；目标已存在且未显式 overwrite 时报 SESSION_EXISTS。
 */
export async function importSession(
  root: string,
  name: string,
  json: string,
  options: ImportSessionOptions = {},
): Promise<ImportSessionResult> {
  const safeName = assertSessionName(name);
  if (typeof json !== 'string' || json.trim() === '') {
    throw new SessionRequestError(400, 'INVALID_SESSION', '导入内容必须是非空 JSON 文本');
  }

  let record: SessionRecord;
  try {
    record = parseSession(json);
  } catch (error) {
    throw new SessionRequestError(
      400,
      'INVALID_SESSION',
      `导入内容不是合法会话：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const dir = options.dir ?? DEFAULT_SESSIONS_DIR;
  const filePath = sessionFilePath(root, safeName, dir);
  const alreadyExists = await exists(filePath);
  if (alreadyExists && options.overwrite !== true) {
    throw new SessionRequestError(
      400,
      'SESSION_EXISTS',
      `会话已存在：${safeName}（需要覆盖请显式传 overwrite: true）`,
    );
  }

  await writeSessionFile(filePath, record);
  return {
    name: safeName,
    turnCount: record.turns.length,
    overwritten: alreadyExists,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** 命名空间：宿主可以只导入一个对象，避免与 4.1 的会话函数混淆。 */
export const hostSessions = {
  listSessions,
  readSession,
  deleteSession,
  exportSession,
  importSession,
  /** 名字白名单与默认目录一并透出，便于宿主做前置校验。 */
  SESSION_NAME_PATTERN,
  DEFAULT_SESSIONS_DIR,
};
