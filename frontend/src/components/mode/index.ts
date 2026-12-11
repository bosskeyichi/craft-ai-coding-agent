/**
 * 对话模式出口：Ask / Plan / Craft 切换 + 计划确认。
 *
 * 全部受控（props 进、回调出），只读、不发请求、不读存储；
 * 由 ChatPanel 挂载在输入框下方，模式值与计划相位由上层持有。
 * 样式随组件自带（mode.css），接线方不必再补 import。
 */
export { default as ModeBar } from './ModeBar';
export type { ModeBarProps } from './ModeBar';
export { default as PlanConfirm } from './PlanConfirm';
export type { PlanConfirmProps } from './PlanConfirm';
export {
  CHAT_MODES,
  CHAT_MODE_OPTIONS,
  DEFAULT_CHAT_MODE,
  advancePlanPhase,
  canApprovePlan,
  isModeShortcut,
  modeOption,
  nextChatMode,
  planDraftFromSteps,
  planToTaskText,
  unansweredCount,
} from './chatMode';
export type {
  ChatMode,
  ChatModeOption,
  PlanDraft,
  PlanDraftStepInput,
  PlanPhase,
  PlanQuestion,
  PlanStep,
} from './chatMode';
export { default as StartupPrefsCard } from './StartupPrefs';
export type { StartupPrefsCardProps } from './StartupPrefs';
export {
  DEFAULT_STARTUP_PREFS,
  STARTUP_PREF_COPY,
  STARTUP_PREF_KEY,
  readStartupPrefs,
  shouldRestoreOnStartup,
  writeStartupPrefs,
} from './startup';
export type { StartupPrefs } from './startup';
