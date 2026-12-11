/**
 * 五阶段流水线（超出对标产品的交互）：
 * Trae / VS Code 只在对话里堆「工具调用卡片」，看不出这一步属于
 * 浏览 / 定位 / 理解 / 修改 / 验证的哪一环，也看不出哪一环被绕过。
 * 这里把一条 trace 折成 5 个格子：实时高亮、工具构成、体量、失败码同屏，
 * 点击格子可跳到该阶段末步，供运行结果与分支树联动。
 *
 * 空态也是产品：没有步骤时照样铺满五格骨架，每格标出该阶段会用到哪些工具，
 * 首屏就能读懂这条流水线的形状，而不是等一次运行才长出来。
 *
 * 失败热点：同一错误码按「阶段 × 工具」聚合，一次点击回到第一次撞上的那一步；
 * 对标产品把失败摊在步骤流里，只能一条条翻。
 *
 * 只读：不持有业务状态，全部由 props 推导（buildPipeline / buildHotspots 是纯函数）。
 * 导出形态是具名导出：App.tsx 由领导接线，具名导出便于按需挂载，
 * 也让 tests/innovation.test.ts 的消费方断言有稳定锚点。
 */
import { useMemo, useState } from 'react';
import type { TraceStep } from '../../lib/trace';
import {
  PIPELINE_EMPTY_HINT,
  STAGE_TOOLS,
  asStage,
  buildHotspots,
  buildPipeline,
  formatBytes,
  formatDuration,
} from '../../lib/innovationPipeline';
// 样式随组件自带：接线方（App.tsx）只需渲染组件，不必再记得补一行 CSS import。
import './innovation.css';
import type { FailureHotspot, Stage, StageCell } from '../../lib/innovationPipeline';

export interface StagePipelineProps {
  steps: readonly TraceStep[];
  /** 流式进行中：最后到达的阶段显示为进行中，收工后整条按已完成。 */
  live?: boolean;
  /** 外部选中的阶段（例如会话分支树上点的那一步），用于同步高亮。 */
  highlightStage?: string | null;
  /** 点某个阶段：回调该阶段末步号，由上层决定跳到哪张步骤卡。 */
  onSelectStage?: (cell: StageCell) => void;
  /** 点失败热点：回调第一次撞上该错误码的步号；不传则热点只读。 */
  onSelectStep?: (index: number) => void;
  /**
   * 点失败热点后的完整回执：给了聚合项与它落到的阶段格（未标注阶段时为 null）。
   * 上层要自己联动别的面板时用这个，不必再按 step 号反查阶段。
   */
  onHotspotSelect?: (hotspot: FailureHotspot, cell: StageCell | null) => void;
  /** 关闭「点热点自动高亮对应格子」的内部联动；默认开启。 */
  hotspotLink?: boolean;
  /** 失败热点最多列几条，默认 3；传 0 表示全部展开。 */
  hotspotLimit?: number;
  /** 当前运行已耗时（毫秒）；不传则只在标题右侧显示步数与进度。 */
  elapsedMs?: number;
  className?: string;
}

const STATE_LABEL: Record<StageCell['state'], string> = {
  pending: '未开始',
  active: '进行中',
  done: '已完成',
  failed: '有失败',
};

const STAGE_LABEL: Record<string, string> = {
  survey: '浏览',
  locate: '定位',
  understand: '理解',
  modify: '修改',
  verify: '验证',
};

