/**
 * 本地优先的浏览器缓存层：任务草稿、运行结果与终端输出保存在 localStorage，
 * 刷新或断网后仍可查看历史；重新联网由 online/offline 事件驱动状态条提示。
 * 只做纯 JSON 读写与事件订阅，不发任何请求、不新增端点。
 */
import { useEffect, useState } from 'react';
import { migrateSnapshot, nextMeta, shouldAcceptRemote } from './snapshotVersion';
import type { SnapshotMeta } from './snapshotVersion';

/** 快照在 localStorage 的键；跨标签页同步（lib/crossTab.ts）按它过滤 storage 事件。 */
export const SNAPSHOT_KEY = 'coding-agent-ui-snapshot-v1';

/**
 * 工作区作用域键：同一个 localStorage 里为每个工作区各留一份快照。
 *
 * 为什么要隔离（用户反馈）：打开 A 文件夹累计了 12 个会话，切到 B 文件夹时
 * 这些会话还在——对话与工作区没有对应关系。VS Code / Trae / WorkBuddy 的语义都是
 * 「一个工作区一份对话历史」：切换文件夹就是换一套对话，不是共享同一份。
 *
 * 用绝对路径的稳定哈希做键（不用完整路径）：路径里可能有中文、斜杠，
 * 直接当 key 既易撞上分隔符也不好读；32 位 FNV 足够区分本机上的工作区。
 */
export function snapshotKeyFor(workspaceRoot: string | null | undefined): string {
  const raw = (workspaceRoot ?? '').trim();
  if (!raw) return SNAPSHOT_KEY;
  return SNAPSHOT_KEY + '::' + fnv1a(raw);
}

/** 32 位 FNV-1a：短、确定、无依赖，只用于生成作用域键。 */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
const MAX_SESSIONS = 8;

/** 快照里允许持久化的会话状态：与 SessionUiState 结构一致（payload 保存完整 JSON）。 */
export interface PersistedSessionState {
  task: string;
  runStatus: string;
  payload: unknown;
  /** 对话视图消息历史；恢复时按数组形状校验，损坏项整体丢弃。 */
  chat?: unknown;
  terminal: Record<string, unknown>;
  workspaceRoot: string;
}

export interface UiSnapshot {
  /** 快照格式版本：旧快照（v1）没有该字段，读取时由 migrateSnapshot 补成 1 再升级到当前版本。 */
  version?: number;
  savedAt: string;
  /** savedAt 的毫秒等价物；跨标签页按时间裁决时用，旧快照缺失时为 0。 */
  savedAtMs?: number;
  /** 单调递增的修订号，每次写入 +1；旧快照为 0。 */
  rev?: number;
  /** 写入方标签页 id，用于修订号与时间戳都相同时的确定性裁决。 */
  origin?: string;
  streaming?: boolean;
  view?: string;
  /**
   * 这份快照属于哪个工作区（绝对路径）。
   * 读取时与当前工作区比对：不一致就当作「这个工作区还没有历史」，
   * 避免把别的文件夹的对话带过来。
   */
  scopeRoot?: string;
  workspaceRoot?: string;
  states?: Record<string, PersistedSessionState>;
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    // 隐私模式或存储被禁用：本地优先退化为仅内存，不影响功能。
    return null;
  }
}

/**
 * 读取上次保存的界面快照；JSON 损坏时清除并返回 null，不给渲染埋雷。
 *
 * scopeRoot 给了就按该工作区读（键带哈希），并且校验快照里记的 scopeRoot 是否一致：
 * 键一致但内容属于别的工作区（极端情况：哈希冲突、或旧版本写入过），一律当空处理。
 * 不传 scopeRoot 时退回全局键——兼容改造前写入的旧快照，不会让已有用户丢历史。
 */
export function loadUiSnapshot(scopeRoot?: string | null): UiSnapshot | null {
  const storage = safeStorage();
  if (!storage) return null;
  const key = snapshotKeyFor(scopeRoot);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    // 存储被禁用或配额异常：按「没有快照」处理，不影响界面。
    return null;
  }
  // 作用域键没内容时回退全局键：升级不丢老数据（只在未指定作用域时回退）。
  if (!raw && key !== SNAPSHOT_KEY) {
    try {
      raw = storage.getItem(SNAPSHOT_KEY);
    } catch {
      return null;
    }
  }
  if (!raw) return null;
  try {
    // 旧版（v1，没有 version 字段）与新版走同一套迁移：states / streaming / view 等字段一个不丢。
    const snapshot = migrateSnapshot(JSON.parse(raw)) as unknown as UiSnapshot | null;
    if (!snapshot) return null;
    // 作用域校验：快照记的是别的工作区，就不能拿它的对话冒充本工作区的历史。
    if (scopeRoot && snapshot.scopeRoot && snapshot.scopeRoot !== scopeRoot) return null;
    return snapshot;
  } catch {
    try { storage.removeItem(key); } catch { /* 忽略 */ }
    return null;
  }
}

/**
 * 保存界面快照：按字段合并，会话数超限时丢最旧的，写入失败静默。
 *
 * scopeRoot 决定写到哪一份：同一工作区反复存同一份，不同工作区各存各的。
 * 写入时把 scopeRoot 一起记下来，读取端据此校验归属。
 */
