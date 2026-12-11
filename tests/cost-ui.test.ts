import { describe, expect, it } from 'vitest';
import {
  COST_TAG_LABEL,
  costSummary,
  costTag,
  estimatedRatio,
  formatTokens,
  formatUsd,
  groupPricing,
  runDelta,
  sortModelRows,
  sortSessionRows,
} from '../frontend/src/lib/cost';
import type { CostSnapshot, ModelCostRow, SessionCostRow } from '../frontend/src/lib/protocol';
import { readFrontendSource, squashText } from './helpers';

/**
 * 成本看板前端验收：
 * 1. 金额与 token 显示规则（0 / 极小金额 / 千位分隔）；
 * 2. 三种状态标记（已定价 / 估算用量 / 未配置单价）判定与文案；
 * 3. 估算占比与一句话结论如实反映 unknown 与 estimated；
 * 4. 面板组件真实消费数据：本轮/累计花费、按模型分解、按会话分解、单价表。
 */

function snapshot(over: Partial<CostSnapshot> = {}): CostSnapshot {
  return {
    currency: 'USD',
    unit: 'usd_per_million_tokens',
    total: {
      input_tokens: 1000,
      output_tokens: 500,
      cached_input_tokens: 0,
      input_cost_usd: 0.003,
      output_cost_usd: 0.015,
      total_cost_usd: 0.018,
      priced: true,
      estimated: false,
      unknown_models: [],
    },
    by_model: [],
    by_session: [],
    unknown_models: [],
    estimated_tokens: { input: 0, output: 0 },
    measured_tokens: { input: 1000, output: 500 },
    ...over,
  };
}

function modelRow(over: Partial<ModelCostRow> = {}): ModelCostRow {
  return {
    provider: 'p',
    model: 'm',
    requests: 1,
    input_tokens: 1000,
    output_tokens: 500,
    cached_input_tokens: 0,
    input_cost_usd: 0.003,
    output_cost_usd: 0.015,
    total_cost_usd: 0.018,
    priced: true,
    estimated: false,
    unknown_models: [],
    ...over,
  };
}

function sessionRow(over: Partial<SessionCostRow> = {}): SessionCostRow {
  return {
    sessionId: 's1',
    requests: 1,
    input_tokens: 1000,
    output_tokens: 500,
    cached_input_tokens: 0,
    input_cost_usd: 0.003,
    output_cost_usd: 0.015,
    total_cost_usd: 0.018,
    priced: true,
    estimated: false,
    unknown_models: [],
    ...over,
  };
}

describe('成本看板 · 显示格式', () => {
  it('金额按量级选小数位，0 与非法值都显示 $0', () => {
    expect(formatUsd(0)).toBe('$0');
    expect(formatUsd(-1)).toBe('$0');
    expect(formatUsd(Number.NaN)).toBe('$0');
    expect(formatUsd(0.000003)).toBe('$0.000003');
    expect(formatUsd(0.018)).toBe('$0.0180');
    expect(formatUsd(1.23456)).toBe('$1.23');
    expect(formatUsd(12)).toBe('$12.00');
  });

  it('token 千位分隔，负数与 NaN 按 0', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(-5)).toBe('0');
    expect(formatTokens(Number.NaN)).toBe('0');
    expect(formatTokens(1234567)).toBe('1,234,567');
  });
});

describe('成本看板 · 状态标记', () => {
  it('未定价优先于估算：连价都没有时不说「估算」', () => {
    expect(costTag({ priced: false, estimated: true })).toBe('unknown');
    expect(costTag({ priced: false, estimated: false })).toBe('unknown');
    expect(costTag({ priced: true, estimated: true })).toBe('estimated');
    expect(costTag({ priced: true, estimated: false })).toBe('priced');
    expect(COST_TAG_LABEL.unknown).toBe('未配置单价');
    expect(COST_TAG_LABEL.estimated).toBe('估算用量');
    expect(COST_TAG_LABEL.priced).toBe('已定价');
  });

  it('估算占比：没有用量返回 null，全部估算为 1，混合按比例', () => {
    expect(estimatedRatio(snapshot())).toBe(0);
    expect(estimatedRatio(snapshot({ measured_tokens: { input: 0, output: 0 } }))).toBeNull();
    expect(
      estimatedRatio(
        snapshot({ estimated_tokens: { input: 500, output: 500 }, measured_tokens: { input: 0, output: 0 } }),
      ),
    ).toBe(1);
    expect(
      estimatedRatio(
        snapshot({ estimated_tokens: { input: 500, output: 0 }, measured_tokens: { input: 500, output: 0 } }),
      ),
    ).toBe(0.5);
  });

  it('一句话结论如实反映未定价模型与估算占比', () => {
    expect(costSummary(snapshot())).toContain('全部模型均已配置单价');
    expect(costSummary(snapshot())).toContain('用量全部来自 Provider 上报');
    const unknown = costSummary(snapshot({ unknown_models: ['p/x', 'q/y'] }));
    expect(unknown).toContain('2 个模型未配置单价');
    const estimated = costSummary(
      snapshot({ estimated_tokens: { input: 500, output: 500 }, measured_tokens: { input: 0, output: 0 } }),
    );
    expect(estimated).toContain('100% 的用量来自内核估算');
    expect(costSummary(snapshot({ measured_tokens: { input: 0, output: 0 } }))).toContain('还没有 token 用量');
  });
});

