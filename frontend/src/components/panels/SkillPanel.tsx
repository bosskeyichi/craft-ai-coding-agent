import { useMemo } from 'react';
import EmptyState from '../common/EmptyState';
import { skillRows, skillStats } from '../../lib/panelApi';
import type { SkillSummary } from '../../lib/panelApi';

/**
 * 技能编排面板：只读展示后端技能注册表里的技能清单（名称 / 步骤 / 描述），
 * 运行与否由调用方决定，面板自身不发请求、不持有执行状态。
 *
 * 接线（App 侧）：
 *   import { SkillPanel } from './components/panels';
 *   <SkillPanel skills={skills} onRunSkill={(name) => void runSkill(name)} runningSkill={running} />
 * skills 来自哪个接口由调用方决定；面板只要求形如 { name, description, steps }。
 */
export interface SkillPanelProps {
  /** 技能清单，顺序即展示顺序（后端 listSkills 已按名称排序）。 */
  skills: readonly SkillSummary[];
  /** 运行技能：面板只上报技能名，执行与落到哪条会话由调用方决定；不传则不渲染操作列。 */
  onRunSkill?: (name: string) => void;
  /** 正在运行的技能名，与 onRunSkill 配对使用；仅用于禁用按钮与文案，不影响数据。 */
  runningSkill?: string | null;
}

export function SkillPanel({ skills, onRunSkill, runningSkill = null }: SkillPanelProps) {
  const rows = useMemo(() => skillRows(skills), [skills]);
  const stats = useMemo(() => skillStats(rows), [rows]);

  return (
    <section id="section-skills">
      <h2>技能编排</h2>
      <div className="section-bar">
        <label>
          技能只编排七工具的执行顺序（list_dir / glob / grep / read / write / edit / bash），不新增工具；面板只读清单，运行由调用方发起。
        </label>
        <div className="row">
          <span className="muted">
            {stats.skills} 个技能 · 共 {stats.steps} 步
            {stats.span === '' ? '' : ' · 每个技能 ' + stats.span}
          </span>
        </div>
      </div>

      {rows.length === 0 ? (
        <EmptyState
          title="还没有注册技能"
          hint="技能在后端注册表里登记后，会按名称列出步骤顺序与用途；注册前这里保持空态，不占位。"
        />
      ) : (
        <div className="result-card">
          <table className="evt-table" style={{ margin: '10px 0' }}>
            <thead>
              <tr>
                <th>技能</th>
                <th>步骤</th>
                <th>描述</th>
                {onRunSkill ? <th>操作</th> : null}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.name}>
                  <td className="kind">{row.name}</td>
                  <td>
                    <div>
                      {row.steps.length === 0 ? (
                        <span className="muted">（没有步骤）</span>
                      ) : (
                        row.steps.map((step, index) => (
                          <span key={step + '-' + index}>
                            {index === 0 ? '' : ' → '}
                            <span className="badge">{step}</span>
                          </span>
                        ))
                      )}
                    </div>
                    <div className="muted">
                      {row.stepCount} 步 · 涉及 {row.toolCount} 种工具 · {row.route}
                    </div>
                  </td>
                  <td>{row.description === '' ? <span className="muted">（没有描述）</span> : row.description}</td>
                  {onRunSkill ? (
                    <td>
                      <button
                        type="button"
                        onClick={() => onRunSkill(row.name)}
                        disabled={runningSkill === row.name}
                        title={
                          runningSkill === row.name
                            ? '该技能正在运行，完成后可再次运行'
                            : '按步骤顺序运行技能 ' + row.name
                        }
                      >
                        {runningSkill === row.name ? '运行中…' : '运行'}
                      </button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="muted">
        步骤按顺序执行，任一步失败即停：后续步骤不会被调用，失败步与已完成步骤都会留在轨迹里。
      </div>
    </section>
  );
}
