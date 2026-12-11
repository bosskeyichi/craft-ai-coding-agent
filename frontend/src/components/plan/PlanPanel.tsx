/**
 * Plan → 确认 → 执行 工作流面板（Trae / Cursor 的计划模式）。
 *
 * 对标产品把「先出计划」藏在设置里，或者出完计划就自动开跑；这里把两侧都摊开：
 * 阶段分组、每步的工具 / 目标 / 预期、可选步骤与裁剪结果同屏，用户点确认才执行。
 *
 * 只读：面板不持行业务数据，任务与 trace 都由 props 给；不 fetch、不写盘，
 * 唯一出口是 onConfirm（把可 dispatch 的序列交回上层）与 onCancel。
 * 数据推导全在 lib/planUi.ts（纯函数），这里只管呈现与本地展开态。
 */
import { useMemo, useState } from 'react';
import { PLAN_EMPTY_HINT, buildPlanView, planSummaryLine, toExecutablePlan } from '../../lib/planUi';
import type { ExecutablePlanUi, PlanInput, PlanTraceInput, PlanView } from '../../lib/planUi';
import { PlanStepRow } from './PlanStepRow';
// 样式随组件自带：接线方只需渲染组件，不必再记得补一行 CSS import。
import './plan.css';

export interface PlanPanelProps {
  /** 任务描述：计划的输入，也是面板标题区的可读标题。 */
  task: string;
  /** 已有轨迹：给了就按真实轨迹反推计划，不给就按任务推导模板。 */
  trace?: PlanTraceInput | null;
  /** 最多几步，默认 8（与内核一致）。 */
  maxSteps?: number;
  /** 显式目标文件，优先于任务文本里的启发式提取。 */
  path?: string;
  /** 显式搜索字面量，优先于引号里的内容。 */
  keyword?: string;
  /** 验证命令，默认 npm run verify。 */
  verifyCommand?: string;
  /** 确认执行：回调可直接 dispatch 的序列（含被跳过的步骤与原因）。 */
  onConfirm?: (plan: ExecutablePlanUi, view: PlanView) => void;
  /** 取消：交回上层收起面板，不改任何状态。 */
  onCancel?: () => void;
  /** 默认跳过可选步骤；不传则面板自己持有该开关。 */
  skipOptional?: boolean;
  /** 收起阶段分组下的步骤明细，只看阶段骨架。 */
  compact?: boolean;
  className?: string;
}

export function PlanPanel({
  task,
  trace = null,
  maxSteps,
  path,
  keyword,
  verifyCommand,
  onConfirm,
  onCancel,
  skipOptional,
  compact = false,
  className,
}: PlanPanelProps) {
  const [expandedStep, setExpandedStep] = useState<number | null>(null);
  const [localSkipOptional, setLocalSkipOptional] = useState(false);

  const view = useMemo(() => {
    const input: PlanInput = { task, trace, maxSteps, path, keyword, verifyCommand };
    return buildPlanView(input);
  }, [task, trace, maxSteps, path, keyword, verifyCommand]);

  const skip = skipOptional ?? localSkipOptional;
  const executable = useMemo(() => toExecutablePlan(view, { skipOptional: skip }), [view, skip]);
  const empty = view.empty;
  const summary = planSummaryLine(view);
  const shell = 'wb-plan' + (empty ? ' is-empty' : '') + (className ? ' ' + className : '');

  return (
    <section className={shell} aria-label="执行计划" data-empty={empty ? 'true' : 'false'}>
      <header className="wb-plan-head">
        <span className="wb-plan-title">执行计划</span>
        <span className="wb-plan-meta">{summary}</span>
        {view.source === 'trace' ? (
          <span className="wb-plan-source" title="按已有轨迹反推，步骤与真实运行对齐">
            轨迹反推
          </span>
        ) : null}
      </header>

      <div className="wb-plan-task" title={view.task}>
        {view.task}
      </div>

      {empty ? (
        <div className="wb-plan-empty">
          <span className="wb-plan-empty-line">{PLAN_EMPTY_HINT}</span>
        </div>
      ) : (
        <div className="wb-plan-body">
          {view.stages.map((group) => (
            <section className="wb-plan-group" key={group.stage} data-stage={group.stage}>
              <header className="wb-plan-group-head">
                <span className="wb-plan-group-zh">{group.zh}</span>
                <span className="wb-plan-group-en">{group.en}</span>
                <span className="wb-plan-group-count">
                  {group.steps.length} 步 · 必经 {group.requiredCount}
                </span>
              </header>
              {compact ? null : (
                <ol className="wb-plan-steps">
                  {group.steps.map((step) => (
                    <PlanStepRow
                      key={step.index}
                      step={step}
                      expanded={expandedStep === step.index}
                      onToggle={(index) => setExpandedStep((prev) => (prev === index ? null : index))}
                    />
                  ))}
                </ol>
              )}
            </section>
          ))}
        </div>
      )}

      <footer className="wb-plan-foot">
        <label className="wb-plan-skip" htmlFor="wb-plan-skip-optional">
          <input
            id="wb-plan-skip-optional"
            type="checkbox"
            checked={skip}
            disabled={skipOptional !== undefined}
            onChange={(event) => setLocalSkipOptional(event.target.checked)}
          />
          跳过可选步骤
        </label>
        {executable.skipped.length > 0 ? (
          <span className="wb-plan-skipped">
            已跳过 {executable.skipped.length} 步：
            {executable.skipped.map((item) => item.tool).join(' / ')}
          </span>
        ) : (
          <span className="wb-plan-skipped">
            执行 {executable.steps.length} 步：{executable.sequence.join(' → ')}
          </span>
        )}
        <span className="wb-plan-actions">
          <button
            type="button"
            className="wb-plan-btn"
            onClick={() => onCancel?.()}
            disabled={!onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="wb-plan-btn is-primary"
            onClick={() => onConfirm?.(executable, view)}
            disabled={empty || executable.steps.length === 0 || !onConfirm}
          >
            确认并执行
          </button>
        </span>
      </footer>
    </section>
  );
}
