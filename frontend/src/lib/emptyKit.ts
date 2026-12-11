/**
 * 空状态素材层：把「空白页」需要的三类只读素材整理成纯函数与常量。
 *
 * 边界：
 * - 不发请求、不读写 localStorage、不持有 React 状态；最近任务由调用方读本地缓存后裁剪成
 *   RecentTaskItem[] 传进来，本层才能在 Node 里直接单测。
 * - 阶段名逐字取自 lib/innovationPipeline 的 PIPELINE_STAGES / STAGE_NAMES，不新增阶段、
 *   不改七工具集合（list_dir / read / grep / edit / write / bash / web）。
 */
import type { Stage } from './innovationPipeline';
import { PIPELINE_STAGES, STAGE_NAMES } from './innovationPipeline';

/** 最近任务的一行：调用方从 lib/history 的 TaskHistoryEntry 裁剪出这几个字段即可。 */
export interface RecentTaskItem {
  /** 稳定标识（会话 id 或 会话 id + 时间戳），用作列表 key。 */
  id: string;
  /** 任务原文；空任务不进入列表。 */
  task: string;
  /** 收工状态原文（成功 / 失败 / 已中断…），归一判定交给 lib/statusKind。 */
  status: string;
  /** 该次任务走过的步数；0 表示快照里没有 trace。 */
  stepCount: number;
  /** 失败步数；大于 0 时行尾标红。 */
  failedSteps: number;
  /** 快照保存时间（ISO 字符串）；空串表示未知。 */
  savedAt: string;
  /** 当时的工作区 root，用于区分同名的多次任务。 */
  workspaceRoot: string;
}

/** 快速开始卡片：点一下就把 prompt 填进任务输入框。 */
export interface QuickStartExample {
  id: string;
  /** 卡片标题：一句动宾短语。 */
  title: string;
  /** 填入输入框的完整任务文本，自带验收口径，可直接运行。 */
  prompt: string;
  /** 这条任务主要落在五阶段的哪一环。 */
  stage: Stage;
  /** 会用到的主要工具，按执行顺序。 */
  tools: readonly string[];
}

/** 五阶段引导图的一格。 */
export interface StageGuideCell {
  stage: Stage;
  zh: string;
  en: string;
  /** 阶段序号，从 1 开始（给人看，不是下标）。 */
  order: number;
  /** 该阶段要回答的问题。 */
  question: string;
  /** 该阶段常用的工具子集。 */
  tools: readonly string[];
  /** 进入下一阶段前必须拿到的东西。 */
  output: string;
  /** 该阶段最常见的失败原因：看懂它就能读懂报错。 */
  pitfall: string;
}

/**
 * 五条示例任务：一条落在五阶段的一环，串起来正好是一条完整循环。
 * 任务文本按「做什么 → 在哪做 → 怎么算完成」写全，点进去就能直接运行。
 */
export const QUICK_START_EXAMPLES: readonly QuickStartExample[] = [
  {
    id: 'survey-tree',
    title: '摸清工作区结构',
    prompt: '列出工作区根目录的目录与文件，说明每个目录的职责，并指出程序入口文件。',
    stage: 'survey',
    tools: ['list_dir', 'read'],
  },
  {
    id: 'locate-symbol',
    title: '定位符号位置',
    prompt: '在 src 下搜索所有调用 grep 的位置，给出文件路径与行号，说明各自的上下文。',
    stage: 'locate',
    tools: ['grep', 'read'],
  },
  {
    id: 'understand-contract',
    title: '读懂工具边界',
    prompt: '阅读 README.md，说明本仓库允许的七工具边界与验收口径，并列出不可越界的地方。',
    stage: 'understand',
    tools: ['read'],
  },
  {
    id: 'modify-doc',
    title: '改一处文档',
    prompt: '把 README 里「运行方式」一节的命令改成当前真实的命令，只改这一节，改完说明改了哪几行。',
    stage: 'modify',
    tools: ['edit'],
  },
  {
    id: 'verify-suite',
    title: '跑一次验收',
    prompt: '执行一次类型检查与测试，贴出退出码、通过数与失败用例名，失败的用例说明原因。',
    stage: 'verify',
    tools: ['bash'],
  },
];

/**
 * 五阶段引导：每格给出「问什么 / 用什么 / 交什么 / 常见坑」。
 * 文案只做转述，不新造概念。
 */
export const STAGE_GUIDE: readonly StageGuideCell[] = [
  {
    stage: 'survey',
    zh: STAGE_NAMES.survey.zh,
    en: STAGE_NAMES.survey.en,
    order: 1,
    question: '工作区里有什么？入口在哪？',
    tools: ['list_dir', 'read'],
    output: '目录结构与关键文件清单',
    pitfall: '没看结构就动文件，改到了同名但无关的位置',
  },
  {
    stage: 'locate',
    zh: STAGE_NAMES.locate.zh,
    en: STAGE_NAMES.locate.en,
    order: 2,
    question: '要改的代码在哪一行？',
    tools: ['grep', 'read'],
    output: '文件路径 + 行号 + 命中上下文',
    pitfall: '只按文件名猜，同名的符号漏改一处',
  },
  {
    stage: 'understand',
    zh: STAGE_NAMES.understand.zh,
    en: STAGE_NAMES.understand.en,
    order: 3,
    question: '这段代码为什么这么写？',
    tools: ['read', 'bash'],
    output: '调用关系与现有约定',
    pitfall: '跳过周边约定，写出与既有风格冲突的实现',
  },
  {
    stage: 'modify',
    zh: STAGE_NAMES.modify.zh,
    en: STAGE_NAMES.modify.en,
    order: 4,
    question: '最小改动是什么？',
    tools: ['edit', 'write'],
    output: '一处可编译的补丁',
    pitfall: '顺手重构无关代码，把回归面放大',
  },
  {
    stage: 'verify',
    zh: STAGE_NAMES.verify.zh,
    en: STAGE_NAMES.verify.en,
    order: 5,
    question: '怎么证明它真的好了？',
    tools: ['bash'],
    output: '退出码为 0 的验证输出',
    pitfall: '只跑一条用例，没覆盖失败分支',
  },
];

