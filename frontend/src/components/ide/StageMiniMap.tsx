/**
 * 阶段流水线迷你图（超出对标产品的交互）：
 * 把五阶段折成一条 5 格窄条，常驻侧栏底部或状态条上方，
 * 一格一个阶段，格子填充比例表示该阶段步数占比，失败格用语义色点标出。
 *
 * 与 StagePipeline（主视图的完整版）共用同一份纯函数推导：同一份 steps 出同样的格。
 * 迷你图只显示形状，点一格把阶段回调给上层去跳主视图；不发请求。
 */
import { useMemo } from 'react';
import { PIPELINE_STAGES, STAGE_NAMES, buildPipeline } from '../../lib/innovationPipeline';
import type { PipelineStepLike, Stage, StageState } from '../../lib/innovationPipeline';
import '../../styles/ide.css';

interface Props {
  steps: readonly PipelineStepLike[];
  /** 流式进行中：最后到达的阶段按进行中渲染。 */
  live?: boolean;
  /** 高亮的阶段（与主视图联动）。 */
  highlightStage?: Stage | null;
  onSelectStage?: (stage: Stage) => void;
  /** 标题，默认「阶段推进」。 */
  title?: string;
  /** 是否显示右侧的总步数 / 失败数。 */
  showTotals?: boolean;
  className?: string;
}

const STATE_LABEL: Record<StageState, string> = {
  pending: '未开始',
  active: '进行中',
  done: '已完成',
  failed: '有失败步',
};

export function StageMiniMap(props: Props) {
  const { steps, live, highlightStage, onSelectStage, className } = props;
  const title = props.title ?? '阶段推进';
  const showTotals = props.showTotals !== false;
  const view = useMemo(() => buildPipeline(steps, { live: live === true }), [steps, live]);
  const max = Math.max(1, ...view.cells.map((cell) => cell.stepCount));

  return (
    <section className={'ide-minimap' + (className ? ' ' + className : '')} aria-label={title}>
      <header className="ide-minimap-head">
        <span className="ide-minimap-title">{title}</span>
        {showTotals ? (
          <span className="ide-minimap-totals">
            {view.totalSteps} 步
            {view.failedSteps > 0 ? ' · ' + view.failedSteps + ' 失败' : ''}
            {view.unknownStageSteps > 0 ? ' · ' + view.unknownStageSteps + ' 未归类' : ''}
          </span>
        ) : null}
      </header>
      <div className="ide-minimap-track" role="group" aria-label={title + ' 五阶段'}>
        {PIPELINE_STAGES.map((stage) => {
          const cell = view.cells.find((item) => item.stage === stage);
          const state: StageState = cell ? cell.state : 'pending';
          const count = cell ? cell.stepCount : 0;
          const ratio = Math.round((count / max) * 100);
          const names = STAGE_NAMES[stage];
          const body = (
            <>
              <span className="ide-minimap-fill" style={{ height: ratio + '%' }} aria-hidden="true" />
              <span className="ide-minimap-name">{names.zh}</span>
            </>
          );
          const label = names.zh + '：' + STATE_LABEL[state] + (count > 0 ? '，' + count + ' 步' : '');
          const active = highlightStage === stage;
          return onSelectStage ? (
            <button
              key={stage}
              type="button"
              className={'ide-minimap-cell ' + state + (active ? ' active' : '')}
              title={label}
              aria-label={label}
              aria-pressed={active}
              data-stage={stage}
              onClick={() => onSelectStage(stage)}
            >
              {body}
            </button>
          ) : (
            <span
              key={stage}
              className={'ide-minimap-cell ' + state + (active ? ' active' : '')}
              title={label}
              data-stage={stage}
            >
              {body}
            </span>
          );
        })}
      </div>
    </section>
  );
}
