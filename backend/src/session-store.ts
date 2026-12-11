import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './workspace/atomic-write';

/**
 * 会话文件版本：
 * - v1：每轮只有任务与结果摘要，不存对话原文；
 * - v2：每轮额外保存 messages（这轮真实的问答原文），用于跨进程恢复多轮上下文。
 * 读取时同时接受 v1 与 v2：v1 文件按「本轮没有对话原文」处理，不会被判成损坏——
 * 升级不该让用户已有的历史打不开。
 */
export const SESSION_VERSION = 2;
/** 仍可读取的历史版本号。 */
export const SESSION_SUPPORTED_VERSIONS = [1, 2] as const;

export type SessionTurnStatus = 'completed' | 'max_steps' | 'error';

/**
 * 单轮里的对话消息：只保留角色与文本。
 * 不存工具调用细节（那是 steps 的职责），也不存任何密钥。
 */
export interface SessionChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** 单轮记录：任务、结果摘要，以及（v2 起）这一轮真实的对话原文。 */
export interface SessionTurnRecord {
  /** 从 1 开始的全局轮次号；恢复后接着历史继续递增。 */
  index: number;
  task: string;
  status: SessionTurnStatus;
  /** 本轮工具步骤数。 */
  steps: number;
  /** 本轮最终消息（error 时为错误信息）。 */
  message: string;
  /** 该轮结束时间（ISO 8601）。 */
  finishedAt: string;
  /**
   * 本轮涉及的对话消息（任务提问 + 模型回复）。
   * v1 文件没有这个字段，解析后为空数组——多轮上下文会因此少一段历史，但数据不坏。
   */
  messages?: SessionChatMessage[];
}

/** 会话文件顶层结构。 */
export interface SessionRecord {
  version: typeof SESSION_VERSION;
  createdAt: string;
  updatedAt: string;
  turns: SessionTurnRecord[];
  /**
   * 会话显示名（用户可改）。
   *
   * 必须落盘：用户重命名后重启应用，名字不该丢回 host-session-N。
   * 属于新增可选字段，旧文件没有它——解析时缺省即可，不需要升版本号
   * （升版本会让旧文件被判成不兼容，代价远大于收益）。
   */
  title?: string;
}

function iso(now: Date | string | number): string {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

/** 新建空会话记录。可注入时钟，便于测试固定时间戳。 */
export function createSession(now: Date | string | number = new Date()): SessionRecord {
  const stamp = iso(now);
  return { version: SESSION_VERSION, createdAt: stamp, updatedAt: stamp, turns: [] };
}

/** 追加一轮并刷新 updatedAt；返回新对象，不修改入参。 */
export function appendTurn(
  record: SessionRecord,
  turn: SessionTurnRecord,
  now: Date | string | number = new Date(),
): SessionRecord {
  return { ...record, updatedAt: iso(now), turns: [...record.turns, turn] };
}

/**
 * 解析单轮的 messages。
 *
 * 容忍大于严格：老文件没有这个字段（返回空），个别条目坏掉就跳过该条，
 * 不让一条脏数据把整份会话读废——历史的可读性优先于字段洁癖。
 * 角色只认 user / assistant（工具消息由内核维护，不从磁盘回灌）。
 */
function parseTurnMessages(raw: unknown, turnOffset: number): SessionChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionChatMessage[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const entry = item as Partial<SessionChatMessage>;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    if (typeof entry.content !== 'string' || entry.content.trim() === '') continue;
    out.push({ role: entry.role, content: entry.content });
  }
  // 上面只跳过坏条目；这里把被跳过的数量留在错误信息之外，不改变返回值形状。
  void turnOffset;
  return out;
}

/** 由一轮的结果构造记录行。 */
export function makeTurnRecord(
  index: number,
  task: string,
  status: SessionTurnStatus,
  steps: number,
  message: string,
  now: Date | string | number = new Date(),
  messages: SessionChatMessage[] = [],
): SessionTurnRecord {
  return {
    index,
    task,
    status,
    steps,
    message,
    finishedAt: iso(now),
    ...(messages.length === 0 ? {} : { messages }),
  };
}

