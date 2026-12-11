import { useEffect, useMemo, useRef } from 'react';
import type { AgentTrace, WebRunPayload, WebVerification } from '../api/client';
import { sortStepsBySeq } from '../lib/trace';
import { timelineLiveLine } from '../lib/liveStatus';
import { useLiveAnnouncement } from '../hooks/useLiveAnnouncement';
import { stageLine } from '../lib/format';
import EmptyState from './common/EmptyState';
import Skeleton from './common/Skeleton';
import StepCard from './StepCard';

/** 实时时间线的一项：文本增量累积到同一个块，工具调用与步骤各占一条。 */
/**
 * 实时时间线的一项：seq 是列表内的渲染序号（App 追加时生成），
 * 作为稳定 key——流式合并只改末项内容不换位置，中断回填也不会让渲染树错位复用。
 */
export type TimelineItem =
  | { seq: number; kind: 'note'; text: string }
  | { seq: number; kind: 'text'; text: string }
  | { seq: number; kind: 'tool_call'; name: string; args: Record<string, unknown> }
  | { seq: number; kind: 'step'; step: AgentTrace['steps'][number] };

export interface TraceSummaryProps {
  title: string;
  trace: AgentTrace;
  verification?: WebVerification | null;
  onDownload: (trace: AgentTrace) => void;
}

/** 步骤时间线增强：单行条带图，一格一步，颜色按结果与阶段着色，悬浮看工具与结果。 */
function StepBar({ trace }: { trace: AgentTrace }) {
  const cells = useMemo(
    () =>
      sortStepsBySeq(trace.steps).map((step) => ({
        index: step.index,
        tool: step.tool,
        stage: step.stage ?? 'unknown',
        ok: step.result.ok,
        code: step.result.error?.code ?? '',
        title: `#${step.index} ${step.tool} · ${step.stage ?? 'unknown'} · ${step.result.ok ? 'ok' : (step.result.error?.code ?? 'failed')}`,
      })),
    [trace.steps],
  );
  if (cells.length === 0) return null;
  return (
    <div className="step-bar" role="img" aria-label={`步骤时间线：${cells.length} 步，失败 ${trace.summary.failed} 步`}>
      {cells.map((cell) => (
        <span
          key={cell.index}
          className={`step-bar-cell${cell.ok ? '' : ' bad'} stage-${cell.stage}`}
          title={cell.title}
        >
          {cell.index}
        </span>
        ))}
    </div>
  );
}

/** 运行结果与回放共用的一条渲染路径：概览 + 验证 + 步骤 + 下载。 */
export function TraceSummary({ title, trace, verification, onDownload }: TraceSummaryProps) {
  return (
    <>
      <div className="trace-summary">
        <h3>
          {title}：{trace.status}
        </h3>
        {trace.finalMessage ? <pre>{trace.finalMessage}</pre> : null}
        <div className="muted">阶段分布：{stageLine(trace.summary)}；失败步：{trace.summary.failed}</div>
        {trace.task ? <div className="muted">任务：{trace.task}</div> : null}
        {trace.createdAt ? <div className="muted">trace 时间：{trace.createdAt}</div> : null}
      </div>
      {verification ? (
        <div className="verify">
          <h3>验证结果（bash）</h3>
          <div className={verification.exit_code === 0 ? 'ok' : 'err'}>
            exit code: {verification.exit_code}
            {verification.timed_out ? '（超时）' : ''}
          </div>
          <pre>
            $ {verification.command}
            {'\n'}
            {verification.stdout}
          </pre>
          {verification.stderr ? <pre className="err">{verification.stderr}</pre> : null}
        </div>
      ) : null}
      <div className="steps">
        <h3>步骤轨迹（{trace.stepCount} 步）</h3>
        <StepBar trace={trace} />
        {/* 按事件序号排序渲染：SSE 乱序或本地缓存拼接都不会把步骤排反。 */}
        {sortStepsBySeq(trace.steps).map((step) => (
          <StepCard key={`${step.index}-${step.tool}`} step={step} />
        ))}
      </div>
      <div className="row">
        <button type="button" onClick={() => onDownload(trace)}>
          下载 trace JSON
        </button>
      </div>
    </>
  );
}

/** 实时时间线：事件到达即追加，收工后整轮结果仍由运行结果区渲染。 */
export function Timeline({ items }: { items: TimelineItem[] }) {
  const tail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tail.current?.scrollIntoView({ block: 'nearest' });
  }, [items]);
  return (
    /* 时间线本身不做 live region：SSE 每条事件都追加会让读屏不可用；
       播报由外层单行 role=status 承担。 */
    <div className="timeline" aria-live="off">
      {items.map((item) => {
        if (item.kind === 'note') {
          return (
            <div className="tl-note" key={item.seq}>
              {item.text}
            </div>
          );
        }
        if (item.kind === 'text') {
          return (
            <div className="tl-text" key={item.seq}>
              {item.text}
            </div>
          );
        }
        if (item.kind === 'tool_call') {
          return (
            <div className="tl-call" key={item.seq}>
              <strong>→ {item.name}</strong>
              <pre>args: {JSON.stringify(item.args)}</pre>
            </div>
          );
        }
        return <StepCard key={item.seq} step={item.step} />;
      })}
      <div ref={tail} />
    </div>
  );
}

export default function RunResult({
  payload,
  timeline,
  streaming,
  onDownload,
}: {
  payload: WebRunPayload | null;
  timeline: TimelineItem[];
  streaming: boolean;
  onDownload: (trace: AgentTrace) => void;
}) {
  // 单行播报：只报「在收 / 收完了（共 N 条）」，不随每条事件变化。
  const liveLine = useLiveAnnouncement(timelineLiveLine(timeline, streaming));
  return (
    <section id="section-result">
      <h2>运行结果</h2>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveLine}
      </p>
      {streaming ? (
        <div className="timeline-card">
          <h3>实时事件（SSE）</h3>
          <Timeline items={timeline} />
        </div>
      ) : null}
      {payload ? (
        <div className="result-card">
          <TraceSummary
            title="运行结果"
            trace={payload.trace}
            verification={payload.verification ?? null}
            onDownload={onDownload}
          />
        </div>
      ) : streaming ? (
        /* S16：流式进行中、最终结果尚未落地时，用步卡骨架占位（与 .step 同形态），
         * 补齐「实时事件已到、步骤结果未到」这一段等待。 */
        <Skeleton variant="result" />
      ) : timeline.length > 0 ? (
        <div className="muted offline-note">上次运行的实时事件如下（来自本地缓存）；重新联网后可再次运行。</div>
      ) : (
        <EmptyState
          title="还没有运行结果"
          hint="到「运行」视图输入任务后点运行，这里显示五阶段步骤、bash 验证结果与 trace 下载。"
        />
      )}
    </section>
  );
}
