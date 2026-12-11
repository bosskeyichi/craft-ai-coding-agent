import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './atomic-write';
import { resolveInside, toPosixRel } from './safe-path';

/**
 * 文件改动快照与回滚（实测：Agent 改错了无法回退）。
 *
 * 选型：独立目录 + 元数据 JSON（默认 `<root>/.checkpoints/`），不复用 SQLite 事件库。
 * 理由：
 * 1) 事件库是 append-only（DDL 挂了 BEFORE UPDATE / DELETE 触发器），而「已撤销」是
 *    必须可写的状态——撤销标记写进事件库会被数据库层直接拒掉；
 * 2) 快照存的是文件全文，可能远超事件库单条 payload 的上限，也完全不需要按事件时间线查询；
 * 3) 回滚就是「把快照原样写回」——存真实文件副本，天然保证回滚后逐字一致，
 *    不存在序列化/反序列化带来的字节漂移；
 * 4) 目录可整体删除、可 gitignore，不污染事件时间线与回放视图。
 *
 * 边界：不新增工具（仍是五阶段七工具）；不改 atomic-write 既有语义——
 * 快照在 atomic-write **之前**采集，写盘本身仍走同一份 writeFileAtomic。
 */

/** 快照目录默认名（工作区根下）。 */
export const DEFAULT_CHECKPOINT_DIR = '.checkpoints';

/** 一次改动对应的快照记录。 */
export interface CheckpointRecord {
  /** 稳定 ID：cp-<seq>。 */
  id: string;
  /** 全局自增序号，越大越新。 */
  seq: number;
  sessionId: string;
  runId: string;
  /** 产生这次改动的工具。 */
  tool: 'edit' | 'write';
  /** 工作区相对 POSIX 路径。 */
  path: string;
  /** update = 改已有文件；create = 新建文件（回滚即删除）。 */
  kind: 'update' | 'create';
  at: string;
  /** 改动前行数（create 为 0）。 */
  linesBefore: number;
  /** 改动后行数。 */
  linesAfter: number;
  /** 快照文件名（位于 snapshots/ 下）。 */
  snapshot: string;
  /** 是否已被撤销；撤销是幂等的单向状态。 */
  undone: boolean;
  undoneAt?: string;
}

/** 采集一条快照的入参（由 edit / write 在落盘前调用）。 */
export interface CaptureInput {
  sessionId: string;
  runId: string;
  tool: 'edit' | 'write';
  /** 工作区相对 POSIX 路径。 */
  path: string;
  /** 改动前原文；新建文件传空串。 */
  before: string;
  /** 改动后全文，仅用于统计行数变化。 */
  after: string;
  kind: 'update' | 'create';
}

/** 查询条件。 */
export interface ListCheckpointsQuery {
  sessionId?: string;
  runId?: string;
  /** 是否包含已撤销的记录，默认 false。 */
  includeUndone?: boolean;
  /** 返回最多多少条（按 seq 倒序取最新），默认 50。 */
  limit?: number;
}

/** 撤销入参：按 run 批次回退，可一次回退多批实现多级撤销。 */
export interface UndoInput {
  sessionId?: string;
  /** 指定只撤销这一批（同一 runId 的全部改动）。 */
  runId?: string;
  /** 回退最近多少批（默认 1）；与 runId 同时给出时 runId 优先。 */
  runs?: number;
  at?: Date;
}

/** 单个文件的回滚结果：恢复前后行数对照。 */
export interface UndoFileResult {
  path: string;
  kind: 'update' | 'create';
  /** update 写回成功 / create 已删除。 */
  restored: boolean;
  /** 改动前（即回滚目标）行数。 */
  linesBefore: number;
  /** 改动后（回滚前磁盘状态）行数。 */
  linesAfter: number;
  /** 回滚完成后磁盘上的实际行数（create 删除后为 0）。 */
  linesNow: number;
  /** 行数变化：linesNow - linesAfter（负值表示回滚减少了行数）。 */
  delta: number;
}

/** 撤销结果。 */
export interface UndoResult {
  /** 被标记撤销的快照记录（按 seq 倒序）。 */
  undone: CheckpointRecord[];
  /** 每个文件的回滚明细。 */
  files: UndoFileResult[];
  /** 该会话剩余可撤销批次数。 */
  remainingBatches: number;
}

/** 快照错误：错误码稳定，供 HTTP 层与工具层映射。 */
export class CheckpointError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CheckpointError';
    this.code = code;
  }
}

/** 快照采集口：工具只依赖这个最小接口，不依赖具体存储实现。 */
export interface CheckpointSink {
  capture(input: CaptureInput): Promise<CheckpointRecord>;
}

