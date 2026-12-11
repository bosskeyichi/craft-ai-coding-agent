import { useMemo } from 'react';
import type { CostResponse, ModelCostRow, SessionCostRow } from '../lib/protocol';
import {
  COST_TAG_LABEL,
  costSummary,
  costTag,
  estimatedRatio,
  formatTokens,
  formatUsd,
  groupPricing,
  sortModelRows,
  sortSessionRows,
} from '../lib/cost';
import EmptyState from './common/EmptyState';

/**
 * 成本与用量看板：本轮花费、累计花费、按模型分解、按会话分解与估算标记。
 *
 * 边界：
 * - 只读：数据由外层注入（GET /api/metrics/cost 的响应），本组件不发请求；
 * - 不伪造数据：未配置单价的模型显示「未配置单价」且金额按 0，估算用量单独标「估算用量」；
 * - 金额单位美元，价目口径为「每百万 token」。
 */
export interface CostPanelProps {
  /** /api/metrics/cost 的完整响应；不传时显示空态并说明数据来源。 */
  cost?: CostResponse | null;
  /** 最近一次运行相对上一次快照的花费增量（美元）；null/缺省时不显示该行。 */
  lastRunCostUsd?: number | null;
}

/** 标签徽标：三种状态各自可辨，不用颜色单独承载信息（文字同时出现）。 */
function CostTagBadge({ row }: { row: { priced: boolean; estimated: boolean } }) {
  const tag = costTag(row);
  const className = tag === 'priced' ? 'cost-tag ok' : tag === 'unknown' ? 'cost-tag bad' : 'cost-tag warn';
  return (
    <span className={className} title={COST_TAG_LABEL[tag]}>
      {COST_TAG_LABEL[tag]}
    </span>
  );
}

/** 一行模型成本：金额、token 与状态。 */
function modelRowCells(row: ModelCostRow) {
  return (
    <>
      <td className="kind">{row.provider}</td>
      <td className="kind">{row.model}</td>
      <td>{row.requests}</td>
      <td>{formatTokens(row.input_tokens)}</td>
      <td>{formatTokens(row.output_tokens)}</td>
      <td>{formatUsd(row.total_cost_usd)}</td>
      <td>
        <CostTagBadge row={row} />
      </td>
    </>
  );
}

/** 一行会话成本。 */
function sessionRowCells(row: SessionCostRow) {
  return (
    <>
      <td className="kind">{row.sessionId}</td>
      <td>{row.requests}</td>
      <td>{formatTokens(row.input_tokens + row.output_tokens)}</td>
      <td>{formatUsd(row.total_cost_usd)}</td>
      <td>
        <CostTagBadge row={row} />
      </td>
    </>
  );
}