export function StagePipeline({
  steps,
  live = false,
  highlightStage = null,
  onSelectStage,
  onSelectStep,
  onHotspotSelect,
  hotspotLink = true,
  hotspotLimit = 3,
  elapsedMs,
  className,
}: StagePipelineProps) {
  const view = useMemo(
    () =>
      buildPipeline(
        steps.map((step) => {
          const ok = step.result?.ok === true;
          const text = typeof step.result?.text === 'string' ? step.result.text : '';
          return {
            index: step.index,
            stage: step.stage ?? null,
            tool: step.tool,
            ok,
            errorCode: ok ? undefined : (step.result?.error?.code ?? 'FAILED'),
            bytes: text.length,
          };
        }),
        { live },
      ),
    [steps, live],
  );

  const hotspots = useMemo(
    () =>
      buildHotspots(
        steps.map((step) => {
          const ok = step.result?.ok === true;
          return {
            index: step.index,
            stage: step.stage ?? null,
            tool: step.tool,
            ok,
            errorCode: ok ? undefined : (step.result?.error?.code ?? 'FAILED'),
          };
        }),
      ),
    [steps],
  );

  const empty = view.totalSteps === 0;
  const shownHotspots = hotspotLimit > 0 ? hotspots.slice(0, hotspotLimit) : hotspots;

  // 点热点造成的联动高亮：只记「哪一格 + 是哪条热点」，再点同一条即取消。
  // 受控的 highlightStage 优先——上层给了阶段就以外部为准，不让内部偷偷抢焦点。
  const [linked, setLinked] = useState<{ key: string; stage: Stage } | null>(null);
  const focusStage: Stage | null = highlightStage !== null ? asStage(highlightStage) : (linked?.stage ?? null);
  const focusSource = highlightStage !== null ? 'external' : linked === null ? 'none' : 'hotspot';
  const focusCell = focusStage === null ? null : view.cells.find((cell) => cell.stage === focusStage) ?? null;

  const headline = empty
    ? '未开始'
    : view.failedSteps > 0
      ? '失败 ' + view.failedSteps + ' 步'
      : live
        ? '执行中'
        : '全部通过';

  /** 一条热点的稳定键：与列表渲染用的 key 同一口径，保证「再点一次取消」判定一致。 */
  function hotspotKey(item: FailureHotspot): string {
    return item.code + '|' + String(item.stage) + '|' + item.tool;
  }

  function pickHotspot(item: FailureHotspot) {
    const cell = item.stage === null ? null : (view.cells.find((entry) => entry.stage === item.stage) ?? null);
    // 联动高亮：先亮格子，再交给上层跳步骤——两件事都能独立成立，不互相 early-return。
    if (hotspotLink && item.stage !== null) {
      const key = hotspotKey(item);
      const stage = item.stage;
      setLinked((prev) => (prev !== null && prev.key === key ? null : { key, stage }));
    }
    if (typeof onSelectStep === 'function') onSelectStep(item.firstIndex);
    else if (cell && typeof onSelectStage === 'function') onSelectStage(cell);
    if (typeof onHotspotSelect === 'function') onHotspotSelect(item, cell);
  }

  return (
    <section
      className={(className ? className + ' ' : '') + 'wb-pipe' + (empty ? ' is-empty' : '')}
      aria-label="五阶段流水线"
      data-live={live ? 'true' : 'false'}
      data-empty={empty ? 'true' : 'false'}
    >
      <header className="wb-pipe-head">
        <span className="wb-pipe-title">五阶段流水线</span>
        <span className={view.failedSteps > 0 ? 'wb-pipe-meta bad' : 'wb-pipe-meta'}>{headline}</span>
        {empty ? (
          <span className="wb-pipe-meta">{PIPELINE_EMPTY_HINT}</span>
        ) : (
          <span className="wb-pipe-meta">
            {view.totalSteps} 步 · 覆盖 {view.progress}%
          </span>
        )}
        {typeof elapsedMs === 'number' ? (
          <span className="wb-pipe-meta wb-pipe-elapsed">{formatDuration(elapsedMs)}</span>
        ) : null}
        {view.unknownStageSteps > 0 ? (
          <span className="wb-pipe-meta" title="这些步骤没有阶段标记，未计入任何一格">
            未标注阶段 {view.unknownStageSteps} 步
          </span>
        ) : null}
        {/* 联动回执：点热点后这里说明「现在亮的是哪一格」，再点同一条即取消。 */}
        {focusSource === 'hotspot' && focusCell !== null ? (
          <span className="wb-pipe-meta wb-pipe-link" data-stage={focusCell.stage}>
            已高亮 {focusCell.zh}
          </span>
        ) : null}
      </header>

      <div className="wb-pipe-rail" aria-hidden="true">
        <span className="wb-pipe-rail-fill" style={{ width: view.progress + '%' }} />
      </div>

      <ol className="wb-pipe-cells">
        {view.cells.map((cell, position) => {
          const interactive = typeof onSelectStage === 'function' && cell.stepCount > 0;
          const hot = live && cell.state === 'active';
          const focused = focusStage !== null && focusStage === cell.stage;
          const cellClass = [
            'wb-pipe-cell',
            'is-' + cell.state,
            hot ? 'is-hot' : '',
            focused ? (focusSource === 'hotspot' ? 'is-hotspot' : 'is-focus') : '',
          ]
            .filter(Boolean)
            .join(' ');
          const body = (
            <>
              <span className="wb-pipe-idx">{position + 1}</span>
              <span className="wb-pipe-name">
                {cell.zh}
                <span className="wb-pipe-en">{cell.en}</span>
              </span>
              <span className="wb-pipe-count">{cell.stepCount > 0 ? cell.stepCount + ' 步' : '未进入'}</span>
              {cell.stepCount > 0 ? (
                <>
                  <span className="wb-pipe-bytes">{formatBytes(cell.bytes)}</span>
                  <span className="wb-pipe-bar" aria-hidden="true">
                    <span className="wb-pipe-bar-fill" style={{ width: cell.bytesShare + '%' }} />
                  </span>
                </>
              ) : (
                <span className="wb-pipe-ghost-tools" title="这一步会用到这些工具">
                  {STAGE_TOOLS[cell.stage].map((tool) => (
                    <span className="wb-pipe-ghost" key={tool}>
                      {tool}
                    </span>
                  ))}
                </span>
              )}
              {cell.tools.length > 0 ? (
                <span className="wb-pipe-tools">
                  {cell.tools.slice(0, 3).map((tool) => (
                    <span className="wb-pipe-tool" key={tool.name}>
                      {tool.name}
                      <em>{tool.count}</em>
                    </span>
                  ))}
                  {cell.tools.length > 3 ? (
                    <span className="wb-pipe-tool more">+{cell.tools.length - 3}</span>
                  ) : null}
                </span>
              ) : null}
              {cell.errors.length > 0 ? (
                <span className="wb-pipe-err" title={cell.errors.join(' / ')}>
                  {cell.errors[0]}
                  {cell.stepCount > 1 ? <em className="wb-pipe-ratio">{cell.failShare}%</em> : null}
                </span>
              ) : null}
            </>
          );
          return (
            <li className="wb-pipe-slot" key={cell.stage}>
              {interactive ? (
                <button
                  type="button"
                  className={cellClass}
                  data-focus={focused ? focusSource : 'false'}
                  onClick={() => onSelectStage?.(cell)}
                  aria-label={cell.zh + ' ' + STATE_LABEL[cell.state] + '，' + cell.stepCount + ' 步'}
                  title={cell.stepCount > 0 ? '跳到第 ' + cell.lastIndex + ' 步' : '该阶段没有步骤'}
                >
                  {body}
                </button>
              ) : (
                <span className={cellClass} aria-label={cell.zh + ' ' + STATE_LABEL[cell.state]}>
                  {body}
                </span>
              )}
            </li>
          );
        })}
      </ol>

      <div className="wb-pipe-hot" aria-label="失败热点">
        <span className="wb-pipe-hot-head">
          失败热点
          <em>{hotspots.length > 0 ? '同一错误码按阶段与工具聚合' : '本次运行还没有失败步'}</em>
        </span>
        {shownHotspots.map((item) => {
          // 内部联动本身也让热点可点：不接上层回调时，点它至少能把对应格子点亮。
          const actionable =
            hotspotLink ||
            typeof onSelectStep === 'function' ||
            typeof onSelectStage === 'function' ||
            typeof onHotspotSelect === 'function';
          const label =
            (STAGE_LABEL[item.stage ?? ''] ?? '未标注') + ' · ' + item.tool + ' · ×' + item.count;
          const key = hotspotKey(item);
          const linkedNow = hotspotLink && focusSource === 'hotspot' && linked !== null && linked.key === key;
          const inner = (
            <>
              <span className="wb-pipe-hot-code">{item.code}</span>
              <span className="wb-pipe-hot-where">{label}</span>
              <span className="wb-pipe-hot-share">{item.share}%</span>
            </>
          );
          // 没有上层回调时降级成只读条目：热点本身仍是信息，不做成假按钮。
          return actionable ? (
            <button
              type="button"
              key={key}
              className="wb-pipe-hot-item"
              data-linked={linkedNow ? 'true' : 'false'}
              aria-pressed={linkedNow}
              onClick={() => pickHotspot(item)}
              title={'跳到第 ' + item.firstIndex + ' 步，并高亮对应的阶段格'}
              aria-label={label + '，占失败 ' + item.share + '%'}
            >
              {inner}
            </button>
          ) : (
            <span key={key} className="wb-pipe-hot-item is-static" aria-label={label + '，占失败 ' + item.share + '%'}>
              {inner}
            </span>
          );
        })}
        {hotspots.length > shownHotspots.length ? (
          <span className="wb-pipe-meta">另有 {hotspots.length - shownHotspots.length} 组未展开</span>
        ) : null}
      </div>
    </section>
  );
}
