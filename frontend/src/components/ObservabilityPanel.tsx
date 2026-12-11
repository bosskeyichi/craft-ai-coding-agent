import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentTrace } from '../lib/trace';
import type { HealthResponse } from '../lib/protocol';
import { collectTaskHistory } from '../lib/history';
import { loadUiSnapshot } from '../lib/localCache';
import {
  DEFAULT_MAX_SAMPLES,
  OBSERVABILITY_SAMPLES_KEY,
  appendSample,
  completionRate,
  errorCodeDistribution,
  failedStepCount,
  formatClock,
  formatPercent,
  formatUptime,
  parseSamples,
  sampleDeltas,
  sampleFromHealth,
  serializeSamples,
  settledRuns,
} from '../lib/observability';
import type { RunSample } from '../lib/observability';
import EmptyState from './common/EmptyState';
import { useToast } from './common/Toast';

/** 采样存取通道：默认浏览器 localStorage；注入内存实现即可在无 DOM 环境复用。 */
export interface ObservabilityStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * 集成入口：外层把 health 轮询结果传进来即可，组件不新建任何请求。
 * 只传 health 的最小接法：<ObservabilityPanel health={health} notify={toast} />
 */
export interface ObservabilityPanelProps {
  /** 外层 health 轮询的最近一次结果；不传时面板只展示本地缓存里已有的采样。 */
  health?: HealthResponse | null;
  /** 保留的采样条数上限，默认 60 条（约一小时按分钟采样）。 */
  maxSamples?: number;
  /** 采样存取通道；默认 localStorage，隐私模式下自动退化为仅内存。传 null 表示不落盘。 */
  storage?: ObservabilityStorage | null;
  /** 运行记录来源（已解析的 trace）；不传则读本地缓存快照里各会话的 trace。 */
  traces?: AgentTrace[] | null;
  /** 操作反馈；不传则用全局 Toast（main.tsx 的 ToastProvider）。 */
  notify?: (text: string, kind?: 'info' | 'ok' | 'error') => void;
  /** 当前工作区绝对路径：错误码分布只统计该工作区的运行记录。不传退回全局键。 */
  scopeRoot?: string;
}

/** 浏览器存储：隐私模式或被禁用时返回 null，面板退化为仅内存采样。 */
function defaultStorage(): ObservabilityStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 读本地采样：坏 JSON 与坏条目由 parseSamples 丢弃，这里不再兜底判断。 */
function readSamples(storage: ObservabilityStorage | null, max: number): RunSample[] {
  if (!storage) return [];
  try {
    return parseSamples(storage.getItem(OBSERVABILITY_SAMPLES_KEY), max);
  } catch {
    return [];
  }
}

/** 本地缓存快照里各会话的 trace：错误码分布的基数，只读不请求。 */
function readCacheTraces(scopeRoot?: string): AgentTrace[] {
  // 按工作区读：可观测性面板不该把别的工作区的运行记录算进本工作区的错误分布。
  const entries = collectTaskHistory(loadUiSnapshot(scopeRoot));
  const traces: AgentTrace[] = [];
  for (const entry of entries) {
    if (entry.trace) traces.push(entry.trace);
  }
  return traces;
}

/** 趋势柱：宽度按区间内新增运行次数归一化，含失败区间用危险色。 */
function trendBar(addedTotal: number, addedFailed: number, maxAdded: number) {
  const width = maxAdded <= 0 ? 0 : Math.max(3, Math.round((addedTotal / maxAdded) * 100));
  const color = addedFailed > 0 ? 'var(--danger)' : 'var(--accent)';
  return (
    <span
      style={{
        display: 'inline-block',
        width: 56,
        height: 6,
        marginRight: 6,
        verticalAlign: 'middle',
        background: 'var(--surface-sunken)',
        borderRadius: 2,
      }}
    >
      <span
        style={{ display: 'block', width: width + '%', height: '100%', background: color, borderRadius: 2 }}
      />
    </span>
  );
}