/** 阶段顺序原样透出，组件与集成方共用一份，避免各写一遍 ['survey', ...]。 */
export { PIPELINE_STAGES };

/** 取某一格的引导内容；未知阶段返回第一格，调用方不必写空值分支。 */
export function stageGuide(stage: Stage): StageGuideCell {
  return STAGE_GUIDE.find((cell) => cell.stage === stage) ?? STAGE_GUIDE[0];
}

/** 任务文本单行化：压掉换行与连续空白，超长截断，用于列表行。 */
export function taskLabel(task: string, max = 56): string {
  const single = task.replace(/\s+/g, ' ').trim();
  if (single === '') return '（空任务）';
  if (single.length <= max) return single;
  return single.slice(0, Math.max(1, max - 1)) + '…';
}

/**
 * 相对时间：今天 / 昨天 / N 天前 / 具体日期。
 * 解析失败返回空串，调用方据此省略这一栏，而不是显示 Invalid Date。
 */
export function relativeTime(savedAt: string, now: number = Date.now()): string {
  if (typeof savedAt !== 'string' || savedAt === '') return '';
  const at = Date.parse(savedAt);
  if (Number.isNaN(at)) return '';
  const diff = now - at;
  if (diff < 0) return '刚刚';
  const minute = 60 * 1000;
  const day = 24 * 60 * minute;
  if (diff < minute) return '刚刚';
  if (diff < 60 * minute) return Math.floor(diff / minute) + ' 分钟前';
  if (diff < day) return Math.floor(diff / (60 * minute)) + ' 小时前';
  if (diff < 2 * day) return '昨天';
  if (diff < 30 * day) return Math.floor(diff / day) + ' 天前';
  return savedAt.slice(0, 10);
}

/* ===== 收起后的一行摘要 =====
 * 三件套共用同一条口径：收起不等于消失，标题行右侧补一句「这块现在是什么状态」。
 * 摘要是纯字符串推导，不读存储、不带 React，测试里可直接断言文案。
 */

/** 快速开始：收起时说明这块一共几条、当前露出几条。 */
export function quickStartSummary(
  examples: readonly QuickStartExample[],
  visible?: number,
): string {
  const total = examples.length;
  if (total === 0) return '没有可用示例';
  const shown = typeof visible === 'number' ? Math.min(Math.max(0, visible), total) : total;
  if (shown < total) return '显示 ' + shown + ' 条 · 共 ' + total + ' 条示例';
  return total + ' 条示例 · 覆盖 ' + PIPELINE_STAGES.length + ' 个阶段';
}

/** 最近任务：收起时给条数 + 最近一次时间 + 失败次数，不用点开就知道有没有踩过坑。 */
export function recentTasksSummary(
  rows: readonly RecentTaskItem[],
  limit?: number,
  now: number = Date.now(),
): string {
  const usable = rows.filter((item) => typeof item.task === 'string' && item.task.trim() !== '');
  if (usable.length === 0) return '本地缓存为空';
  const capped = typeof limit === 'number' ? Math.max(0, limit) : usable.length;
  const shown = Math.min(capped, usable.length);
  const head = shown < usable.length ? '显示 ' + shown + ' 条 · 共 ' + usable.length + ' 条' : usable.length + ' 条记录';
  let latest = '';
  let latestAt = Number.NEGATIVE_INFINITY;
  let failed = 0;
  for (const item of usable) {
    const at = Date.parse(item.savedAt);
    if (!Number.isNaN(at) && at > latestAt) {
      latestAt = at;
      latest = item.savedAt;
    }
    if (item.failedSteps > 0) failed += 1;
  }
  const when = latest === '' ? '' : relativeTime(latest, now);
  const parts = [head];
  if (when !== '') parts.push('最近 ' + when);
  if (failed > 0) parts.push('失败 ' + failed + ' 次');
  return parts.join(' · ');
}

/** 五阶段引导：收起时保留「当前停在哪一格 + 该格问什么」，细节展开后再看。 */
export function stageGuideSummary(cell: StageGuideCell): string {
  return (
    String(cell.order).padStart(2, '0') +
    ' ' +
    cell.zh +
    ' · 问「' +
    cell.question +
    '」 · ' +
    cell.tools.join(' / ')
  );
}

/**
 * 最近任务归一：丢掉空任务、按保存时间倒序、截断到 limit 条。
 * 时间解析失败的条目排在末尾并保持原有顺序——宁可显示在下面，也不静默丢弃。
 */
export function normalizeRecentTasks(
  items: readonly RecentTaskItem[],
  limit = 5,
): RecentTaskItem[] {
  const usable = items.filter((item) => typeof item.task === 'string' && item.task.trim() !== '');
  const stamp = (item: RecentTaskItem): number => {
    const at = Date.parse(item.savedAt);
    return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
  };
  const sorted = usable
    .map((item, index) => ({ item, index, at: stamp(item) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : b.at - a.at))
    .map((row) => row.item);
  return sorted.slice(0, Math.max(0, limit));
}
