/**
 * 审批卡模型与「后端审批记录 → 审批卡」的适配层。
 *
 * 为什么单独一层：
 * - StepApproval 是纯受控组件（props 进、回调出），它需要的卡片模型定义在这里，
 *   组件 import 类型而不是反向依赖，纯 .ts 层的规则因此可以被测试逐条断言；
 * - 后端 /api/approvals 的记录字段（tool / kind / title / impact / preview…）与卡片字段
 *   不完全同名，转换规则集中在这一个函数里，接线方不写分支。
 */
import type { WriteDiffPreview } from './diffRows';

/** 审批卡分类：会动文件的两类 + 执行命令 + 网络请求。 */
export type ApprovalKind = 'edit' | 'write' | 'bash' | 'network';

/** 一张待审批卡片：字段与后端 ApprovalRecord 对齐，只是把补丁单独摘出来。 */
export interface PendingApproval {
  id: string;
  kind: ApprovalKind;
  /** 一句话说明要做什么，动词开头。 */
  title: string;
  /** 目标文件或命令原文。 */
  target?: string;
  /** 影响范围提示，例如「新增 42 行 / 删除 3 行」。 */
  impact?: string;
  /** 产生这条请求的 agent 名。 */
  agent?: string;
  /**
   * write / edit 的落盘补丁预览（来自后端 approval 记录的 preview 字段）。
   * 有它时卡片里直接展开 DiffPanel：先看补丁，再点批准，避免「批准了才发现改错」。
   */
  preview?: WriteDiffPreview;
}

/** 后端 ApprovalRecord 的只读子集：前端不关心 status/createdAt 之外的内部字段。 */
export interface BackendApprovalRecord {
  id: string;
  tool: string;
  kind: string;
  title: string;
  target?: string;
  impact?: string;
  /** write / edit 的落盘补丁预览；bash 没有。 */
  preview?: WriteDiffPreview;
}

/** 工具 → 卡片分类：只有 write / edit / bash / network 四类。 */
function kindOf(record: BackendApprovalRecord): ApprovalKind {
  if (record.kind === 'write' || record.tool === 'write') return 'write';
  if (record.kind === 'bash' || record.tool === 'bash') return 'bash';
  if (record.kind === 'network') return 'network';
  return 'edit';
}

/** 一条后端记录 → 一张审批卡；preview 原样带过去，卡片里据此渲染补丁。 */
export function toPendingApproval(record: BackendApprovalRecord): PendingApproval {
  return {
    id: record.id,
    kind: kindOf(record),
    title: record.title,
    ...(record.target === undefined ? {} : { target: record.target }),
    ...(record.impact === undefined ? {} : { impact: record.impact }),
    ...(record.preview === undefined ? {} : { preview: record.preview }),
  };
}

/** 整条待批队列 → 审批卡队列；顺序原样保留（队首就是卡住 agent 的那条）。 */
export function toApprovalQueue(records: readonly BackendApprovalRecord[]): PendingApproval[] {
  return records.map(toPendingApproval);
}

/** 补丁存在时的提示：让「这条会改哪个文件、改多少行」在队列里就能看到。 */
export function approvalPreviewHint(record: BackendApprovalRecord): string {
  const preview = record.preview;
  if (!preview) return '没有补丁：这一步不是文件改动';
  return preview.path + '：+' + preview.additions + ' / -' + preview.deletions + ' 行';
}