export interface CheckpointStore extends CheckpointSink {
  list(query?: ListCheckpointsQuery): Promise<CheckpointRecord[]>;
  undo(input?: UndoInput): Promise<UndoResult>;
  /** 未撤销的记录数（GET /api/checkpoints 的 pending）。 */
  pending(sessionId?: string): Promise<number>;
}

export interface FileCheckpointStoreOptions {
  /** 工作区根目录。 */
  root: string;
  /** 快照目录（工作区相对），默认 '.checkpoints'。 */
  dir?: string;
  /** 注入时钟（测试用）。 */
  now?: () => Date;
}

/** 行数统计：与 read / preview 的口径一致（末尾换行不算一行）。 */
function countLines(content: string): number {
  if (content === '') return 0;
  const lines = content.split(/\r?\n/);
  return content.endsWith('\n') ? lines.length - 1 : lines.length;
}

interface IndexFile {
  version: 1;
  seq: number;
  records: CheckpointRecord[];
}

const EMPTY_INDEX: IndexFile = { version: 1, seq: 0, records: [] };

/**
 * 文件快照存储。
 *
 * 并发：Node 单进程内所有写操作经 `queue` 串行化（读-改-原子写），
 * 避免两次 capture 同时读 index 造成覆盖；跨进程不做互斥（单实例 Web 服务足够）。
 */
