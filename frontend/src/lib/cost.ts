/**
 * 成本与用量面板的纯逻辑：把 /api/metrics/cost 的快照摊平成
 * 可读金额、按模型分解、按会话分解与「估算 / 未定价」标记。
 *
 * 边界：
 * - 纯函数：不请求、不碰 DOM 与时钟，输入输出都可断言；
 * - 不伪造数据：未定价模型金额按 0 显示并明确标 unknown，估算用量单独计数；
 * - 金额单位统一美元，精度到 1e-6，显示时按量级选小数位。
 */
import type { CostBreakdown, CostSnapshot, ModelCostRow, PricingEntry, SessionCostRow } from './protocol';

/** 金额显示：0 显示 $0，极小金额显示 4–6 位小数，正常金额显示 2–4 位。 */
export function formatUsd(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '$0';
  if (value < 0.0001) return '$' + value.toFixed(6);
  if (value < 1) return '$' + value.toFixed(4);
  return '$' + value.toFixed(2);
}

/** token 数显示：千位分隔，负数与 NaN 按 0。 */
export function formatTokens(value: number): string {
  const n = typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  return n.toLocaleString('en-US');
}

/** 成本状态的三种如实标记：已定价 / 未定价（unknown）/ 估算用量。 */
export type CostTag = 'priced' | 'unknown' | 'estimated';

/** 一条成本行的标签：未定价优先于估算——连价都没有时，说「估算」会误导。 */
export function costTag(row: Pick<CostBreakdown, 'priced' | 'estimated'>): CostTag {
  if (!row.priced) return 'unknown';
  if (row.estimated) return 'estimated';
  return 'priced';
}

/** 标签文案：界面与测试共用同一份，避免两处口径漂移。 */
export const COST_TAG_LABEL: Record<CostTag, string> = {
  priced: '已定价',
  unknown: '未配置单价',
  estimated: '估算用量',
};

/** 按模型分解的行：金额降序，同额按 provider/model 字典序，便于稳定渲染。 */
export function sortModelRows(rows: ModelCostRow[]): ModelCostRow[] {
  return [...rows].sort(
    (a, b) =>
      b.total_cost_usd - a.total_cost_usd ||
      a.provider.localeCompare(b.provider) ||
      a.model.localeCompare(b.model),
  );
}

/** 按会话分解的行：同上，同额按 sessionId。 */
export function sortSessionRows(rows: SessionCostRow[]): SessionCostRow[] {
  return [...rows].sort(
    (a, b) => b.total_cost_usd - a.total_cost_usd || a.sessionId.localeCompare(b.sessionId),
  );
}

/** 估算用量占比：没有任何用量时返回 null（界面显示「—」而不是 0%）。 */
export function estimatedRatio(cost: CostSnapshot): number | null {
  const estimated = cost.estimated_tokens.input + cost.estimated_tokens.output;
  const measured = cost.measured_tokens.input + cost.measured_tokens.output;
  const total = estimated + measured;
  if (total <= 0) return null;
  return estimated / total;
}

/** 一句话结论：金额可核对 / 含未定价模型 / 含估算用量，三者可叠加。 */
export function costSummary(cost: CostSnapshot): string {
  const parts: string[] = [];
  if (cost.unknown_models.length > 0) {
    parts.push(cost.unknown_models.length + ' 个模型未配置单价，其金额未计入');
  } else {
    parts.push('全部模型均已配置单价');
  }
  const ratio = estimatedRatio(cost);
  if (ratio === null) parts.push('还没有 token 用量');
  else if (ratio > 0) parts.push('其中 ' + Math.round(ratio * 100) + '% 的用量来自内核估算');
  else parts.push('用量全部来自 Provider 上报');
  return parts.join('；');
}

/** 价目表按 provider 分组，便于界面按来源展示；同 provider 内按 model 排序。 */
export function groupPricing(entries: PricingEntry[]): { provider: string; entries: PricingEntry[] }[] {
  const groups = new Map<string, PricingEntry[]>();
  for (const entry of entries) {
    const list = groups.get(entry.provider);
    if (list) list.push(entry);
    else groups.set(entry.provider, [entry]);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([provider, list]) => ({
      provider,
      entries: [...list].sort((a, b) => a.model.localeCompare(b.model)),
    }));
}

/** 本轮花费：一次运行前后的成本差值（负值按 0，进程重启时也会出现回退）。 */
export function runDelta(before: CostBreakdown | null, after: CostBreakdown | null): number {
  if (!after) return 0;
  if (!before) return after.total_cost_usd;
  return Math.max(0, after.total_cost_usd - before.total_cost_usd);
}
