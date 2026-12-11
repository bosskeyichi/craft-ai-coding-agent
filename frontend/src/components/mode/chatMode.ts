/**
 * 对话模式（Ask / Plan / Craft）与「计划先确认再执行」的状态机。
 *
 * 照抄 CodeBuddy 官方事实（docs/对标产品实况资料.md §2）：
 * - 三模式 Ask（问答）/ Plan（规划）/ Craft（精编），切换入口在对话输入框下方；
 * - 快捷键 Windows Alt+I，macOS Cmd+I；
 * - Plan 模式默认「生成计划」开启：先拆解任务、需求不清时反问，
 *   用户点开始/确认后才执行——不能出完计划自动开跑。
 *
 * 本文件只有纯函数与常量，不碰 DOM、不发请求，便于单测直接覆盖。
 *
 * 唯一真源：Ask / Plan / Craft 的模式定义、顺序、快捷键判定与计划草稿转换都只在这里，
 * ide/ 目录不再保留第二份模式表（F2 回归：曾有两套模式条互不同步）。
 */
import { STAGE_NAMES } from '../../lib/innovationPipeline';
import type { Stage } from '../../lib/innovationPipeline';

export type ChatMode = 'ask' | 'plan' | 'craft';

export const CHAT_MODES: readonly ChatMode[] = ['ask', 'plan', 'craft'];

export interface ChatModeOption {
  id: ChatMode;
  /** 按钮上的文字，两字以内保证一排放得下。 */
  label: string;
  /** 悬浮说明：这个模式会做什么、不会做什么。 */
  hint: string;
  /** 图标名，取 common/icons 的既有图标，不新增图形。 */
  icon: 'chat' | 'command' | 'run';
}

export const CHAT_MODE_OPTIONS: readonly ChatModeOption[] = [
  { id: 'ask', label: '问答', hint: '只回答问题与解释代码，不改任何文件', icon: 'chat' },
  { id: 'plan', label: '规划', hint: '先拆解任务并给出计划，你确认后才开始执行', icon: 'command' },
  { id: 'craft', label: '精编', hint: '跨文件生成与改写，改完逐条列出改动', icon: 'run' },
];

export const DEFAULT_CHAT_MODE: ChatMode = 'craft';

/** 模式说明：找不到时退回 first，避免 UI 出现空白。 */
export function modeOption(mode: ChatMode): ChatModeOption {
  return CHAT_MODE_OPTIONS.find((item) => item.id === mode) ?? CHAT_MODE_OPTIONS[0];
}

/** 循环切到下一个模式：快捷键与命令面板共用同一份顺序。 */
export function nextChatMode(mode: ChatMode): ChatMode {
  const index = CHAT_MODES.indexOf(mode);
  return CHAT_MODES[(index + 1) % CHAT_MODES.length];
}

/** 计划里的一步（结构对齐 lib/planUi 的 PlanStepUi，只取生成确认卡需要的字段）。 */
export interface PlanDraftStepInput {
  stage: Stage;
  tool: string;
  goal: string;
  expect: string;
  required: boolean;
  args: Record<string, unknown>;
}

/**
 * 把结构化计划折成确认卡草稿：唯一转换点，App 与测试都用它。
 *
 * 步骤标题写成「[阶段] 工具：目标」，点开确认卡就能看懂要做什么；
 * 计划本身就是确认对象，因此不额外编造澄清问题（questions 为空数组）。
 */
export function planDraftFromSteps(task: string, steps: readonly PlanDraftStepInput[]): PlanDraft {
  const goal = typeof task === 'string' && task.trim() !== '' ? task.trim() : '未命名任务';
  return {
    goal,
    steps: steps.map((step, index) => {
      const stageLabel = STAGE_NAMES[step.stage]?.zh ?? step.stage;
      const path = typeof step.args.path === 'string' ? step.args.path : undefined;
      return {
        id: 'plan-step-' + String(index + 1),
        title: '[' + stageLabel + '] ' + step.tool + '：' + step.goal,
        why: '预期：' + step.expect + (step.required ? '' : '（可选步骤）'),
        ...(path === undefined ? {} : { files: [path] }),
      };
    }),
    questions: [],
  };
}

