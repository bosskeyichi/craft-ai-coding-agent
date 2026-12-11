/**
 * 任务历史与 trace 分享的纯逻辑：把浏览器本地缓存快照摊平成历史条目，
 * 并提供「复制到剪贴板」与「下载文件」共用的同一份 JSON 文本。
 * 不发请求、不读服务端；localStorage 读写由调用方（App 或 HistoryPanel）负责。
 */
import type { AgentTrace } from './trace';
import { TRACE_VERSION } from './trace';
import type { PersistedSessionState, UiSnapshot } from './localCache';
import { fuzzyMatch } from './fuzzy';

/** 一条历史：缓存里某个会话最近一次任务及其 trace（trace 可能缺失）。 */
export interface TaskHistoryEntry {
  sessionId: string;
  task: string;
  runStatus: string;
  workspaceRoot: string;
  /** 快照保存时间；同一快照内各条目相同。 */
  savedAt: string;
  trace: AgentTrace | null;
  stepCount: number;
  failedSteps: number;
  /** 最后一次 bash 验证的退出码；没有验证结果时为 null。 */
  exitCode: number | null;
}

/** 形状校验：只认与 lib/trace.ts 同一套 schema 的 trace，坏数据当作没有 trace。 */
function traceOf(payload: unknown): AgentTrace | null {
  if (payload === null || typeof payload !== 'object') return null;
  const candidate = (payload as { trace?: unknown }).trace;
  if (candidate === null || typeof candidate !== 'object') return null;
  const trace = candidate as Partial<AgentTrace>;
  if (trace.version !== TRACE_VERSION) return null;
  if (!Array.isArray(trace.steps)) return null;
  if (trace.stepCount !== trace.steps.length) return null;
  return candidate as AgentTrace;
}

function exitCodeOf(payload: unknown): number | null {
  if (payload === null || typeof payload !== 'object') return null;
  const verification = (payload as { verification?: unknown }).verification;
  if (verification === null || typeof verification !== 'object') return null;
  const code = (verification as { exit_code?: unknown }).exit_code;
  return typeof code === 'number' ? code : null;
}

/**
 * 把快照里的会话状态摊平成历史列表：既没有任务文本也没有 trace 的会话跳过，
 * 顺序沿用快照内会话的插入顺序（localCache 按写入先后保留最近 8 个会话）。
 */
export function collectTaskHistory(snapshot: UiSnapshot | null): TaskHistoryEntry[] {
  if (!snapshot || !snapshot.states) return [];
  const savedAt = typeof snapshot.savedAt === 'string' ? snapshot.savedAt : '';
  const entries: TaskHistoryEntry[] = [];
  for (const [sessionId, state] of Object.entries(snapshot.states)) {
    if (state === null || typeof state !== 'object') continue;
    const persisted = state as PersistedSessionState;
    const trace = traceOf(persisted.payload);
    const task = typeof persisted.task === 'string' ? persisted.task.trim() : '';
    if (task === '' && trace === null) continue;
    const failed = trace && typeof trace.summary?.failed === 'number' ? trace.summary.failed : 0;
    entries.push({
      sessionId,
      task,
      runStatus: typeof persisted.runStatus === 'string' ? persisted.runStatus : '',
      workspaceRoot: typeof persisted.workspaceRoot === 'string' && persisted.workspaceRoot !== ''
        ? persisted.workspaceRoot
        : '.',
      savedAt,
      trace,
      stepCount: trace ? trace.stepCount : 0,
      failedSteps: failed,
      exitCode: exitCodeOf(persisted.payload),
    });
  }
  return entries;
}

/** 按任务文本（缺失时退回会话名）模糊过滤历史；空查询原样返回，不重排。 */
export function filterHistory(entries: TaskHistoryEntry[], query: string): TaskHistoryEntry[] {
  const needle = query.trim();
  if (needle === '') return entries;
  const scored: { entry: TaskHistoryEntry; score: number }[] = [];
  for (const entry of entries) {
    const hit = fuzzyMatch(entry.task === '' ? entry.sessionId : entry.task, needle)
      ?? fuzzyMatch(entry.sessionId, needle);
    if (hit) scored.push({ entry, score: hit.score });
  }
  return scored.sort((a, b) => b.score - a.score).map((hit) => hit.entry);
}

/** 分享与下载共用的 JSON 文本：两处同一份序列化，保证复制内容与文件逐字一致。 */
export function traceToJson(trace: AgentTrace): string {
  return JSON.stringify(trace, null, 2);
}

function safeName(value: string): string {
  const cleaned = value.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned === '' ? 'trace' : cleaned;
}

/** 下载文件名：带会话名，便于多个 trace 并排比对。 */
export function historyFileName(entry: TaskHistoryEntry): string {
  return `trace-${safeName(entry.sessionId)}.json`;
}

/** 旧浏览器回落：临时 textarea + execCommand，复制后立即移除节点。 */
function legacyCopy(value: string): boolean {
  if (typeof document === 'undefined') return false;
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', 'readonly');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  document.body.appendChild(area);
  let copied = false;
  try {
    area.select();
    copied = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    copied = false;
  }
  document.body.removeChild(area);
  return copied;
}

/**
 * 复制文本：优先 navigator.clipboard，权限被拒或旧浏览器回落到 execCommand。
 * 返回是否复制成功，由调用方决定 toast 文案（成功「已复制」/失败给下一步）。
 */
export async function copyText(value: string): Promise<boolean> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(value);
      return true;
    } catch {
      // 非安全上下文或用户拒绝授权：继续走回落路径。
    }
  }
  return legacyCopy(value);
}

/** 下载 trace 文件：内容与 traceToJson 完全一致，供未接 onDownload 的场景自立下载。 */
export function downloadTraceFile(trace: AgentTrace, fileName: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([traceToJson(trace)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}
