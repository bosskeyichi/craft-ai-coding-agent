/**
 * 快照版本与时间戳：写入带版本号、修订号（rev）与来源标签页（origin），
 * 读取时把旧版快照（v1，没有 version 字段）就地迁移到当前版本，字段一个不丢。
 * 这里只做纯计算与结构校验，不碰 localStorage —— 存取由 lib/localCache.ts 负责。
 */

/** 当前快照格式版本。v1 是历史格式（无 version 字段）；v2 起带 version/savedAtMs/rev/origin。 */
export const SNAPSHOT_VERSION = 2;

/** 快照元信息：每次写入都刷新，读取方据此裁决新旧。 */
export interface SnapshotMeta {
  version: number;
  /** ISO 时间；旧快照缺失时为空串，由调用方按「未知」显示。 */
  savedAt: string;
  /** 毫秒时间戳，跨标签页按时间裁决时用；旧快照缺失时为 0。 */
  savedAtMs: number;
  /** 单调递增的修订号；旧快照按 0 处理。 */
  rev: number;
  /** 写入方标签页 id，用来忽略自己写入触发的 storage 事件。 */
  origin: string;
}

export type SnapshotRecord = SnapshotMeta & Record<string, unknown>;

const TAB_ID_KEY = 'coding-agent-tab-id';
let cachedTabId = '';

/** 当前标签页 id：会话级唯一，刷新后保持，关闭标签页即失效。 */
export function tabId(): string {
  if (cachedTabId !== '') return cachedTabId;
  if (typeof window === 'undefined') {
    cachedTabId = 'tab-local';
    return cachedTabId;
  }
  try {
    const existing = window.sessionStorage.getItem(TAB_ID_KEY);
    if (existing !== null && existing !== '') {
      cachedTabId = existing;
      return cachedTabId;
    }
    const created = 'tab-' + Math.random().toString(36).slice(2, 10);
    window.sessionStorage.setItem(TAB_ID_KEY, created);
    cachedTabId = created;
    return cachedTabId;
  } catch {
    // 会话存储被禁用：退化为进程内固定 id，跨标签页仍然只在同一页面内自洽。
    cachedTabId = 'tab-local';
    return cachedTabId;
  }
}

/** 生成下一次写入用的元信息：rev 在旧值上 +1，时间戳取当前时刻。 */
export function nextMeta(prevRev: number, at: Date = new Date()): SnapshotMeta {
  const rev = Number.isFinite(prevRev) && prevRev > 0 ? Math.floor(prevRev) + 1 : 1;
  return { version: SNAPSHOT_VERSION, savedAt: at.toISOString(), savedAtMs: at.getTime(), rev, origin: tabId() };
}

/** 只认普通对象；数组与 null 都不算快照记录。 */
export function isSnapshotRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * 把任意来源的快照迁移成当前版本。
 * - v2（带 version）：原样保留，缺失字段补默认值。
 * - v1（无 version，历史快照）：version 记为 1 后升级，states/streaming/view 等字段全部保留，
 *   并补出 savedAtMs（从 savedAt 解析，解析不出来时为 0）与 rev=0。
 * - 不是对象：返回 null，调用方按「没有快照」处理，不覆盖已有数据。
 */
export function migrateSnapshot(raw: unknown): SnapshotRecord | null {
  if (!isSnapshotRecord(raw)) return null;
  const version = positiveInteger(raw.version, 1);
  const savedAt = typeof raw.savedAt === 'string' ? raw.savedAt : '';
  const parsed = savedAt === '' ? 0 : Date.parse(savedAt);
  const savedAtMs = typeof raw.savedAtMs === 'number' && Number.isFinite(raw.savedAtMs)
    ? raw.savedAtMs
    : (Number.isFinite(parsed) ? parsed : 0);
  const rev = typeof raw.rev === 'number' && Number.isFinite(raw.rev) ? Math.floor(raw.rev) : 0;
  const origin = typeof raw.origin === 'string' ? raw.origin : '';
  return { ...raw, version, savedAt, savedAtMs, rev, origin };
}

/**
 * 跨标签页裁决：远端快照是否比本地更新。
 * 先比 rev（同一写入方连续写必然递增），rev 相同时比毫秒时间戳，再相同则比标签页 id 保持确定性。
 */
export function shouldAcceptRemote(local: SnapshotMeta | null, remote: SnapshotMeta): boolean {
  if (local === null) return true;
  if (remote.rev !== local.rev) return remote.rev > local.rev;
  if (remote.savedAtMs !== local.savedAtMs) return remote.savedAtMs > local.savedAtMs;
  return remote.origin !== local.origin && remote.origin > local.origin;
}
