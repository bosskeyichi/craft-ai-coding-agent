/**
 * 会话分支树（超出对标产品的交互）：
 * 一条 trace 里「收工后回改」会把阶段位置重新拉回 modify / verify。
 * 把每次后退当成一次 replan，就能在同一张图上画出主线与被放弃的尝试，
 * 而不是让用户在几百条步骤卡里自己回溯。
 *
 * 空态不留白：没有步骤时给出三行引导（回改怎么被识别、何时出现分叉、
 * 点节点能做什么），首屏即可知道这块面板将来会长出什么。
 *
 * 只读：分叉判定在 lib/innovationTrace.ts（纯函数），组件只负责呈现与回调。
 */
import { useMemo } from 'react';
import type { TraceStep } from '../../lib/trace';
import { MAX_BRANCHES, branchSummary, buildBranchTree, locateStep } from '../../lib/innovationTrace';
// 与 StagePipeline 共用同一份样式：两个面板同屏出现时按同一套节奏排布。
import './innovation.css';

export interface SessionBranchProps {
  steps: readonly TraceStep[];
  /** 当前选中的步号（受控）；点任意节点时回调，供步骤列表与流水线同步。 */
  selectedStep?: number | null;
  onSelectStep?: (index: number) => void;
  /** 收起被放弃分支的步骤明细，只留一行摘要。 */
  collapseDropped?: boolean;
  className?: string;
}

const OUTCOME_LABEL = {
  ok: '完成',
  failed: '有失败',
  pending: '未收口',
} as const;

/** 空态引导：只讲规则，不喊口号；三行对应「怎么判 → 什么时候有 → 点了会怎样」。 */
const EMPTY_GUIDE: readonly string[] = [
  '阶段位置后退一次，记作一次回改分叉',
  '跑过一次之后，主线与被放弃的尝试会并排留在这里',
  '点任意节点，跳回它在步骤流里的原位置',
];

export function SessionBranch({
  steps,
  selectedStep = null,
  onSelectStep,
  collapseDropped = false,
  className,
}: SessionBranchProps) {
  const tree = useMemo(() => buildBranchTree(steps), [steps]);
  const located = useMemo(() => locateStep(tree, selectedStep), [tree, selectedStep]);
  const visible = tree.nodes.filter((node) => node.id === 0 || node.id <= MAX_BRANCHES);
  const empty = tree.totalSteps === 0;

  const summary = empty
    ? '还没有步骤'
    : tree.branchCount === 0
      ? tree.totalSteps + ' 步 · 未回改'
      : tree.totalSteps + ' 步 · 回改 ' + tree.branchCount + ' 次 · 放弃 ' + tree.droppedSteps + ' 步';

  return (
    <section
      className={(className ? className + ' ' : '') + 'wb-branch' + (empty ? ' is-empty' : '')}
      aria-label="会话分支树"
      data-empty={empty ? 'true' : 'false'}
    >
      <header className="wb-branch-head">
        <span className="wb-branch-title">会话分支</span>
        <span className="wb-branch-meta">{summary}</span>
        {tree.overflow > 0 ? (
          <span className="wb-branch-meta bad" title={'分叉数量超过上限，只展开前 ' + MAX_BRANCHES + ' 条'}>
            另有 {tree.overflow} 次回改未展开
          </span>
        ) : null}
      </header>

      {empty ? (
        <ul className="wb-branch-empty">
          {EMPTY_GUIDE.map((line, position) => (
            <li className="wb-branch-empty-line" key={line}>
              <span className="wb-branch-empty-idx">{position + 1}</span>
              {line}
            </li>
          ))}
        </ul>
      ) : (
        <ol className="wb-branch-lanes">
          {visible.map((node) => {
            const isMain = node.id === tree.mainId;
            const collapsed = !isMain && collapseDropped;
            return (
              <li
                className={'wb-branch-lane' + (isMain ? ' is-main' : '') + ' is-' + node.outcome}
                key={node.id}
                data-branch={node.id}
              >
                <div className="wb-branch-rail" aria-hidden="true">
                  <span className="wb-branch-dot" />
                </div>
                <div className="wb-branch-body">
                  <div className="wb-branch-line">
                    <span className="wb-branch-name">{node.label}</span>
                    <span className={'wb-branch-badge is-' + node.outcome}>{OUTCOME_LABEL[node.outcome]}</span>
                    <span className="wb-branch-sum">{branchSummary(node)}</span>
                    {isMain ? null : <span className="wb-branch-from">自第 {node.parentStep} 步回改</span>}
                  </div>
                  <div className="wb-branch-steps">
                    {collapsed ? (
                      <span className="wb-branch-folded">已收起 {node.stepCount} 步</span>
                    ) : (
                      node.steps.map((step) => (
                        <button
                          type="button"
                          key={step.index}
                          className={
                            'wb-branch-step' +
                            (step.ok ? '' : ' bad') +
                            (located !== null && located.branchId === node.id && selectedStep === step.index
                              ? ' is-focus'
                              : '')
                          }
                          onClick={() => onSelectStep?.(step.index)}
                          title={
                            '#' +
                            step.index +
                            ' ' +
                            step.tool +
                            (step.stage ? ' · ' + step.stage : '') +
                            (step.ok ? ' · ok' : ' · ' + (step.errorCode ?? 'failed'))
                          }
                          aria-label={'第 ' + step.index + ' 步 ' + step.tool + (step.ok ? ' 成功' : ' 失败')}
                        >
                          <em>{step.index}</em>
                          <span className="wb-branch-tool">{step.tool}</span>
                          <span className="wb-branch-stage">{step.stage ?? '—'}</span>
                          {step.ok ? null : <span className="wb-branch-err">{step.errorCode ?? 'FAILED'}</span>}
                        </button>
                      ))
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
