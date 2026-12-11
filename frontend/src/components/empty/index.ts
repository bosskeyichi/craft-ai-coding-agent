/**
 * 空状态组件统一出口：三个只读面板，用来把「对话 / 工作区」的大块空白填成信息。
 *
 * 三者都不发请求、不读存储，全部数据由上层通过 props 传入：
 * - QuickStart  示例任务卡，点击把 prompt 填进任务输入框
 * - RecentTasks 本地缓存里的最近任务，点击回填任务文本
 * - StageGuide  五阶段循环引导，点击切换说明
 *
 * 三块都支持「收起 / 展开引导」：本地状态、不持久化，收起后标题行留一行事实摘要。
 * 默认展开；传 collapsed 可受控，传 collapsible={false} 可关掉某一块的开关。
 *
 * 由 App.tsx 接线（本目录不自行挂载），接线方式见各组件 props 注释。
 * 样式随组件自带（empty.css），接线方不必再补一行 CSS import。
 */
export { QuickStart } from './QuickStart';
export type { QuickStartProps } from './QuickStart';
export { RecentTasks } from './RecentTasks';
export type { RecentTasksProps } from './RecentTasks';
export { StageGuide } from './StageGuide';
export type { StageGuideProps } from './StageGuide';
// 收起 / 展开开关：三件套共用一份实现，上层要自己做统一控制时可直接取用。
export { GuideToggle, useGuideCollapse } from './guideCollapse';
export type { GuideCollapseHandle, GuideCollapseOptions, GuideToggleProps } from './guideCollapse';