export function saveUiSnapshot(
  patch: Partial<Omit<UiSnapshot, 'version' | 'savedAt' | 'savedAtMs' | 'rev' | 'origin'>>,
  scopeRoot?: string | null,
): void {
  const storage = safeStorage();
  if (!storage) return;
  const base = loadUiSnapshot(scopeRoot) ?? { savedAt: '' };
  // 版本号 + 修订号 + 毫秒时间戳 + 写入方：其他标签页凭这四项裁决新旧，自己写入不会收到 storage 事件。
  const meta = nextMeta(base.rev ?? 0);
  const next: UiSnapshot = { ...base, ...patch, ...meta };
  // 记录归属：读取端用它挡住「别的工作区的历史」。
  if (scopeRoot) next.scopeRoot = scopeRoot;
  if (next.states && Object.keys(next.states).length > MAX_SESSIONS) {
    const keep = Object.keys(next.states).slice(-MAX_SESSIONS);
    const trimmed: Record<string, PersistedSessionState> = {};
    for (const key of keep) trimmed[key] = next.states[key];
    next.states = trimmed;
  }
  /*
   * 写入失败（最常见是配额耗尽 QuotaExceededError）不能静默。
   *
   * 真实风险：localStorage 通常只有 5MB，长对话很容易撑满。
   * 静默失败意味着用户以为对话存上了，下次打开却发现没了——
   * 这种「以为存了其实没存」比直接报错伤害大得多。
   *
   * 处理顺序：
   *   ① 先按上限裁掉最旧的会话再试一次（多数情况能救回来）；
   *   ② 仍失败则调用 onSaveFailed 通知上层（由界面提示用户清理）；
   *   ③ 无论如何都不抛错——保存失败不该让界面崩。
   */
  try {
    storage.setItem(snapshotKeyFor(scopeRoot), JSON.stringify(next));
    return;
  } catch {
    // 落到下面的降级路径。
  }
  // ① 只保留最近 3 个会话，尽量腾出空间再试。
  if (next.states && Object.keys(next.states).length > 3) {
    const keep = Object.keys(next.states).slice(-3);
    const trimmed: Record<string, PersistedSessionState> = {};
    for (const key of keep) trimmed[key] = next.states[key];
    try {
      storage.setItem(snapshotKeyFor(scopeRoot), JSON.stringify({ ...next, states: trimmed }));
      return;
    } catch {
      // 还是不行，进入上报分支。
    }
  }
  // ② 通知上层：让界面如实告诉用户「这次没存上」。
  try {
    onSaveFailed?.('本地存储空间不足，本次对话未能保存到浏览器缓存');
  } catch {
    // 回调异常不影响主流程。
  }
}

/**
 * 保存失败回调：由界面注册，用于如实提示用户（不静默）。
 * 设为模块级而不是参数，是为了不改动 saveUiSnapshot 现有的全部调用点。
 */
let onSaveFailed: ((reason: string) => void) | null = null;

/** 注册保存失败回调（传 null 取消）。 */
export function setSaveFailureHandler(handler: ((reason: string) => void) | null): void {
  onSaveFailed = handler;
}

/**
 * 跨标签页采纳：把 storage 事件带来的新值迁移、裁决后交给调用方。
 * 远端解析失败、不是对象，或修订号/时间戳不比本地新时返回 null（调用方保持现状）。
 */
export function acceptRemoteSnapshot(
  raw: string | null,
  local: UiSnapshot | null,
  scopeRoot?: string | null,
): UiSnapshot | null {
  if (raw === null) return null;
  let remote: UiSnapshot | null;
  try {
    remote = migrateSnapshot(JSON.parse(raw)) as unknown as UiSnapshot | null;
  } catch {
    return null;
  }
  if (remote === null) return null;
  /*
   * 作用域校验：只采纳属于同一工作区的远端快照。
   *
   * 快照按工作区分键后，另一个标签页可能正在别的文件夹里工作；
   * 若只比 rev 就采纳，A 工作区会把 B 工作区的对话摊到界面上——数据串台。
   * 两侧都有 scopeRoot 才比较：任一侧缺失（旧快照）时按可采纳处理，
   * 避免升级后老数据完全无法同步。
   */
  if (scopeRoot && remote.scopeRoot && remote.scopeRoot !== scopeRoot) return null;
  const localMeta: SnapshotMeta | null = local === null ? null : {
    version: local.version ?? 1,
    savedAt: local.savedAt,
    savedAtMs: local.savedAtMs ?? 0,
    rev: local.rev ?? 0,
    origin: local.origin ?? '',
  };
  const remoteMeta: SnapshotMeta = {
    version: remote.version ?? 1,
    savedAt: remote.savedAt,
    savedAtMs: remote.savedAtMs ?? 0,
    rev: remote.rev ?? 0,
    origin: remote.origin ?? '',
  };
  return shouldAcceptRemote(localMeta, remoteMeta) ? remote : null;
}

/** 清除快照：由「清除本地缓存」命令调用。 */
/**
 * 清除快照：scopeRoot 给了只清该工作区那一份，不给则清全局键。
 * 不把两者一起清：用户在 A 工作区点「清除本地缓存」，不该顺手抹掉 B 工作区的历史。
 */
export function clearUiSnapshot(scopeRoot?: string | null): void {
  const storage = safeStorage();
  if (!storage) return;
  try { storage.removeItem(snapshotKeyFor(scopeRoot)); } catch { /* 忽略 */ }
}

/** 在线状态：window 的 online/offline 事件驱动，断网时状态条提示历史来自本地缓存。 */
export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);
  return online;
}
