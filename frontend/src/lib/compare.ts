import type { TraceStep } from './trace';

export interface StepDiff {
  diff: boolean;
  reasons: string[];
}

/** 单步差异：只比较 tool / stage / result.ok 三项，不深比较 args / data。 */
export function compareStep(a: TraceStep | null, b: TraceStep | null): StepDiff {
  if (!a || !b) return { diff: true, reasons: [a ? 'B 缺该步' : 'A 缺该步'] };
  const reasons: string[] = [];
  if (a.tool !== b.tool) reasons.push(`tool：${a.tool} ↔ ${b.tool}`);
  if ((a.stage ?? null) !== (b.stage ?? null)) reasons.push(`stage：${a.stage ?? '—'} ↔ ${b.stage ?? '—'}`);
  if (a.result.ok !== b.result.ok) {
    const left = a.result.ok ? 'ok' : (a.result.error?.code ?? '失败');
    const right = b.result.ok ? 'ok' : (b.result.error?.code ?? '失败');
    reasons.push(`结果：${left} ↔ ${right}`);
  }
  return { diff: reasons.length > 0, reasons };
}

export interface CompareRow {
  index: number;
  a: TraceStep | null;
  b: TraceStep | null;
  diff: boolean;
  reasons: string[];
}

export interface CompareResult {
  status: { a: string; b: string; same: boolean };
  finalMessage: { a: string; b: string; same: boolean };
  stepCount: { a: number; b: number; same: boolean };
  stages: { stage: string; a: number; b: number; diff: boolean }[];
  rows: CompareRow[];
  diffCount: number;
}

/**
 * 对比两份 trace：status / finalMessage / stepCount / 阶段分布 / 逐步 diff。
 * 纯函数（只读入参），便于单测；渲染由 ComparePanel 负责。
 */
export function compareTraces(a: { status: string; finalMessage?: string; stepCount: number; summary?: { byStage?: Record<string, number> }; steps: TraceStep[] }, b: typeof a): CompareResult {
  const stagesA = a.summary?.byStage ?? {};
  const stagesB = b.summary?.byStage ?? {};
  const names = new Set<string>([...Object.keys(stagesA), ...Object.keys(stagesB)]);
  const stages = [...names].sort().map((stage) => {
    const left = stagesA[stage] ?? 0;
    const right = stagesB[stage] ?? 0;
    return { stage, a: left, b: right, diff: left !== right };
  });
  const max = Math.max(a.steps.length, b.steps.length);
  const rows: CompareRow[] = [];
  for (let i = 0; i < max; i += 1) {
    const left = a.steps[i] ?? null;
    const right = b.steps[i] ?? null;
    const verdict = compareStep(left, right);
    rows.push({ index: i, a: left, b: right, diff: verdict.diff, reasons: verdict.reasons });
  }
  return {
    status: { a: a.status, b: b.status, same: a.status === b.status },
    finalMessage: {
      a: a.finalMessage ?? '',
      b: b.finalMessage ?? '',
      same: (a.finalMessage ?? '') === (b.finalMessage ?? ''),
    },
    stepCount: { a: a.stepCount, b: b.stepCount, same: a.stepCount === b.stepCount },
    stages,
    rows,
    diffCount: rows.filter((row) => row.diff).length,
  };
}