/** 快捷键判定：Alt+I（Windows/Linux）或 Cmd+I（macOS），CodeBuddy 官方键位。 */
export function isModeShortcut(event: {
  key: string;
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
}): boolean {
  if (event.key.toLowerCase() !== 'i') return false;
  // 带 Shift 的是浏览器原生「打开开发者工具」一类组合，不抢。
  if (event.shiftKey) return false;
  return Boolean(event.altKey || event.metaKey);
}

/**
 * 计划的三个相位。plan 模式下「拆解 → 等确认 → 执行」是单向的，
 * 只有用户显式确认才能从 review 进 running；这是 CodeBuddy 与 Roo Code Architect 的共同契约。
 */
export type PlanPhase = 'idle' | 'planning' | 'review' | 'running';

export interface PlanStep {
  id: string;
  /** 动词开头的一句话。 */
  title: string;
  /** 为什么需要这一步。 */
  why?: string;
  /** 涉及的文件或路径。 */
  files?: readonly string[];
}

export interface PlanQuestion {
  id: string;
  text: string;
  /** 可选项：点一下就把答案带回去。 */
  options?: readonly string[];
}

export interface PlanDraft {
  /** 一句话目标，来自用户原始需求。 */
  goal: string;
  steps: readonly PlanStep[];
  /** 需求不清时的反问；为空表示无需澄清，可直接确认。 */
  questions?: readonly PlanQuestion[];
}

/**
 * 计划相位流转的唯一入口。返回 null 表示这次流转不被允许，
 * 调用方据此保持原状——「出完计划自动开跑」在类型层就不可能发生。
 */
export function advancePlanPhase(phase: PlanPhase, event: 'start' | 'planned' | 'approve' | 'replan' | 'reset'): PlanPhase | null {
  switch (event) {
    case 'start':
      return phase === 'idle' || phase === 'review' ? 'planning' : null;
    case 'planned':
      return phase === 'planning' ? 'review' : null;
    case 'approve':
      return phase === 'review' ? 'running' : null;
    case 'replan':
      return phase === 'running' ? null : 'planning';
    case 'reset':
      return 'idle';
    default:
      return null;
  }
}

/** 只有 review 相位、且有步骤、且澄清问题都答完了，才允许确认执行。 */
export function canApprovePlan(phase: PlanPhase, draft: PlanDraft | null, answers: Record<string, string>): boolean {
  if (phase !== 'review' || !draft || draft.steps.length === 0) return false;
  const questions = draft.questions ?? [];
  return questions.every((question) => {
    const answer = answers[question.id];
    return typeof answer === 'string' && answer.trim() !== '';
  });
}

/** 还没答的澄清问题数量：UI 上直接显示「还有 N 个问题要确认」。 */
export function unansweredCount(draft: PlanDraft | null, answers: Record<string, string>): number {
  const questions = draft?.questions ?? [];
  return questions.filter((question) => {
    const answer = answers[question.id];
    return !(typeof answer === 'string' && answer.trim() !== '');
  }).length;
}

/** 把确认后的计划拼成一段可直接发送给 agent 的任务文本。 */
export function planToTaskText(draft: PlanDraft, answers: Record<string, string>): string {
  const lines: string[] = [draft.goal];
  const questions = draft.questions ?? [];
  if (questions.length > 0) {
    lines.push('', '已确认的前提：');
    for (const question of questions) {
      lines.push('- ' + question.text + ' → ' + (answers[question.id] ?? '（未回答）'));
    }
  }
  lines.push('', '按以下顺序执行，每步完成后继续下一步：');
  draft.steps.forEach((step, index) => {
    const no = String(index + 1).padStart(2, '0');
    const files = step.files && step.files.length > 0 ? '（' + step.files.join('、') + '）' : '';
    lines.push(no + '. ' + step.title + files);
  });
  return lines.join('\n');
}
