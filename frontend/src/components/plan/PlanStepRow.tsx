/**
 * 计划里的一步：一行读完「阶段 · 工具 · 目标 · 预期」，并能展开看预填参数。
 *
 * 只读展示，不持有状态（展开与否由父级受控），不发请求、不改计划。
 * 具名导出：PlanPanel 内部件，由上层接线，不进默认导出门禁。
 */
import { formatPlanArgs, stepTone } from '../../lib/planUi';
import type { PlanStepUi } from '../../lib/planUi';
import { STAGE_NAMES } from '../../lib/innovationPipeline';

export interface PlanStepRowProps {
  step: PlanStepUi;
  /** 展开时显示预填参数与触发条件。 */
  expanded?: boolean;
  onToggle?: (index: number) => void;
  /** 高亮：上层定位到某一步时用。 */
  focus?: boolean;
}

/** 可选步骤的触发条件与参数摘要，展开才显示，避免行高忽高忽低。 */
function detailOf(step: PlanStepUi): string {
  const args = formatPlanArgs(step.args);
  const when = step.when ? '触发条件：' + step.when : '';
  if (args && when) return when + ' · ' + args;
  return when || args || '这一步没有预填参数';
}

export function PlanStepRow({ step, expanded = false, onToggle, focus = false }: PlanStepRowProps) {
  const tone = stepTone(step);
  const stageZh = STAGE_NAMES[step.stage].zh;
  const classes =
    'wb-plan-step is-' + tone + (expanded ? ' is-open' : '') + (focus ? ' is-focus' : '');

  return (
    <li className={classes} data-step={step.index} data-tool={step.tool}>
      <button
        type="button"
        className="wb-plan-step-head"
        onClick={() => onToggle?.(step.index)}
        aria-expanded={expanded}
        aria-label={
          '第 ' + (step.index + 1) + ' 步 ' + step.tool + '，' + stageZh + '，' + step.goal
        }
        title={expanded ? '收起这一步的参数' : '展开这一步的参数'}
      >
        <span className="wb-plan-step-idx">{step.index + 1}</span>
        <span className="wb-plan-step-tool">{step.tool}</span>
        {step.required ? null : <span className="wb-plan-step-flag">可选</span>}
        <span className="wb-plan-step-goal">{step.goal}</span>
        <span className="wb-plan-step-caret" aria-hidden="true">
          {expanded ? '−' : '+'}
        </span>
      </button>
      <div className="wb-plan-step-expect">
        <span className="wb-plan-step-label">预期</span>
        <span className="wb-plan-step-expect-text">{step.expect}</span>
      </div>
      {expanded ? (
        <div className="wb-plan-step-detail">
          <span className="wb-plan-step-label">参数</span>
          <span className="wb-plan-step-detail-text">{detailOf(step)}</span>
          {step.observed ? (
            <span className={'wb-plan-step-observed' + (step.observed.ok ? '' : ' bad')}>
              {step.observed.ok ? '实际：' : '实际失败：'}
              {step.observed.text || '（无输出）'}
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
