/**
 * 五阶段引导：把「浏览 → 定位 → 理解 → 修改 → 验证」画成一条可读的循环，
 * 每格给出问什么 / 用什么工具 / 交什么 / 常见坑，让空白页本身就在教工作流。
 *
 * 只读：阶段名与工具名逐字取自 lib/innovationPipeline 与七工具边界，
 * 点击格子只切换本地高亮（需要外部联动时传 active + onSelect）。
 */
import { useState } from 'react';
import type { Stage } from '../../lib/innovationPipeline';
import { PIPELINE_STAGES, stageGuide, stageGuideSummary } from '../../lib/emptyKit';
import type { StageGuideCell } from '../../lib/emptyKit';
import { GuideToggle, useGuideCollapse } from './guideCollapse';
import './empty.css';

export interface StageGuideProps {
  /** 受控高亮；不传则由组件自己记住点击的格子。 */
  active?: Stage | null;
  /** 点格子：回调该格的引导内容。不传则只在组件内部高亮。 */
  onSelect?: (cell: StageGuideCell) => void;
  /** 标题右侧说明，默认一句话点到「循环」这件事。 */
  hint?: string;
  /** 是否显示下方详情条（问什么 / 交什么 / 常见坑），默认显示。 */
  showDetail?: boolean;
  /** 收起引导（受控）；传了就以外部为准，否则组件自己记住。 */
  collapsed?: boolean;
  /** 非受控初值；默认展开。 */
  defaultCollapsed?: boolean;
  /** 点收起 / 展开时回调下一状态。 */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** false 表示这一块不提供开关，始终展开。 */
  collapsible?: boolean;
  className?: string;
}

export function StageGuide({
  active = null,
  onSelect,
  hint = '五阶段是一条循环：验证失败就回到定位，不是从头再来',
  showDetail = true,
  collapsed,
  defaultCollapsed = false,
  onCollapsedChange,
  collapsible = true,
  className,
}: StageGuideProps) {
  const [picked, setPicked] = useState<Stage>(PIPELINE_STAGES[0]);
  const current: Stage = active ?? picked;
  const detail = stageGuide(current);
  const interactive = typeof onSelect === 'function' || active === null;
  const fold = useGuideCollapse({ collapsed, defaultCollapsed, onCollapsedChange, collapsible });
  // 收起只留当前那一格的一句话：阶段名 + 它问的问题 + 工具，点开再给全五格与详情条。
  const summary = stageGuideSummary(detail);

  function pick(stage: Stage): void {
    if (active === null) setPicked(stage);
    const cell = stageGuide(stage);
    if (onSelect) onSelect(cell);
  }

  return (
    <section
      className={(className ? className + ' ' : '') + 'wb-guide'}
      aria-label="五阶段引导"
      id="section-stage-guide"
      data-collapsed={fold.collapsed ? 'true' : 'false'}
    >
      <header className="wb-guide-head">
        <span className="wb-guide-title">五阶段循环</span>
        {fold.collapsed ? (
          <span className="wb-collapse-summary">{summary}</span>
        ) : (
          <span className="wb-guide-hint">{hint}</span>
        )}
        {fold.collapsible ? (
          <GuideToggle collapsed={fold.collapsed} label="五阶段引导" onToggle={fold.toggle} />
        ) : null}
      </header>

      {fold.collapsed ? null : (
      <>
      <ol className="wb-guide-loop">
        {PIPELINE_STAGES.map((stage, index) => {
          const cell = stageGuide(stage);
          return (
            <li key={stage} className="wb-guide-slot-item">
              <button
                type="button"
                className="wb-guide-slot"
                data-static={interactive ? 'false' : 'true'}
                data-active={stage === current ? 'true' : 'false'}
                aria-pressed={stage === current}
                disabled={!interactive}
                title={cell.question + ' · ' + cell.tools.join(' / ')}
                onClick={() => pick(stage)}
              >
                <span className="wb-guide-slot-top">
                  <span className="wb-guide-order">{String(index + 1).padStart(2, '0')}</span>
                  <span className="wb-guide-name">{cell.zh}</span>
                  <span className="wb-guide-en">{cell.en}</span>
                </span>
                <span className="wb-guide-question">{cell.question}</span>
                <span className="wb-guide-tools">{cell.tools.join(' / ')}</span>
              </button>
            </li>
          );
        })}
      </ol>

      <p className="wb-guide-loopback">
        <span className="wb-guide-loopback-line" aria-hidden="true" />
        <span>验证不通过 → 回到 02 定位重来</span>
        <span className="wb-guide-loopback-line" aria-hidden="true" />
      </p>

      {showDetail ? (
        <dl className="wb-guide-detail">
          <dt>交什么</dt>
          <dd>{detail.output}</dd>
          <dt>用什么</dt>
          <dd className="mono">{detail.tools.join(' / ')}</dd>
          <dt>常见坑</dt>
          <dd>{detail.pitfall}</dd>
        </dl>
      ) : null}
      </>
      )}
    </section>
  );
}

