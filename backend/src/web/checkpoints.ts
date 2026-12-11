import type {
  CheckpointRecord,
  CheckpointStore,
  ListCheckpointsQuery,
  UndoFileResult,
  UndoInput,
} from '../workspace/checkpoints';
import { relativeRootLabel, resolveWorkspaceRoot } from './files';

/**
 * 撤销回滚端点层（B 产品层）：GET /api/checkpoints 与 POST /api/checkpoints/undo。
 *
 * 与文件树端点同源：root 参数先经 resolveWorkspaceRoot 做字符串级越界校验（400），
 * 快照存储内部再用 resolveInside 复核；响应只回相对路径，不含绝对路径。
 */

/** 请求体/查询串非法：携带 HTTP 状态与稳定错误码。 */
export class CheckpointRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CheckpointRequestError';
  }
}

/** 从查询串解析整数；缺失返回 undefined，非法直接 400（不静默忽略）。 */
function parseInteger(raw: string | null, name: string, min: number, max: number): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new CheckpointRequestError(400, 'INVALID_QUERY', name + ' 必须是 ' + min + '-' + max + ' 的整数');
  }
  return value;
}

/** 解析 GET /api/checkpoints 的查询串。 */
export function parseCheckpointQuery(params: URLSearchParams): ListCheckpointsQuery {
  const query: ListCheckpointsQuery = {};
  const sessionId = params.get('sessionId');
  if (sessionId !== null && sessionId.trim() !== '') query.sessionId = sessionId.trim();
  const runId = params.get('runId');
  if (runId !== null && runId.trim() !== '') query.runId = runId.trim();
  const includeUndone = params.get('includeUndone');
  if (includeUndone !== null && includeUndone.trim() !== '') {
    if (includeUndone !== 'true' && includeUndone !== 'false') {
      throw new CheckpointRequestError(400, 'INVALID_QUERY', 'includeUndone 只能是 true 或 false');
    }
    query.includeUndone = includeUndone === 'true';
  }
  const limit = parseInteger(params.get('limit'), 'limit', 1, 500);
  if (limit !== undefined) query.limit = limit;
  return query;
}

/** 解析 root 查询串参数（只做形状校验，越界由 resolveWorkspaceRoot 拦）。 */
export function parseRootParam(params: URLSearchParams): string | null {
  const root = params.get('root');
  return root === null || root.trim() === '' ? null : root.trim();
}

/** 解析 POST /api/checkpoints/undo 的请求体；空体等价于「撤销最近一批」。 */
export function parseUndoBody(raw: string): { root: string | null; input: UndoInput } {
  const text = (raw ?? '').trim();
  if (!text) return { root: null, input: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CheckpointRequestError(400, 'INVALID_JSON', '请求体不是合法 JSON：' + detail);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CheckpointRequestError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  const body = parsed as Record<string, unknown>;
  const input: UndoInput = {};

  if (body.sessionId !== undefined && body.sessionId !== null) {
    if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
      throw new CheckpointRequestError(400, 'INVALID_ARGS', 'sessionId 必须是非空字符串');
    }
    input.sessionId = body.sessionId.trim();
  }
  if (body.runId !== undefined && body.runId !== null) {
    if (typeof body.runId !== 'string' || !body.runId.trim()) {
      throw new CheckpointRequestError(400, 'INVALID_ARGS', 'runId 必须是非空字符串');
    }
    input.runId = body.runId.trim();
  }
  if (body.runs !== undefined) {
    const runs = body.runs;
    if (typeof runs !== 'number' || !Number.isInteger(runs) || runs < 1 || runs > 20) {
      throw new CheckpointRequestError(400, 'INVALID_ARGS', 'runs 必须是 1-20 的整数');
    }
    input.runs = runs;
  }
  let root: string | null = null;
  if (body.root !== undefined && body.root !== null) {
    if (typeof body.root !== 'string') {
      throw new CheckpointRequestError(400, 'INVALID_ROOT', 'root 必须是字符串（相对工作区的目录路径）');
    }
    root = body.root.trim() === '' ? null : body.root.trim();
  }
  return { root, input };
}

/** 快照错误码 → HTTP 状态：不存在 404，索引/快照损坏 500，其余 400。 */
export function toCheckpointError(code: string, message: string): CheckpointRequestError {
  if (code === 'CHECKPOINT_NOT_FOUND') return new CheckpointRequestError(404, code, message);
  if (code === 'CHECKPOINT_CORRUPT' || code === 'CHECKPOINT_SNAPSHOT_MISSING') {
    return new CheckpointRequestError(500, code, message);
  }
  return new CheckpointRequestError(400, code, message);
}

export interface CheckpointListResponse {
  ok: true;
  root: string;
  checkpoints: CheckpointRecord[];
  pending: number;
}

export interface CheckpointUndoResponse {
  ok: true;
  root: string;
  undone: CheckpointRecord[];
  files: UndoFileResult[];
  remainingBatches: number;
}

/** 列出某个工作区根的待撤销快照。 */
export async function listCheckpoints(
  store: CheckpointStore,
  workspaceRoot: string,
  requestedRoot: string | null,
  query: ListCheckpointsQuery,
): Promise<CheckpointListResponse> {
  const root = resolveWorkspaceRoot(workspaceRoot, requestedRoot);
  const [checkpoints, pending] = await Promise.all([store.list(query), store.pending(query.sessionId)]);
  return { ok: true, root: relativeRootLabel(workspaceRoot, root), checkpoints, pending };
}

/** 按 runId / 最近 N 批撤销改动，返回被恢复文件列表与行数变化。 */
export async function undoCheckpoints(
  store: CheckpointStore,
  workspaceRoot: string,
  requestedRoot: string | null,
  input: UndoInput,
): Promise<CheckpointUndoResponse> {
  const root = resolveWorkspaceRoot(workspaceRoot, requestedRoot);
  const result = await store.undo(input);
  return { ok: true, root: relativeRootLabel(workspaceRoot, root), ...result };
}
