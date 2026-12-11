/**
 * IDE 布局件统一出口：照 Trae / CodeBuddy / VS Code / Roo Code / Cline / aider-webui 的真实分区与交互。
 *
 * 全部具名导出、全部受控（props 进、回调出），只读、不发请求、不读存储；
 * 由 App.tsx 接线（本目录不自行挂载）。样式随组件自带（ide.css），接线方不必补 import。
 *
 * 分组：
 * - 导航骨架：ExplorerPane（资源管理器）、TabStrip（编辑器标签 + 横滚）、BreadcrumbBar（面包屑）
 * - 模式与状态：ModeAndAgents（多 agent 列表）、StatusBarEx（状态条分区）。
 *   Ask/Plan/Craft 模式条只有一份，在 components/mode（本目录不再重复定义）；
 *   工作模式只有 IDE 一种，本目录不提供任何工作模式开关。
 * - 流程与人审：PlanReview（计划确认后执行）、StepApproval（逐条审批 + 自动执行 + 输入锁，
 *   带写盘补丁时内嵌 DiffPanel 预览）、DiffPanel（落盘前补丁预览 + 确认/拒绝）、
 *   EditorGroups（编辑器组与可拖拽分栏）
 * - 创新：CommandHistory（命令留痕）、StageMiniMap（五阶段迷你图）
 */
export { ExplorerPane } from './ExplorerPane';
export type { ExplorerNode, ExplorerNodeKind, ExplorerPaneProps } from './ExplorerPane';
export { TabStrip } from './TabStrip';
export type { EditorTab, TabStripProps } from './TabStrip';
export { BreadcrumbBar } from './BreadcrumbBar';
export type { BreadcrumbBarProps, BreadcrumbSegment } from './BreadcrumbBar';
export { ModeAndAgents } from './ModeAndAgents';
export type { AgentEntry, AgentState, ModeAndAgentsProps } from './ModeAndAgents';
export { StatusBarEx } from './StatusBarEx';
export type { StatusBarExProps, StatusItem } from './StatusBarEx';
export { PlanReview } from './PlanReview';
export type { PlanPhase, PlanQuestion, PlanReviewProps, PlanTask } from './PlanReview';
export { StepApproval, LockedComposer } from './StepApproval';
export type { ApprovalKind, LockedComposerProps, PendingApproval, StepApprovalProps } from './StepApproval';
export { DiffPanel } from './DiffPanel';
export type { DiffPanelProps, DiffRow, DiffRowKind, WriteDiffPreview } from './DiffPanel';
export { diffStat, parsePatchRows } from './diffRows';
export { approvalPreviewHint, toApprovalQueue, toPendingApproval } from './approvalQueue';
export type { BackendApprovalRecord } from './approvalQueue';
export { EditorGroups } from './EditorGroups';
export type { EditorGroupPane, EditorGroupsProps } from './EditorGroups';
export { CommandHistory, matchCommand, relativeTime } from './CommandHistory';
export type { CommandHistoryEntry } from './CommandHistory';
export { StageMiniMap } from './StageMiniMap';
export { WelcomePane } from './WelcomePane';
export type { WelcomePaneProps, WelcomeShortcut } from './WelcomePane';
