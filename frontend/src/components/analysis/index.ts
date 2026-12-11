/**
 * 分析类视图出口：运行结果、步骤卡片、Trace 回放、Trace 对比、宿主事件。
 *
 * 说明：这些文件仍物理位于 components/ 根目录——tests/web-ui.test.ts 与
 * tests/frontend.test.ts 按 'components/<Name>.tsx' 静态断言路径。
 * barrel 只收敛引入面：App 与后续新视图都从这里取，避免散落的深路径。
 */
export { default as RunResult, Timeline, TraceSummary } from '../RunResult';
export type { TimelineItem, TraceSummaryProps } from '../RunResult';
export { default as StepCard } from '../StepCard';
export { default as ReplayPanel } from '../ReplayPanel';
export { default as ComparePanel } from '../ComparePanel';
export { default as HostEventsPanel } from '../HostEventsPanel';
export { default as UndoChangePanel } from '../UndoChangePanel';
export type { UndoChangePanelProps } from '../UndoChangePanel';
