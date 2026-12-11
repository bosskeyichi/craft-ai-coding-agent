/**
 * 启动偏好：默认「干净启动」，只显示空态；用户显式开启后才恢复上次快照。
 *
 * 背景：本地优先快照恢复是设计能力，但默认每次启动都把上次的会话、终端输出、
 * 视图全铺回来，看起来像「一打开就一堆东西」。这里把「是否恢复」做成显式开关：
 * - 默认关闭：启动只渲染空态，不读快照、不写快照覆盖；
 * - **不删除任何本地缓存数据**：快照原样留在 localStorage，开关打开即恢复；
 * - 另给一个明确的「清除本地快照」动作，由用户主动触发才真的删。
 *
 * 纯函数 + 一个 storage 适配器，便于单测与无 storage 环境降级。
 */

/** 偏好键：与快照键分开，避免「清缓存」时把用户的启动偏好一起清掉。 */
export const STARTUP_PREF_KEY = 'coding-agent-startup-pref-v1';

export interface StartupPrefs {
  /**
   * 启动时是否恢复上次快照。
   * 默认 false —— 需求方要的「干净启动」。
   */
  restoreSnapshot: boolean;
}

export const DEFAULT_STARTUP_PREFS: StartupPrefs = { restoreSnapshot: false };

/**
 * 取 localStorage 的最小形状。不写 `window` 字面量：根 tsconfig 不带 DOM lib，
 * 后端与测试也会直连这个模块，用 globalThis 窄接口才能两边都通过类型检查。
 */
interface PrefStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function safeStorage(): PrefStorage | null {
  try {
    const store = (globalThis as { localStorage?: PrefStorage }).localStorage;
    return store ?? null;
  } catch {
    // 隐私模式或存储被禁用：偏好退化为默认值，不影响启动。
    return null;
  }
}

/**
 * 读取启动偏好。任何异常（隐私模式、坏 JSON、字段类型不对）都退回默认值，
 * 绝不因为读偏好失败而让启动流程中断。
 */
export function readStartupPrefs(): StartupPrefs {
  const storage = safeStorage();
  if (!storage) return { ...DEFAULT_STARTUP_PREFS };
  let raw: string | null = null;
  try {
    raw = storage.getItem(STARTUP_PREF_KEY);
  } catch {
    return { ...DEFAULT_STARTUP_PREFS };
  }
  if (!raw) return { ...DEFAULT_STARTUP_PREFS };
  try {
    const parsed = JSON.parse(raw) as Partial<StartupPrefs> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_STARTUP_PREFS };
    return {
      restoreSnapshot:
        typeof parsed.restoreSnapshot === 'boolean' ? parsed.restoreSnapshot : DEFAULT_STARTUP_PREFS.restoreSnapshot,
    };
  } catch {
    return { ...DEFAULT_STARTUP_PREFS };
  }
}

/** 写入启动偏好；失败静默（存储被禁用时偏好只在内存生效）。 */
export function writeStartupPrefs(prefs: StartupPrefs): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(STARTUP_PREF_KEY, JSON.stringify({ restoreSnapshot: Boolean(prefs.restoreSnapshot) }));
  } catch {
    /* 配额或禁用：忽略，不打断交互 */
  }
}

/**
 * 启动时的唯一判定入口：是否应该恢复快照。
 * 恢复逻辑（App.tsx）只该问这一句，不要各自读 localStorage。
 */
export function shouldRestoreOnStartup(prefs: StartupPrefs = readStartupPrefs()): boolean {
  return prefs.restoreSnapshot === true;
}

/** 开关文案：给设置面板与命令面板共用，避免两处措辞漂移。 */
export const STARTUP_PREF_COPY = {
  title: '启动时恢复上次会话',
  on: '开启后，刷新或重启会把上次的会话、终端输出与视图恢复回来。',
  off: '默认关闭：每次启动只显示空态；本地快照仍然保留，随时可以打开开关恢复。',
  /** 关闭态下仍要说明缓存没被删，否则用户以为数据丢了。 */
  keepNote: '关闭不会删除本地缓存，只是不自动恢复。',
} as const;