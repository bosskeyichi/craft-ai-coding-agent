import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, makeWorkspace } from './helpers';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';
import { defaultTools } from '../backend/src/tools/registry';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { DURATION_BUCKETS_MS, createMetricsRegistry } from '../backend/src/web/metrics';
import type { MetricsSnapshot } from '../backend/src/web/metrics';
import { resolveUsage } from '../backend/src/agent/loop';
import { sumUsage, toTokenUsage } from '../backend/src/llm/openai-provider';
import type { RunMetricsSink } from '../backend/src/agent/metrics-sink';

/**
 * 结构化指标验收（OTel 数据模型兼容）：
 * 1. 指标端点只读、形状对齐 OTLP 的 counter / histogram / gauge；
 * 2. token 用量、工具耗时、缓存命中率三项核心数据真实可得；
 * 3. 内核只观察不改契约：不传 metrics 时行为逐字不变；
 * 4. 基数有界：属性组合超上限归入 __overflow__，不会无界增长。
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

function demoOptions(root: string) {
  return {
    root,
    createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
  };
}

function post(server: WebServer, path: string, body: string) {
  return fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

async function metricsOf(server: WebServer): Promise<MetricsSnapshot> {
  const res = await fetch(`${server.url}/api/metrics`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { ok: boolean; metrics: MetricsSnapshot };
  expect(body.ok).toBe(true);
  return body.metrics;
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

describe('结构化指标 · 端点与形状', () => {
  it('新服务的指标为空，但 resource / scope 与七工具不变', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer(demoOptions(root));

    const snapshot = await metricsOf(server);
    expect(snapshot.resource['service.name']).toBe('coding-agent-web');
    expect(snapshot.resource['telemetry.sdk.language']).toBe('typescript');
    expect(snapshot.scope.name).toBe('coding-agent/web');
    expect(snapshot.counters).toEqual([]);
    expect(snapshot.histograms).toEqual([]);
    expect(snapshot.gauges.map((gauge) => gauge.name)).toEqual(['coding_agent.runs.running']);
    expect(typeof snapshot.uptime_ms).toBe('number');
    expect(Number.isNaN(Date.parse(snapshot.generated_at))).toBe(false);

    const health = await (await fetch(`${server.url}/api/health`)).json() as { tools: string[] };
    expect(health.tools.sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write']);
    expect(defaultTools).toHaveLength(7);
  });

  it('指标响应不含工作区绝对路径与任务原文', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer(demoOptions(root));
    await post(server, '/api/run', JSON.stringify({ task: '把 hello 改成 hi' }));

    const raw = await (await fetch(`${server.url}/api/metrics`)).text();
    expect(raw).not.toContain(root);
    expect(raw).not.toContain('把 hello 改成 hi');
  });
});

describe('结构化指标 · 运行后真实数据', () => {
  it('一次成功运行产出 token 用量、工具耗时与运行结局三类指标', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer(demoOptions(root));

    const res = await post(server, '/api/run', JSON.stringify({ task: '把 hello 改成 hi' }));
    expect(res.status).toBe(200);

    const snapshot = await metricsOf(server);
    const names = snapshot.counters.map((row) => row.name);
    expect(names).toContain('coding_agent.llm.requests');
    expect(names).toContain('coding_agent.llm.tokens');
    expect(names).toContain('coding_agent.tool.calls');
    expect(names).toContain('coding_agent.runs');

    // token：内核估算值，estimated=true，prompt/completion/total 三类都有。
    const tokens = snapshot.counters.filter((row) => row.name === 'coding_agent.llm.tokens');
    const types = tokens.map((row) => String(row.attributes.type)).sort();
    expect(types).toEqual(['completion', 'prompt', 'total']);
    for (const row of tokens) {
      expect(row.unit).toBe('token');
      expect(row.value).toBeGreaterThan(0);
      expect(row.attributes.estimated).toBe('true');
      expect(row.attributes.provider).toBe('demo');
    }

    // 工具耗时：直方图带桶、count 与 sum，且桶计数单调不减。
    const toolDurations = snapshot.histograms.filter((row) => row.name === 'coding_agent.tool.duration');
    expect(toolDurations.length).toBeGreaterThan(0);
    for (const row of toolDurations) {
      expect(row.unit).toBe('ms');
      expect(row.count).toBeGreaterThan(0);
      expect(row.sum).toBeGreaterThanOrEqual(0);
      // 与 OTLP 一致：桶只到最后一个显式上界，超出部分由 count 表达（不含 +Inf 桶）。
      expect(row.buckets).toHaveLength(DURATION_BUCKETS_MS.length);
      expect(row.buckets.map((bucket) => bucket.le)).toEqual(DURATION_BUCKETS_MS);
      for (let i = 1; i < row.buckets.length; i += 1) {
        expect(row.buckets[i].count).toBeGreaterThanOrEqual(row.buckets[i - 1].count);
      }
      expect(row.buckets[row.buckets.length - 1].count).toBeLessThanOrEqual(row.count);
    }

    // 运行结局：completed 计 1 次，running 归零。
    const runs = snapshot.counters.filter((row) => row.name === 'coding_agent.runs');
    expect(runs).toHaveLength(1);
    expect(runs[0].attributes.status).toBe('completed');
    expect(runs[0].value).toBe(1);
    const running = snapshot.gauges.find((gauge) => gauge.name === 'coding_agent.runs.running');
    expect(running?.value).toBe(0);
  });

  it('工具失败按稳定错误码单独成序列，成功记 none', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({
      root,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'missing.txt' } }] },
          { toolCalls: [{ id: 'c2', name: 'list_dir', arguments: { path: '.' } }] },
          { toolCalls: [], done: true, content: '收工' },
        ]),
    });

    const res = await post(server, '/api/run', JSON.stringify({ task: '跑两个工具' }));
    expect(res.status).toBe(200);

    const snapshot = await metricsOf(server);
    const calls = snapshot.counters.filter((row) => row.name === 'coding_agent.tool.calls');
    const failed = calls.find((row) => row.attributes.tool === 'read');
    const succeeded = calls.find((row) => row.attributes.tool === 'list_dir');
    expect(failed?.attributes.ok).toBe('false');
    expect(typeof failed?.attributes.error_code).toBe('string');
    expect(failed?.attributes.error_code).not.toBe('none');
    expect(succeeded?.attributes.ok).toBe('true');
    expect(succeeded?.attributes.error_code).toBe('none');
    expect(succeeded?.attributes.stage).toBe('survey');
  });

  it('运行期异常计入 failed，指标与 /api/health 的计数口径一致', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({
      root,
      createProvider: () => {
        throw new Error('模拟模型故障');
      },
    });

    const res = await post(server, '/api/run', JSON.stringify({ task: '必然失败' }));
    expect(res.status).toBe(500);

    const snapshot = await metricsOf(server);
    const runs = snapshot.counters.filter((row) => row.name === 'coding_agent.runs');
    expect(runs[0].attributes.status).toBe('failed');
    expect(runs[0].value).toBe(1);

    const health = await (await fetch(`${server.url}/api/health`)).json() as {
      runs: { total: number; failed: number };
    };
    expect(health.runs.total).toBe(1);
    expect(health.runs.failed).toBe(1);
  });
});

describe('结构化指标 · token 归一化', () => {
  it('Provider 给真实用量时直接采信，未给时按 4 字符 ≈ 1 token 估算并标记', () => {
    const real = resolveUsage(
      { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, cached_prompt_tokens: 4, estimated: false },
      999,
      'ignored',
    );
    expect(real).toEqual({
      prompt_tokens: 12,
      completion_tokens: 5,
      total_tokens: 17,
      cached_prompt_tokens: 4,
      estimated: false,
    });

    const estimated = resolveUsage(undefined, 100, 'abcd'.repeat(10));
    expect(estimated.prompt_tokens).toBe(100);
    expect(estimated.completion_tokens).toBe(10);
    expect(estimated.total_tokens).toBe(110);
    expect(estimated.estimated).toBe(true);
  });

  it('OpenAI 兼容响应体的 usage 解析与重试累加', () => {
    expect(toTokenUsage({})).toBeUndefined();
    expect(
      toTokenUsage({ prompt_tokens: 7, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } }),
    ).toEqual({
      prompt_tokens: 7,
      completion_tokens: 3,
      total_tokens: 10,
      cached_prompt_tokens: 2,
      estimated: false,
    });
    expect(sumUsage(undefined, undefined)).toBeUndefined();
    expect(sumUsage({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }, undefined)).toEqual({
      prompt_tokens: 1,
      completion_tokens: 2,
      total_tokens: 3,
      estimated: true,
    });
  });
});

describe('结构化指标 · 缓存命中率与基数上限', () => {
  it('缓存命中率 = 缓存命中 token / prompt token，按 Provider 分开', () => {
    const registry = createMetricsRegistry({ now: () => 0 });
    registry.onLlmRequest({
      provider: 'openai-compatible',
      step: 0,
      durationMs: 12,
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cached_prompt_tokens: 40 },
    });
    registry.onLlmRequest({
      provider: 'openai-compatible',
      step: 1,
      durationMs: 8,
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cached_prompt_tokens: 60 },
    });

    const snapshot = registry.snapshot();
    const ratio = snapshot.gauges.find((gauge) => gauge.name === 'coding_agent.llm.cache_hit_ratio');
    expect(ratio?.attributes.provider).toBe('openai-compatible');
    expect(ratio?.value).toBeCloseTo(0.5, 6);
  });

  it('属性组合超过上限时归入 __overflow__，序列数有界', () => {
    const registry = createMetricsRegistry({ now: () => 0, maxSeriesPerMetric: 3 });
    for (let i = 0; i < 20; i += 1) {
      registry.onToolRun({ tool: `tool-${i}`, stage: 'verify', durationMs: i, ok: true });
    }
    const snapshot = registry.snapshot();
    const calls = snapshot.counters.filter((row) => row.name === 'coding_agent.tool.calls');
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(calls.some((row) => row.attributes.__overflow__ === 'true')).toBe(true);
    const total = calls.reduce((sum, row) => sum + row.value, 0);
    expect(total).toBe(20);
  });

  it('指标汇抛错不影响内核：运行照常完成', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const bad: RunMetricsSink = {
      onLlmRequest() {
        throw new Error('指标实现炸了');
      },
      onToolRun() {
        throw new Error('指标实现炸了');
      },
    };
    const server = await openServer({ ...demoOptions(root), metrics: undefined });
    // 通过直接调用内核验证观察者异常被吞掉。
    const { runAgent } = await import('../backend/src/agent/loop');
    const run = await runAgent({
      provider: new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
      tools: defaultTools,
      root,
      task: '把 hello 改成 hi',
      metrics: bad,
    });
    expect(run.status).toBe('completed');
    expect(run.steps.length).toBeGreaterThan(0);
    await server.close();
    servers.pop();
  });
});