export function createFileCheckpointStore(options: FileCheckpointStoreOptions): CheckpointStore {
  const relDir = options.dir ?? DEFAULT_CHECKPOINT_DIR;
  const dirAbs = resolveInside(options.root, relDir);
  const indexPath = path.join(dirAbs, 'index.json');
  const snapshotDir = path.join(dirAbs, 'snapshots');
  const clock = options.now ?? (() => new Date());

  let queue: Promise<unknown> = Promise.resolve();
  /** 所有需要「读-改-写 index」的操作排队执行，保证不丢记录。 */
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };

  const readIndex = async (): Promise<IndexFile> => {
    const raw = await fs.readFile(indexPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (raw === null) return { ...EMPTY_INDEX, records: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CheckpointError('CHECKPOINT_CORRUPT', '快照索引不是合法 JSON：' + relDir + '/index.json');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new CheckpointError('CHECKPOINT_CORRUPT', '快照索引形状错误');
    }
    const value = parsed as Partial<IndexFile>;
    if (!Array.isArray(value.records)) {
      throw new CheckpointError('CHECKPOINT_CORRUPT', '快照索引缺少 records 数组');
    }
    return {
      version: 1,
      seq: typeof value.seq === 'number' && Number.isFinite(value.seq) ? value.seq : 0,
      records: value.records as CheckpointRecord[],
    };
  };

  const writeIndex = async (index: IndexFile): Promise<void> => {
    await fs.mkdir(dirAbs, { recursive: true });
    await writeFileAtomic(indexPath, JSON.stringify(index, null, 2) + '\n', options.root);
  };

  const store: CheckpointStore = {
    async capture(input: CaptureInput): Promise<CheckpointRecord> {
      const relPath = input.path.replace(/\\/g, '/');
      if (!relPath) throw new CheckpointError('INVALID_PATH', '快照路径不能为空');
      return serialize(async () => {
        const index = await readIndex();
        const seq = index.seq + 1;
        const id = 'cp-' + seq;
        const snapshot = id + '.snap';
        await fs.mkdir(snapshotDir, { recursive: true });
        // update：快照存改动前全文（回滚就是原样写回）；create：存空标记，回滚即删除。
        await writeFileAtomic(path.join(snapshotDir, snapshot), input.kind === 'update' ? input.before : '', options.root);
        const record: CheckpointRecord = {
          id,
          seq,
          sessionId: input.sessionId,
          runId: input.runId,
          tool: input.tool,
          path: relPath,
          kind: input.kind,
          at: clock().toISOString(),
          linesBefore: input.kind === 'update' ? countLines(input.before) : 0,
          linesAfter: countLines(input.after),
          snapshot,
          undone: false,
        };
        index.seq = seq;
        index.records.push(record);
        await writeIndex(index);
        return record;
      });
    },

    async list(query: ListCheckpointsQuery = {}): Promise<CheckpointRecord[]> {
      const index = await readIndex();
      const limit = Math.max(1, Math.min(500, query.limit ?? 50));
      const rows = index.records
        .filter((record) => (query.includeUndone ? true : !record.undone))
        .filter((record) => (query.sessionId === undefined ? true : record.sessionId === query.sessionId))
        .filter((record) => (query.runId === undefined ? true : record.runId === query.runId))
        .sort((a, b) => b.seq - a.seq);
      return rows.slice(0, limit);
    },

    async pending(sessionId?: string): Promise<number> {
      const index = await readIndex();
      return index.records.filter(
        (record) => !record.undone && (sessionId === undefined ? true : record.sessionId === sessionId),
      ).length;
    },

    async undo(input: UndoInput = {}): Promise<UndoResult> {
      const at = (input.at ?? clock()).toISOString();
      return serialize(async () => {
        const index = await readIndex();
        const open = index.records
          .filter((record) => !record.undone)
          .filter((record) => (input.sessionId === undefined ? true : record.sessionId === input.sessionId))
          .sort((a, b) => a.seq - b.seq);
        if (open.length === 0) {
          throw new CheckpointError(
            'CHECKPOINT_NOT_FOUND',
            input.runId
              ? '没有可撤销的改动：' + input.runId + ' 已撤销或未产生改动'
              : '没有可撤销的改动',
          );
        }

        // 按 runId 批次分组，批次顺序以该批最大 seq 为准（越新越靠后）。
        const batches = new Map<string, CheckpointRecord[]>();
        for (const record of open) {
          const list = batches.get(record.runId);
          if (list) list.push(record);
          else batches.set(record.runId, [record]);
        }
        const ordered = [...batches.entries()].sort((a, b) => {
          const maxA = Math.max(...a[1].map((r) => r.seq));
          const maxB = Math.max(...b[1].map((r) => r.seq));
          return maxB - maxA;
        });

        if (input.runId !== undefined) {
          const target = batches.get(input.runId);
          if (!target) {
            throw new CheckpointError(
              'CHECKPOINT_NOT_FOUND',
              '没有可撤销的改动：' + input.runId + ' 已撤销或未产生改动',
            );
          }
        }

        const wanted = input.runId !== undefined
          ? 1
          : Math.max(1, Math.min(20, Math.trunc(input.runs ?? 1)));
        const chosen = (input.runId !== undefined
          ? ordered.filter((entry) => entry[0] === input.runId)
          : ordered.slice(0, wanted)
        ).map((entry) => entry[1]);

        // 同一批里按 seq 倒序回滚：先撤销最后一步，逐步退回，才符合 undo 栈语义。
        const undone: CheckpointRecord[] = [];
        const files: UndoFileResult[] = [];
        const seen = new Map<string, UndoFileResult>();

        for (const batch of chosen) {
          for (const record of [...batch].sort((a, b) => b.seq - a.seq)) {
            const absPath = resolveInside(options.root, record.path);
            const snapshotPath = path.join(snapshotDir, record.snapshot);
            let restored = true;
            let linesNow = 0;

            if (record.kind === 'create') {
              // 新建的文件：回滚即删除（已不存在也视为成功，幂等）。
              await fs.rm(absPath, { force: true });
              linesNow = 0;
            } else {
              const snapshot = await fs.readFile(snapshotPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return null;
                throw error;
              });
              if (snapshot === null) {
                throw new CheckpointError(
                  'CHECKPOINT_SNAPSHOT_MISSING',
                  '快照文件缺失，无法恢复：' + record.path,
                );
              }
              await writeFileAtomic(absPath, snapshot, options.root);
              linesNow = countLines(snapshot);
            }

            record.undone = true;
            record.undoneAt = at;
            undone.push(record);

            const key = record.path;
            const previous = seen.get(key);
            if (previous) {
              // 同一文件被多次改动：以最后一次回滚后的磁盘状态更新结果。
              previous.linesNow = linesNow;
              previous.delta = linesNow - previous.linesAfter;
            } else {
              const entry: UndoFileResult = {
                path: record.path,
                kind: record.kind,
                restored,
                linesBefore: record.linesBefore,
                linesAfter: record.linesAfter,
                linesNow,
                delta: linesNow - record.linesAfter,
              };
              seen.set(key, entry);
              files.push(entry);
            }
          }
        }

        await writeIndex(index);

        const remainingBatches = new Set(
          index.records
            .filter((record) => !record.undone)
            .filter((record) => (input.sessionId === undefined ? true : record.sessionId === input.sessionId))
            .map((record) => record.runId),
        ).size;

        return { undone: undone.sort((a, b) => b.seq - a.seq), files, remainingBatches };
      });
    },
  };

  return store;
}

/** 把工作区内的绝对路径转成快照记录的相对路径（供调用方复用同一口径）。 */
export function checkpointRelPath(root: string, absolute: string): string {
  return toPosixRel(root, absolute);
}