/**
 * 可观测性面板：一屏看完运行时长、运行计数、近期趋势与错误码分布。
 * 只读：health 由外层轮询注入，本组件不发请求；采样写在自己独立的 localStorage 键上。
 */
export default function ObservabilityPanel({
  health = null,
  maxSamples = DEFAULT_MAX_SAMPLES,
  storage,
  traces = null,
  notify,
  scopeRoot,
}: ObservabilityPanelProps) {
  const toast = useToast();
  const say = useCallback(
    (text: string, kind: 'info' | 'ok' | 'error' = 'info') => {
      if (notify) notify(text, kind);
      else toast(text, kind);
    },
    [notify, toast],
  );

  // storage 省略时用 localStorage，传 null 时明确不落盘。
  const store = useMemo<ObservabilityStorage | null>(
    () => (storage === undefined ? defaultStorage() : storage),
    [storage],
  );
  const [samples, setSamples] = useState<RunSample[]>(() => readSamples(store, maxSamples));
  const [cacheTraces, setCacheTraces] = useState<AgentTrace[]>(readCacheTraces);
  const [loadedAt, setLoadedAt] = useState(() => new Date().toLocaleTimeString('zh-CN', { hour12: false }));

  // 每次 health 变化追加一条采样：计数没动就返回原数组，setSamples 不触发重渲染。
  useEffect(() => {
    if (!health) return;
    const next = sampleFromHealth(health, new Date().toISOString());
    setSamples((previous) => {
      const merged = appendSample(previous, next, maxSamples);
      if (merged === previous) return previous;
      if (store) {
        try {
          store.setItem(OBSERVABILITY_SAMPLES_KEY, serializeSamples(merged));
        } catch {
          // 容量超限或写入被拒：采样留在内存里，界面照常显示。
        }
      }
      return merged;
    });
  }, [health, maxSamples, store]);

  const allTraces = traces ?? cacheTraces;
  const buckets = useMemo(() => errorCodeDistribution(allTraces), [allTraces]);
  const failedSteps = useMemo(() => failedStepCount(allTraces), [allTraces]);

  const recent = useMemo(() => {
    const deltas = sampleDeltas(samples);
    const pairs = deltas.map((delta, index) => ({ delta, sample: samples[index] }));
    return pairs.slice(-12).reverse();
  }, [samples]);
  const maxAdded = useMemo(
    () => recent.reduce((max, pair) => Math.max(max, pair.delta.addedTotal), 1),
    [recent],
  );

  const refresh = useCallback(() => {
    setSamples(readSamples(store, maxSamples));
    setCacheTraces(readCacheTraces(scopeRoot));
    setLoadedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    say('已重读本地缓存：采样与 trace 都来自本机，不发起网络请求', 'ok');
  }, [maxSamples, say, store]);

  const runs = health?.runs ?? null;
  const rate = runs ? completionRate(runs) : null;
  const settled = runs ? settledRuns(runs) : 0;

  return (
    <section id="section-observability">
      <h2>可观测性</h2>
      <div className="section-bar">
        <label>
          运行时长与计数来自后端 /api/health 的只读快照，趋势与错误码来自浏览器本地缓存；本面板不发起请求。
        </label>
        <div className="row">
          <button type="button" onClick={refresh}>
            刷新
          </button>
          <span className="muted">
            {samples.length} 条采样 · trace {allTraces.length} 条 · 读取于 {loadedAt}
          </span>
        </div>
      </div>

      {runs === null ? (
        <EmptyState
          title="还没有收到 health 快照"
          hint="面板复用工作台对 /api/health 的轮询结果；后端连上后，这里会显示运行时长、运行计数与近期趋势。"
        />
      ) : (
        <div className="result-card">
          <h3>运行计数</h3>
          <table className="evt-table" style={{ margin: '10px 0' }}>
            <thead>
              <tr>
                <th>指标</th>
                <th>值</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>运行时长</td>
                <td>{formatUptime(health ? health.uptime_ms : 0)}</td>
                <td>本进程启动至今，重启后归零</td>
              </tr>
              <tr>
                <td>进入运行 total</td>
                <td>{runs.total}</td>
                <td>含正在进行中的运行</td>
              </tr>
              <tr>
                <td>完成 completed</td>
                <td>{runs.completed}</td>
                <td>内核返回 completed</td>
              </tr>
              <tr>
                <td>达到步数上限 max_steps</td>
                <td>{runs.max_steps}</td>
                <td>内核正常返回，不计失败</td>
              </tr>
              <tr>
                <td>失败 failed</td>
                <td>{runs.failed}</td>
                <td>运行期抛错（HTTP 500 或 SSE error 帧）</td>
              </tr>
              <tr>
                <td>正在运行 running</td>
                <td>{runs.running}</td>
                <td>total 减去已收工次数</td>
              </tr>
              <tr>
                <td>已收工</td>
                <td>{settled}</td>
                <td>completed + max_steps + failed，可与 running 对账</td>
              </tr>
              <tr>
                <td>完成率</td>
                <td>{formatPercent(rate)}</td>
                <td>completed 占已收工次数的比例</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="result-card">
        <h3>近期运行趋势（本地缓存）</h3>
        <div className="muted">
          每次 health 轮询追加一条采样，计数没变化时不重复落盘；最多保留 {maxSamples} 条，刷新页面后仍在。
        </div>
        {recent.length === 0 ? (
          <EmptyState
            title="本地还没有采样"
            hint="后端连上并完成一次 health 轮询后，这里会按时间倒序列出区间内新增的运行次数。"
          />
        ) : (
          <table className="evt-table" style={{ margin: '10px 0' }}>
            <thead>
              <tr>
                <th>采样时刻</th>
                <th>新增运行</th>
                <th>新增失败</th>
                <th>累计运行</th>
                <th>运行中</th>
                <th>备注</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((pair) => (
                <tr key={pair.sample.at + '-' + pair.sample.total} className={pair.delta.addedFailed > 0 ? 'bad' : undefined}>
                  <td>{formatClock(pair.sample.at)}</td>
                  <td>
                    {trendBar(pair.delta.addedTotal, pair.delta.addedFailed, maxAdded)}
                    {pair.delta.addedTotal}
                  </td>
                  <td>{pair.delta.addedFailed}</td>
                  <td>{pair.sample.total}</td>
                  <td>{pair.sample.running}</td>
                  <td>
                    {pair.delta.restarted
                      ? '服务重启，按新实例重新累计'
                      : pair.sample.running > 0
                        ? '有运行进行中'
                        : '已收工'}

                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="result-card">
        <h3>错误码分布</h3>
        <div className="muted">
          来自本地缓存 {allTraces.length} 条 trace 的 {failedSteps} 个失败步；失败步缺错误码时归入兜底码。
        </div>
        {buckets.length === 0 ? (
          <EmptyState
            title="本地缓存里还没有失败步"
            hint="跑一次任务后，失败步的错误码会按次数从多到少列在这里，便于判断哪类错误最常见。"
          />
        ) : (
          <table className="evt-table" style={{ margin: '10px 0' }}>
            <thead>
              <tr>
                <th>错误码</th>
                <th>次数</th>
                <th>占失败步</th>
                <th>涉及运行</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((bucket) => (
                <tr key={bucket.code} className={bucket.code === 'INTERNAL_ERROR' ? 'bad' : undefined}>
                  <td className="kind">{bucket.code}</td>
                  <td>{bucket.count}</td>
                  <td>{formatPercent(bucket.ratio)}</td>
                  <td>{bucket.runs}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="muted">
        计数只读且不落盘：进程重启后 uptime 与计数归零，趋势图按新实例重新累计；本面板不会主动请求 /api/health。
      </div>
    </section>
  );
}
