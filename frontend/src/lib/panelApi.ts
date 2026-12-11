import type { OfflineOp } from './offlineQueue';

/**
 * 面板数据契约：把后端的技能描述、浏览器端的离线队列，映射成面板可以直接渲染的行。
 *
 * 边界：
 * - 只做纯函数映射，不发请求、不读 localStorage、不碰 DOM；
 * - 数据一律由调用方（App / captain 接线处）传入，面板本身只读；
 * - 输出是普通对象，可安全比较与断言。
 */

/** 技能结构，与后端 skill-registry 的 SkillDescriptor 对齐；前端不直接引用后端源码。 */
export interface SkillSummary {
  name: string;
  description: string;
  steps: readonly string[];
}

/** 一行技能：步骤已规整，附带覆盖范围与工具种类数。 */
export interface SkillRow {
  name: string;
  description: string;
  steps: string[];
  stepCount: number;
  /** 步骤里出现过的不重复工具名数量。 */
  toolCount: number;
  /** 首尾步骤，形如 list_dir → verify；空步骤给「—」。 */
  route: string;
}

/** 一行队列操作：时间已本地化，尝试次数单独标出。 */
export interface QueueRow {
  /** 队内序号，从 1 开始，重放按这个顺序走。 */
  seq: number;
  id: string;
  kind: string;
  label: string;
  time: string;
  attempts: number;
  /** 尝试过重放（attempts > 0）：这条曾经失败过。 */
  retried: boolean;
}

export interface SkillStats {
  skills: number;
  steps: number;
  /** 步数区间，如「3–5 步」；没有技能时为空串。 */
  span: string;
}

export interface QueueStats {
  total: number;
  /** 尝试过重放的条数，即曾经失败过的条数。 */
  retried: number;
  /** 出现过的操作种类，去重后按字典序。 */
  kinds: string[];
}

function pad(value: number): string {
  return value < 10 ? '0' + value : String(value);
}

/** 规整步骤：去掉空白与重复的空项，保留原顺序（顺序本身就是技能语义）。 */
function normalizeSteps(steps: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(steps)) return [];
  const normalized: string[] = [];
  for (const step of steps) {
    if (typeof step !== 'string') continue;
    const tool = step.trim();
    if (tool !== '') normalized.push(tool);
  }
  return normalized;
}

/**
 * 技能清单 → 表格行。入参容错：调用方拿到空数组、null 或坏条目都只会得到更少的行，不会抛错。
 * 顺序沿用调用方给的顺序（后端 listSkills 已按名称排序），这里不再重排，避免展示与数据源不一致。
 */
export function skillRows(skills: readonly SkillSummary[] | null | undefined): SkillRow[] {
  if (!Array.isArray(skills)) return [];
  const rows: SkillRow[] = [];
  for (const skill of skills) {
    if (skill === null || typeof skill !== 'object') continue;
    if (typeof skill.name !== 'string' || skill.name.trim() === '') continue;
    const steps = normalizeSteps(skill.steps);
    const tools = new Set(steps);
    rows.push({
      name: skill.name.trim(),
      description: typeof skill.description === 'string' ? skill.description.trim() : '',
      steps,
      stepCount: steps.length,
      toolCount: tools.size,
      route: steps.length === 0 ? '—' : steps[0] + ' → ' + steps[steps.length - 1],
    });
  }
  return rows;
}

/** 技能汇总：个数、总步数、步数区间。空清单返回 0/0/空串，调用方据此决定是否走空态。 */
export function skillStats(rows: readonly SkillRow[] | null | undefined): SkillStats {
  if (!Array.isArray(rows) || rows.length === 0) return { skills: 0, steps: 0, span: '' };
  let steps = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (const row of rows) {
    steps += row.stepCount;
    if (row.stepCount < min) min = row.stepCount;
    if (row.stepCount > max) max = row.stepCount;
  }
  return {
    skills: rows.length,
    steps,
    span: min === max ? min + ' 步' : min + '–' + max + ' 步',
  };
}

/** 入队时间：当天只显示时分秒，跨天补上「月-日」。坏时间原样返回，不吞掉原始值。 */
export function formatEnqueuedAt(iso: string, now: Date = new Date()): string {
  if (typeof iso !== 'string' || iso.trim() === '') return '时间未知';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const clock = pad(at.getHours()) + ':' + pad(at.getMinutes()) + ':' + pad(at.getSeconds());
  const sameDay = at.getFullYear() === now.getFullYear()
    && at.getMonth() === now.getMonth()
    && at.getDate() === now.getDate();
  return sameDay ? clock : pad(at.getMonth() + 1) + '-' + pad(at.getDate()) + ' ' + clock;
}

/** 尝试次数文案：0 次不写成「重试 0 次」，直接说没重试过。 */
export function attemptsLabel(attempts: number): string {
  const count = typeof attempts === 'number' && attempts > 0 ? Math.floor(attempts) : 0;
  return count === 0 ? '未重试' : '重试 ' + count + ' 次';
}

/** 离线队列 → 表格行。序号即重放顺序，空标签回退到 kind，避免出现空单元格。 */
export function queueRows(ops: readonly OfflineOp[] | null | undefined): QueueRow[] {
  if (!Array.isArray(ops)) return [];
  const rows: QueueRow[] = [];
  for (const op of ops) {
    if (op === null || typeof op !== 'object') continue;
    const attempts = typeof op.attempts === 'number' && op.attempts > 0 ? Math.floor(op.attempts) : 0;
    rows.push({
      seq: rows.length + 1,
      id: typeof op.id === 'string' ? op.id : '',
      kind: typeof op.kind === 'string' && op.kind !== '' ? op.kind : '未知',
      label: typeof op.label === 'string' && op.label !== '' ? op.label : op.kind,
      time: formatEnqueuedAt(op.enqueuedAt),
      attempts,
      retried: attempts > 0,
    });
  }
  return rows;
}

/** 队列汇总：总条数、曾经失败的条数、涉及的操作种类。 */
export function queueStats(rows: readonly QueueRow[] | null | undefined): QueueStats {
  if (!Array.isArray(rows) || rows.length === 0) return { total: 0, retried: 0, kinds: [] };
  const kinds = new Set<string>();
  let retried = 0;
  for (const row of rows) {
    kinds.add(row.kind);
    if (row.retried) retried += 1;
  }
  return { total: rows.length, retried, kinds: [...kinds].sort() };
}

/**
 * 重放按钮的提示：把「为什么现在点不了」或「点了会发生什么」说清楚，
 * 失败即停与余下保留是队列的真实语义，不是泛泛的「重试」。
 */
export function replayHint(pending: number, replaying: boolean, online: boolean): string {
  if (replaying) return '正在重放，完成后可再次重放';
  if (pending === 0) return '队列为空，无需重放';
  if (!online) return '当前离线，恢复在线后再重放';
  return '按入队顺序重放 ' + pending + ' 条，任一条失败即停，余下留在队列';
}