export default function CostPanel({ cost = null, lastRunCostUsd = null }: CostPanelProps) {
  const snapshot = cost?.cost ?? null;
  const modelRows = useMemo(() => (snapshot ? sortModelRows(snapshot.by_model) : []), [snapshot]);
  const sessionRows = useMemo(() => (snapshot ? sortSessionRows(snapshot.by_session) : []), [snapshot]);
  const pricingGroups = useMemo(() => (cost ? groupPricing(cost.pricing) : []), [cost]);
  const ratio = snapshot ? estimatedRatio(snapshot) : null;
  const summary = snapshot ? costSummary(snapshot) : '';

  return (
    <div className="result-card" id="section-cost">
      <h3>成本与用量</h3>
      <div className="muted">
        金额来自 GET /api/metrics/cost 的只读快照，单价口径为「每百万 token 的美元」；未配置单价的模型金额按 0
        计并标注，估算用量（Provider 未上报 usage）单独标注，不当作真实账单。
      </div>

      {snapshot === null ? (
        <EmptyState
          title="还没有成本快照"
          hint="后端连上并完成一次运行后，这里会显示本轮与累计花费、按模型分解和估算标记。"
        />
      ) : (
        <>
          <table className="evt-table" style={{ margin: '10px 0' }}>
            <thead>
              <tr>
                <th>项</th>
                <th>值</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>累计花费</td>
                <td>{formatUsd(snapshot.total.total_cost_usd)}</td>
                <td>已配置单价部分的金额合计；含未定价模型时另有说明</td>
              </tr>
              <tr>
                <td>本轮花费</td>
                <td>{lastRunCostUsd === null ? '—' : formatUsd(lastRunCostUsd)}</td>
                <td>最近一次运行相对上一次快照的增量</td>
              </tr>
              <tr>
                <td>输入 / 输出 token</td>
                <td>
                  {formatTokens(snapshot.total.input_tokens)} / {formatTokens(snapshot.total.output_tokens)}
                </td>
                <td>命中缓存的输入 token 单独按缓存单价计</td>
              </tr>
              <tr>
                <td>估算用量占比</td>
                <td>{ratio === null ? '—' : Math.round(ratio * 100) + '%'}</td>
                <td>Provider 未上报 usage、由内核按 4 字符 ≈ 1 token 估算的部分</td>
              </tr>
              <tr className={snapshot.unknown_models.length > 0 ? 'bad' : undefined}>
                <td>未配置单价的模型</td>
                <td>{snapshot.unknown_models.length === 0 ? '无' : snapshot.unknown_models.length}</td>
                <td>{snapshot.unknown_models.length === 0 ? '全部模型均可核对金额' : snapshot.unknown_models.join('、')}</td>
              </tr>
            </tbody>
          </table>
          <div className="muted">{summary}</div>

          <h4>按模型分解</h4>
          {modelRows.length === 0 ? (
            <EmptyState title="还没有模型用量" hint="运行一次任务后，各模型的请求数、token 与金额会列在这里。" />
          ) : (
            <table className="evt-table" style={{ margin: '10px 0' }}>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>模型</th>
                  <th>请求数</th>
                  <th>输入 token</th>
                  <th>输出 token</th>
                  <th>金额</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {modelRows.map((row) => (
                  <tr key={row.provider + '|' + row.model} className={row.priced ? undefined : 'bad'}>
                    {modelRowCells(row)}
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h4>按会话分解</h4>
          {sessionRows.length === 0 ? (
            <EmptyState title="还没有会话用量" hint="运行请求带上 sessionId 后，成本会按会话分别累计。" />
          ) : (
            <table className="evt-table" style={{ margin: '10px 0' }}>
              <thead>
                <tr>
                  <th>会话</th>
                  <th>请求数</th>
                  <th>token 合计</th>
                  <th>金额</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {sessionRows.map((row) => (
                  <tr key={row.sessionId} className={row.priced ? undefined : 'bad'}>
                    {sessionRowCells(row)}
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h4>单价表</h4>
          <div className="muted">
            单价是可配置项：默认表只收录公开可核对的价目，其余模型一律标「未配置单价」，不猜价格。
          </div>
          {pricingGroups.length === 0 ? (
            <EmptyState title="单价表为空" hint="配置 backend 的 pricing 选项后，这里会按 Provider 列出每个模型的单价。" />
          ) : (
            <table className="evt-table" style={{ margin: '10px 0' }}>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>模型</th>
                  <th>输入 $/M</th>
                  <th>输出 $/M</th>
                  <th>缓存输入 $/M</th>
                  <th>来源</th>
                </tr>
              </thead>
              <tbody>
                {pricingGroups.flatMap((group) =>
                  group.entries.map((entry) => (
                    <tr key={group.provider + '|' + entry.model}>
                      <td className="kind">{group.provider}</td>
                      <td className="kind">{entry.model}</td>
                      <td>{entry.input_per_million_usd}</td>
                      <td>{entry.output_per_million_usd}</td>
                      <td>{entry.cached_input_per_million_usd ?? entry.input_per_million_usd}</td>
                      <td>{entry.source ?? '—'}</td>
                    </tr>
                  )),
                )}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
}