/** 校验并读回会话记录；结构不合法直接抛错，不静默降级。 */
export function parseSession(text: string): SessionRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`会话文件不是合法 JSON：${message}`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('会话文件不是对象');
  }
  const record = parsed as Partial<SessionRecord>;
  if (!(SESSION_SUPPORTED_VERSIONS as readonly number[]).includes(record.version as number)) {
    throw new Error(
      `会话文件 version 不受支持：${String(record.version)}（支持 ${SESSION_SUPPORTED_VERSIONS.join('/')}）`,
    );
  }
  if (!Array.isArray(record.turns)) {
    throw new Error('会话文件 turns 必须是数组');
  }
  const turns: SessionTurnRecord[] = record.turns.map((turn, offset) => {
    if (turn === null || typeof turn !== 'object') {
      throw new Error(`会话文件第 ${offset + 1} 轮不是对象`);
    }
    const item = turn as Partial<SessionTurnRecord>;
    if (typeof item.index !== 'number' || !Number.isInteger(item.index) || item.index <= 0) {
      throw new Error(`会话文件第 ${offset + 1} 轮 index 必须是正整数`);
    }
    if (typeof item.task !== 'string') {
      throw new Error(`会话文件第 ${offset + 1} 轮 task 必须是字符串`);
    }
    if (item.status !== 'completed' && item.status !== 'max_steps' && item.status !== 'error') {
      throw new Error(`会话文件第 ${offset + 1} 轮 status 不合法：${String(item.status)}`);
    }
    if (typeof item.steps !== 'number' || !Number.isInteger(item.steps) || item.steps < 0) {
      throw new Error(`会话文件第 ${offset + 1} 轮 steps 必须是非负整数`);
    }
    if (typeof item.message !== 'string') {
      throw new Error(`会话文件第 ${offset + 1} 轮 message 必须是字符串`);
    }
    if (typeof item.finishedAt !== 'string') {
      throw new Error(`会话文件第 ${offset + 1} 轮 finishedAt 必须是字符串`);
    }
    // messages 是 v2 字段：缺失即 v1 文件，按「本轮无对话原文」处理，不报错。
    const messages = parseTurnMessages(item.messages, offset);
    return {
      index: item.index,
      task: item.task,
      status: item.status,
      steps: item.steps,
      message: item.message,
      finishedAt: item.finishedAt,
      ...(messages.length === 0 ? {} : { messages }),
    };
  });
  if (typeof record.createdAt !== 'string') {
    throw new Error('会话文件 createdAt 必须是字符串');
  }
  if (typeof record.updatedAt !== 'string') {
    throw new Error('会话文件 updatedAt 必须是字符串');
  }
  // title 可选：缺失即旧文件，保持 undefined（界面退回显示 id）。
  const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim().slice(0, 80) : undefined;
  return {
    version: SESSION_VERSION,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    turns,
    ...(title === undefined ? {} : { title }),
  };
}

/** 序列化为便于人工阅读的 JSON（2 空格缩进 + 结尾换行）。 */
export function serializeSession(record: SessionRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** 读取会话文件；不存在返回 null（由调用方决定按新会话处理）。 */
export async function readSessionFile(filePath: string): Promise<SessionRecord | null> {
  try {
    const text = await fs.readFile(path.resolve(filePath), 'utf8');
    return parseSession(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** 原子写入会话文件；自动创建父目录。返回绝对路径。 */
export async function writeSessionFile(filePath: string, record: SessionRecord): Promise<string> {
  const absolute = path.resolve(filePath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await writeFileAtomic(absolute, serializeSession(record));
  return absolute;
}

/** 历史摘要：只打印轮数与最近若干轮，避免刷屏。 */
export function summarizeSession(record: SessionRecord, limit = 5): string[] {
  const lines = [`历史会话：共 ${record.turns.length} 轮（更新于 ${record.updatedAt}）`];
  const recent = record.turns.slice(-limit);
  if (record.turns.length > recent.length) {
    lines.push(`（仅显示最近 ${recent.length} 轮）`);
  }
  for (const turn of recent) {
    lines.push(`  #${turn.index} ${turn.status} ${turn.steps} 步 · ${turn.task}`);
  }
  return lines;
}
