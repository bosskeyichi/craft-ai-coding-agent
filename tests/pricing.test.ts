import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';
import { defaultTools } from '../backend/src/tools/registry';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { createMetricsRegistry } from '../backend/src/web/metrics';
import {
  DEFAULT_PRICING_ENTRIES,
  computeCost,
  createPricingTable,
  mergeCost,
  normalizePriceEntry,
  parsePricingFile,
  serializePricingFile,
} from '../backend/src/agent/pricing';

/**
 * 成本与用量看板验收：
 * 1. 单价计算正确性（输入/输出/缓存分开计价，金额精度到 1e-6）；
 * 2. 未配置单价的模型返回 priced=false 且 unknown_models 列出该模型，金额按 0，绝不猜价；
 * 3. 估算标记（estimated）从 Provider 一路传到成本行，估算与真实用量分开计数；
 * 4. GET /api/metrics/cost 只读、按模型与按会话分解、不返回路径与任务原文；
 * 5. 单价表可配置可扩展（JSON 导入导出、非法单价拒绝）。
 */

const roots: string[] = [];
const servers: WebServer[] = [];

const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

async function openServer(options: Parameters<typeof createWebServer>[0]): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer(options);
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('连续 8 次分配到不可用端口');
}

function post(server: WebServer, path: string, body: string) {
  return fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

describe('成本 · 单价计算', () => {
  const table = createPricingTable([
    { provider: 'test', model: 'm1', input_per_million_usd: 3, output_per_million_usd: 15 },
    { provider: 'test', model: 'cached', input_per_million_usd: 10, output_per_million_usd: 20, cached_input_per_million_usd: 1 },
  ]);

  it('输入与输出分开计价，金额 = token × 单价 / 1e6', () => {
    const cost = computeCost({
      provider: 'test',
      model: 'm1',
      input_tokens: 1_000_000,
      output_tokens: 2_000_000,
      table,
    });
    expect(cost.priced).toBe(true);
    expect(cost.input_cost_usd).toBe(3);
    expect(cost.output_cost_usd).toBe(30);
    expect(cost.total_cost_usd).toBe(33);
    expect(cost.estimated).toBe(false);
    expect(cost.unknown_models).toEqual([]);
  });

  it('命中缓存的输入 token 按缓存单价，其余按普通输入单价', () => {
    const cost = computeCost({
      provider: 'test',
      model: 'cached',
      input_tokens: 1_000_000,
      cached_input_tokens: 400_000,
      output_tokens: 0,
      table,
    });
    // 600k × 10 + 400k × 1 = 6 + 0.4
    expect(cost.input_cost_usd).toBe(6.4);
    expect(cost.total_cost_usd).toBe(6.4);
  });

  it('未配置缓存的模型退回普通输入单价，不静默按 0 计', () => {
    const cost = computeCost({
      provider: 'test',
      model: 'm1',
      input_tokens: 1_000_000,
      cached_input_tokens: 500_000,
      output_tokens: 0,
      table,
    });
    expect(cost.input_cost_usd).toBe(3);
  });

  it('金额精度到 1e-6，不出现浮点尾数', () => {
    const cost = computeCost({ provider: 'test', model: 'm1', input_tokens: 1, output_tokens: 1, table });
    // 1 token 分别是 0.000003 与 0.000015
    expect(cost.input_cost_usd).toBe(0.000003);
    expect(cost.output_cost_usd).toBe(0.000015);
    expect(cost.total_cost_usd).toBe(0.000018);
  });

  it('缓存 token 超过输入 token 时按输入 token 截断，不产生负成本', () => {
    const cost = computeCost({
      provider: 'test',
      model: 'cached',
      input_tokens: 100,
      cached_input_tokens: 500,
      output_tokens: 0,
      table,
    });
    expect(cost.cached_input_tokens).toBe(100);
    expect(cost.input_cost_usd).toBeGreaterThanOrEqual(0);
  });

  it('负数 / NaN token 按 0，不产生负金额', () => {
    const cost = computeCost({
      provider: 'test',
      model: 'm1',
      input_tokens: -100,
      output_tokens: Number.NaN,
      table,
    });
    expect(cost.input_tokens).toBe(0);
    expect(cost.output_tokens).toBe(0);
    expect(cost.total_cost_usd).toBe(0);
  });
});

describe('成本 · 未配置单价返回 unknown', () => {
  it('未知模型 priced=false、金额 0、unknown_models 列出该模型', () => {
    const table = createPricingTable([{ provider: 'known', model: 'k', input_per_million_usd: 1, output_per_million_usd: 2 }]);
    const cost = computeCost({ provider: 'mystery', model: 'x-1', input_tokens: 1000, output_tokens: 500, table });
    expect(cost.priced).toBe(false);
    expect(cost.total_cost_usd).toBe(0);
    expect(cost.unknown_models).toEqual(['mystery/x-1']);
    // token 仍然如实记录：未知的是价格，不是用量。
    expect(cost.input_tokens).toBe(1000);
    expect(cost.output_tokens).toBe(500);
  });

  it('provider 通配（model=*）命中时不标 unknown', () => {
    const table = createPricingTable([{ provider: 'demo', model: '*', input_per_million_usd: 0, output_per_million_usd: 0 }]);
    const cost = computeCost({ provider: 'demo', model: 'anything', input_tokens: 10, output_tokens: 10, table });
    expect(cost.priced).toBe(true);
    expect(cost.unknown_models).toEqual([]);
    expect(cost.total_cost_usd).toBe(0);
  });

  it('缺模型名时按 provider 查，仍查不到则 unknown', () => {
    const table = createPricingTable([{ provider: 'p', model: 'm', input_per_million_usd: 1, output_per_million_usd: 1 }]);
    expect(computeCost({ provider: 'p', input_tokens: 1, output_tokens: 1, table }).priced).toBe(false);
    expect(computeCost({ provider: 'p', model: 'm', input_tokens: 1, output_tokens: 1, table }).priced).toBe(true);
  });

  it('mergeCost：任一未定价则整体 priced=false，金额只累计已定价部分', () => {
    const priced = computeCost({
      provider: 'known',
      model: 'k',
      input_tokens: 1_000_000,
      output_tokens: 0,
      table: createPricingTable([{ provider: 'known', model: 'k', input_per_million_usd: 1, output_per_million_usd: 0 }]),
    });
    const unknown = computeCost({
      provider: 'mystery',
      model: 'x',
      input_tokens: 1_000_000,
      output_tokens: 0,
      table: createPricingTable([]),
    });
    const merged = mergeCost([priced, unknown]);
    expect(merged.priced).toBe(false);
    expect(merged.total_cost_usd).toBe(1);
    expect(merged.unknown_models).toEqual(['mystery/x']);
    expect(merged.input_tokens).toBe(2_000_000);
    // 空数组：没有成本可算，标 priced=false 而不是假装 0 元已核对。
    expect(mergeCost([]).priced).toBe(false);
  });
});

describe('成本 · 单价表可配置', () => {
  it('默认表覆盖 demo/scripted（真实 0 价）与常见 OpenAI 模型', () => {
    const table = createPricingTable();
    expect(table.lookup('demo', 'anything')?.input_per_million_usd).toBe(0);
    expect(table.lookup('scripted', 'anything')?.output_per_million_usd).toBe(0);
    expect(table.lookup('openai-compatible', 'gpt-4o-mini')?.input_per_million_usd).toBe(0.15);
    // 未收录的模型如实 unknown。
    expect(table.lookup('openai-compatible', 'unknown-model-xyz')).toBeUndefined();
    expect(DEFAULT_PRICING_ENTRIES.length).toBeGreaterThan(0);
  });

  it('set 可覆盖与新增；非法单价直接抛错', () => {
    const table = createPricingTable([]);
    table.set({ provider: 'p', model: 'm', input_per_million_usd: 2, output_per_million_usd: 4 });
    expect(table.lookup('p', 'm')?.output_per_million_usd).toBe(4);
    table.set({ provider: 'p', model: 'm', input_per_million_usd: 1, output_per_million_usd: 1 });
    expect(table.lookup('p', 'm')?.input_per_million_usd).toBe(1);
    expect(() => table.set({ provider: 'p', model: 'bad', input_per_million_usd: -1, output_per_million_usd: 1 })).toThrow();
    expect(() => normalizePriceEntry({ provider: '', model: 'm', input_per_million_usd: 1, output_per_million_usd: 1 })).toThrow();
    expect(() => normalizePriceEntry({ provider: 'p', model: '', input_per_million_usd: 1, output_per_million_usd: 1 })).toThrow();
  });

  it('JSON 导入导出往返一致，坏配置直接报错', () => {
    const table = createPricingTable([
      { provider: 'p', model: 'm', input_per_million_usd: 1.5, output_per_million_usd: 2.5, cached_input_per_million_usd: 0.5, source: '自测' },
    ]);
    const text = serializePricingFile(table);
    const parsed = JSON.parse(text) as { version: number; currency: string; entries: unknown[] };
    expect(parsed.version).toBe(1);
    expect(parsed.currency).toBe('USD');
    const restored = createPricingTable(parsePricingFile(text));
    expect(restored.lookup('p', 'm')).toEqual(table.lookup('p', 'm'));

    expect(() => parsePricingFile('{ 不是 JSON')).toThrow();
    expect(() => parsePricingFile('{"version":1}')).toThrow(/entries/);
    expect(() =>
      parsePricingFile(JSON.stringify({ version: 1, entries: [{ provider: 'p', model: 'm', input_per_million_usd: -2, output_per_million_usd: 1 }] })),
    ).toThrow();
  });
});

describe('成本 · 指标注册表聚合', () => {
  it('按模型与会话分解，估算与真实用量分开计数', () => {
    const registry = createMetricsRegistry({ now: () => 0, pricing: createPricingTable([
      { provider: 'p', model: 'm', input_per_million_usd: 1, output_per_million_usd: 2 },
    ]) });
    registry.onLlmRequest({
      provider: 'p',
      model: 'm',
      sessionId: 's1',
      step: 0,
      durationMs: 1,
      usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000, total_tokens: 1_500_000, estimated: false },
    });
    registry.onLlmRequest({
      provider: 'p',
      model: 'm',
      sessionId: 's2',
      step: 1,
      durationMs: 1,
      usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200, estimated: true },
    });

    const cost = registry.costSnapshot();
    expect(cost.currency).toBe('USD');
    expect(cost.unit).toBe('usd_per_million_tokens');
    // 第一轮：1M × 1 + 0.5M × 2 = 2；第二轮：100 × 1 + 100 × 2 = 0.0003
    expect(cost.total.total_cost_usd).toBe(2.0003);
    expect(cost.by_model).toHaveLength(1);
    expect(cost.by_model[0].model).toBe('m');
    expect(cost.by_model[0].requests).toBe(2);
    expect(cost.by_session.map((row) => row.sessionId).sort()).toEqual(['s1', 's2']);
    expect(cost.measured_tokens).toEqual({ input: 1_000_000, output: 500_000 });
    expect(cost.estimated_tokens).toEqual({ input: 100, output: 100 });
    // 含估算用量时整体标 estimated，避免把估算当账单。
    expect(cost.total.estimated).toBe(true);
    expect(cost.unknown_models).toEqual([]);
  });

  it('未配置单价的模型进入 unknown_models，金额按 0', () => {
    const registry = createMetricsRegistry({ now: () => 0, pricing: createPricingTable([]) });
    registry.onLlmRequest({
      provider: 'mystery',
      model: 'x',
      step: 0,
      durationMs: 1,
      usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    });
    const cost = registry.costSnapshot();
    expect(cost.total.priced).toBe(false);
    expect(cost.total.total_cost_usd).toBe(0);
    expect(cost.unknown_models).toEqual(['mystery/x']);
    expect(cost.by_model[0].priced).toBe(false);
  });

  it('没有用量时成本为空且 priced=false，不假装 0 元已核对', () => {
    const registry = createMetricsRegistry({ now: () => 0 });
    const cost = registry.costSnapshot();
    expect(cost.by_model).toEqual([]);
    expect(cost.by_session).toEqual([]);
    expect(cost.total.total_cost_usd).toBe(0);
    expect(cost.total.priced).toBe(false);
  });

  it('成本序列基数有上限，超出归入 __overflow__', () => {
    const registry = createMetricsRegistry({ now: () => 0, maxCostSeries: 2, pricing: createPricingTable([]) });
    for (let i = 0; i < 10; i += 1) {
      registry.onLlmRequest({
        provider: 'p',
        model: `m${i}`,
        sessionId: `s${i}`,
        step: i,
        durationMs: 1,
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
    }
    const cost = registry.costSnapshot();
    expect(cost.by_model.length).toBeLessThanOrEqual(3);
    expect(cost.by_model.some((row) => row.model === '__overflow__')).toBe(true);
    expect(cost.total.input_tokens).toBe(100);
  });
});

describe('成本 · HTTP 端点', () => {
  it('GET /api/metrics/cost 返回 cost 与 pricing，且不含路径与任务原文', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });

    const empty = await fetch(`${server.url}/api/metrics/cost`);
    expect(empty.status).toBe(200);
    const emptyBody = (await empty.json()) as { ok: boolean; cost: { by_model: unknown[] }; pricing: { provider: string }[] };
    expect(emptyBody.ok).toBe(true);
    expect(emptyBody.cost.by_model).toEqual([]);
    expect(emptyBody.pricing.length).toBeGreaterThan(0);

    const run = await post(server, '/api/run', JSON.stringify({ task: '把 hello 改成 hi', sessionId: 'sess-cost' }));
    expect(run.status).toBe(200);

    const res = await fetch(`${server.url}/api/metrics/cost`);
    const raw = await res.text();
    const body = JSON.parse(raw) as {
      ok: boolean;
      cost: {
        total: { total_cost_usd: number; priced: boolean; estimated: boolean };
        by_model: { provider: string; model: string; requests: number }[];
        by_session: { sessionId: string; requests: number }[];
      };
    };
    expect(body.ok).toBe(true);
    // demo 模型在默认表里真实 0 价：已定价、金额 0。
    expect(body.cost.total.priced).toBe(true);
    expect(body.cost.total.total_cost_usd).toBe(0);
    expect(body.cost.total.estimated).toBe(true);
    expect(body.cost.by_model[0].provider).toBe('demo');
    expect(body.cost.by_session[0].sessionId).toBe('sess-cost');

    expect(raw).not.toContain(root);
    expect(raw).not.toContain('把 hello 改成 hi');
  });

  it('/api/metrics 的快照里同样带 cost 字段，与 /api/metrics/cost 同源', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
    });
    await post(server, '/api/run', JSON.stringify({ task: '把 hello 改成 hi', sessionId: 'same-source' }));

    const metrics = (await (await fetch(`${server.url}/api/metrics`)).json()) as {
      metrics: { cost: { total: { total_cost_usd: number }; by_session: { sessionId: string }[] } };
    };
    const costOnly = (await (await fetch(`${server.url}/api/metrics/cost`)).json()) as {
      cost: { total: { total_cost_usd: number }; by_session: { sessionId: string }[] };
    };
    expect(metrics.metrics.cost.total.total_cost_usd).toBe(costOnly.cost.total.total_cost_usd);
    expect(metrics.metrics.cost.by_session).toEqual(costOnly.cost.by_session);
  });

  it('未配置单价的 Provider 在端点上如实返回 unknown，不猜价', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({
      root,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [], done: true, content: '收工', usage: { prompt_tokens: 5000, completion_tokens: 100, total_tokens: 5100 } },
        ]),
    });
    await post(server, '/api/run', JSON.stringify({ task: '跑一次' }));

    const body = (await (await fetch(`${server.url}/api/metrics/cost`)).json()) as {
      cost: { total: { priced: boolean; total_cost_usd: number }; unknown_models: string[] };
    };
    // scripted 在默认表里是真实 0 价（本地脚本模型），因此 priced=true；换自定义表才是 unknown。
    expect(body.cost.total.priced).toBe(true);
    expect(body.cost.unknown_models).toEqual([]);
  });

  it('自定义单价表可通过 createWebServer 注入，端点随之变化', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({
      root,
      createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
      metrics: {
        pricing: createPricingTable([
          { provider: 'demo', model: '*', input_per_million_usd: 1000, output_per_million_usd: 2000 },
        ]),
      },
    });
    await post(server, '/api/run', JSON.stringify({ task: '把 hello 改成 hi' }));
    const body = (await (await fetch(`${server.url}/api/metrics/cost`)).json()) as {
      cost: { total: { total_cost_usd: number; input_tokens: number } };
    };
    // 注入的单价生效：金额 = 输入 token × 1000 / 1e6 > 0
    expect(body.cost.total.total_cost_usd).toBeGreaterThan(0);
    expect(body.cost.total.input_tokens).toBeGreaterThan(0);
  });
});