describe('成本看板 · 排序与分组', () => {
  it('模型行按金额降序，同额按 provider/model 字典序', () => {
    const rows = sortModelRows([
      modelRow({ provider: 'b', model: 'z', total_cost_usd: 1 }),
      modelRow({ provider: 'a', model: 'y', total_cost_usd: 1 }),
      modelRow({ provider: 'a', model: 'x', total_cost_usd: 5 }),
    ]);
    expect(rows.map((row) => row.provider + '/' + row.model)).toEqual(['a/x', 'a/y', 'b/z']);
  });

  it('会话行按金额降序，同额按 sessionId', () => {
    const rows = sortSessionRows([
      sessionRow({ sessionId: 's2', total_cost_usd: 0.5 }),
      sessionRow({ sessionId: 's1', total_cost_usd: 0.5 }),
      sessionRow({ sessionId: 's3', total_cost_usd: 2 }),
    ]);
    expect(rows.map((row) => row.sessionId)).toEqual(['s3', 's1', 's2']);
  });

  it('单价表按 provider 分组，组内按 model 排序', () => {
    const groups = groupPricing([
      { provider: 'b', model: 'm2', input_per_million_usd: 1, output_per_million_usd: 1 },
      { provider: 'a', model: 'z', input_per_million_usd: 1, output_per_million_usd: 1 },
      { provider: 'a', model: 'a', input_per_million_usd: 1, output_per_million_usd: 1 },
    ]);
    expect(groups.map((group) => group.provider)).toEqual(['a', 'b']);
    expect(groups[0].entries.map((entry) => entry.model)).toEqual(['a', 'z']);
  });

  it('本轮花费取差值，负值（进程重启）按 0，无前值按当前累计', () => {
    const before = snapshot().total;
    const after = { ...before, total_cost_usd: 0.05 };
    expect(runDelta(before, after)).toBeCloseTo(0.032, 6);
    expect(runDelta(after, before)).toBe(0);
    expect(runDelta(null, after)).toBe(0.05);
    expect(runDelta(before, null)).toBe(0);
  });
});

describe('成本看板 · 组件真实消费数据', () => {
  it('CostPanel 渲染累计/本轮花费、按模型、按会话与单价表', async () => {
    const panel = await readFrontendSource('components/CostPanel.tsx');
    const flat = squashText(panel);
    expect(panel).toContain('export default function CostPanel');
    expect(panel).toContain('id="section-cost"');
    // 三段分解都要在界面上出现，不能只在逻辑里算。
    expect(flat).toContain('累计花费');
    expect(flat).toContain('本轮花费');
    expect(flat).toContain('按模型分解');
    expect(flat).toContain('按会话分解');
    expect(flat).toContain('单价表');
    // 估算与未定价必须可见，而不是只写进数据。
    expect(flat).toContain('估算用量占比');
    expect(flat).toContain('未配置单价的模型');
    // 复用统一格式化函数，不在组件里另写一套金额规则。
    expect(panel).toContain('formatUsd');
    expect(panel).toContain('formatTokens');
    expect(panel).toContain('costTag');
  });

  it('CostPanel 不自己发请求：数据由外层注入', async () => {
    const panel = await readFrontendSource('components/CostPanel.tsx');
    // 不 import 请求层、不调用 fetch：面板只消费 props，文案里出现端点名只是给用户的说明。
    expect(panel).not.toContain('fetch(');
    expect(panel).not.toContain("from '../api/client'");
    expect(panel).toContain('只读快照');
  });

  it('App 挂载 CostPanel 并真的把 cost 传下去', async () => {
    const app = await readFrontendSource('App.tsx');
    expect(app).toContain("import CostPanel from './components/CostPanel'");
    expect(app).toMatch(/<CostPanel[\s\S]{0,200}?cost=\{cost\}/);
    // 启动时与运行后都要读一次真实成本，不能只挂组件不给数据。
    expect(app).toContain('fetchCost');
    expect(app).toContain('runDelta');
  });
});
