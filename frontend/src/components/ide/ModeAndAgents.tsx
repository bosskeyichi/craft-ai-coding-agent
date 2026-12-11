/**
 * Agent 列表（照 Trae 的 Multi Agents）：每个 agent 一行，显示角色、状态与当前动作。
 *
 * 工作模式只有 IDE 一种，不存在第二套模式开关；对话模式只有 CodeBuddy 官方的
 * Ask / Plan / Craft（components/mode，全应用唯一真源）。
 * 本组件只负责「有哪些 agent、各自在做什么」，不渲染任何模式切换。
 *
 * 点一行切换当前 agent；状态点用灰度与语义色区分。受控组件：选中项由上层持有。
 */
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';
import '../../styles/ide.css';

export type AgentState = 'idle' | 'working' | 'blocked';

export interface AgentEntry {
  id: string;
  name: string;
  /** 一句话职责，例如「定位与阅读」「修改与验证」。 */
  role: string;
  state: AgentState;
  /** 正在做的事；空表示没有任务。 */
  action?: string;
  icon?: IconName;
  /** 子 agent 标记，行前多缩进一级。 */
  sub?: boolean;
}

const STATE_LABELS: Record<AgentState, string> = { idle: '空闲', working: '进行中', blocked: '待确认' };

export interface ModeAndAgentsProps {
  agents: readonly AgentEntry[];
  activeAgentId?: string | null;
  onSelectAgent?: (agent: AgentEntry) => void;
  /** 列表标题，默认「Agent」。 */
  title?: string;
  /** 右上角动作区，例如「新建 agent」。 */
  actions?: ReactNode;
  /** 无 agent 时的提示。 */
  emptyHint?: string;
  className?: string;
}

export function ModeAndAgents(props: ModeAndAgentsProps) {
  const { agents, activeAgentId, onSelectAgent, actions, className } = props;
  const title = props.title ?? 'Agent';
  const emptyHint = props.emptyHint ?? '还没有 agent，先新建一个再分配任务';
  return (
    <section className={'ide-agents' + (className ? ' ' + className : '')} aria-label="Agent 列表">
      <header className="ide-agents-head">
        <span className="ide-agents-title">{title}</span>
        {actions ? <div className="ide-agents-actions">{actions}</div> : null}
      </header>
      {agents.length === 0 ? (
        <p className="ide-agents-empty">{emptyHint}</p>
      ) : (
        <ul className="ide-agent-list">
          {agents.map((item) => {
            const isActive = item.id === activeAgentId;
            return (
              <li key={item.id} className={'ide-agent-item' + (isActive ? ' active' : '') + (item.sub ? ' sub' : '')}>
                <button
                  type="button"
                  className="ide-agent-row"
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => onSelectAgent?.(item)}
                >
                  <span className={'ide-agent-dot ' + item.state} aria-label={STATE_LABELS[item.state]} />
                  <Icon name={item.icon ?? 'chat'} size={ICON_SIZES.md} />
                  <span className="ide-agent-name">{item.name}</span>
                  <span className="ide-agent-role">{item.role}</span>
                  <span className={'ide-agent-state ' + item.state}>{STATE_LABELS[item.state]}</span>
                </button>
                {item.action ? <p className="ide-agent-action">{item.action}</p> : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
