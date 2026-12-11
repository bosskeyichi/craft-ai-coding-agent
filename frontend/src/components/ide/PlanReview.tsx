/**
 * 计划确认（照 CodeBuddy Plan 模式的真实流程）：
 * 需求先被拆成有序任务，每条带「为什么这一步」与涉及文件；
 * 需求不清时先给澄清问题（可勾选），用户确认或补充后才开始执行。
 *
 * 状态机由上层持有：planning（正在拆解）/ review（等待确认）/ running（执行中）。
 * review 态的按钮语义与 CodeBuddy 一致：先勾选要澄清的问题或直接确认，再开始生成。
 * 只读：不发起请求、不写文件，确认意图通过 onApprove 回传给上层。
 */
import { useMemo, useState } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import '../../styles/ide.css';

export type PlanPhase = 'planning' | 'review' | 'running';

export interface PlanTask {
  id: string;
  /** 任务标题，动词开头。 */
  title: string;
  /** 为什么需要这一步。 */
  why?: string;
  /** 涉及的文件或路径。 */
  files?: readonly string[];
  /** 工作量提示：小 / 中 / 大。 */
  size?: 'S' | 'M' | 'L';
}

export interface PlanQuestion {
  id: string;
  /** 待澄清的问题。 */
  text: string;
  /** 给出可选项，点一下就把答案带回去。 */
  options?: readonly string[];
}

export interface PlanReviewProps {
  phase: PlanPhase;
  /** 一句话目标，来自用户原始需求。 */
  goal: string;
  tasks: readonly PlanTask[];
  /** 需求不清时的澄清问题；为空表示没有疑问，可直接执行。 */
  questions?: readonly PlanQuestion[];
  /** 点「开始执行」：带回勾选的问题答案与确认意图。 */
  onApprove?: (answers: Record<string, string>) => void;
  /** 点「重新拆解」。 */
  onReplan?: () => void;
  /** 执行中时回到计划视图。 */
  onViewPlan?: () => void;
  /** 显示在标题右侧的补充说明。 */
  note?: string;
  className?: string;
}

const PHASE_LABEL: Record<PlanPhase, string> = {
  planning: '正在拆解任务',
  review: '等待确认',
  running: '执行中',
};

export function PlanReview(props: PlanReviewProps) {
  const { phase, goal, tasks, questions, onApprove, onReplan, onViewPlan, note, className } = props;
  const list = questions ?? [];
  const [picked, setPicked] = useState<Record<string, string>>({});
  const fileCount = useMemo(
    () => new Set(tasks.flatMap((task) => task.files ?? [])).size,
    [tasks],
  );
  const canApprove = phase === 'review' && tasks.length > 0;

  return (
    <section className={'ide-plan' + (className ? ' ' + className : '')} aria-label="计划确认">
      <header className="ide-plan-head">
        <span className="ide-plan-title">计划</span>
        <span className={'ide-plan-phase ' + phase}>{PHASE_LABEL[phase]}</span>
        <span className="ide-plan-meta">
          {tasks.length} 步 · 涉及 {fileCount} 个文件
          {list.length > 0 ? ' · ' + list.length + ' 个待澄清问题' : ''}
        </span>
        {note ? <span className="ide-plan-note">{note}</span> : null}
      </header>

      <p className="ide-plan-goal" title={goal}>{goal}</p>

      {phase === 'planning' ? (
        <p className="ide-plan-empty">正在把需求拆成有序任务，稍后在这里确认。</p>
      ) : tasks.length === 0 ? (
        <p className="ide-plan-empty">还没有计划：先描述要做的事，再让 agent 拆解。</p>
      ) : (
        <ol className="ide-plan-list">
          {tasks.map((task, index) => (
            <li key={task.id} className="ide-plan-task">
              <span className="ide-plan-order">{String(index + 1).padStart(2, '0')}</span>
              <div className="ide-plan-body">
                <span className="ide-plan-task-title">
                  {task.title}
                  {task.size ? <span className="ide-plan-size">{task.size}</span> : null}
                </span>
                {task.why ? <span className="ide-plan-why">{task.why}</span> : null}
                {task.files && task.files.length > 0 ? (
                  <span className="ide-plan-files">
                    {task.files.map((file) => (
                      <span key={file} className="ide-plan-file" title={file}>{file}</span>
                    ))}
                  </span>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      )}

      {list.length > 0 && phase !== 'planning' ? (
        <div className="ide-plan-questions">
          <span className="ide-plan-subtitle">待确认</span>
          {list.map((question) => (
            <div key={question.id} className="ide-plan-question">
              <span className="ide-plan-question-text">{question.text}</span>
              {question.options && question.options.length > 0 ? (
                <span className="ide-plan-options">
                  {question.options.map((option) => {
                    const isPicked = picked[question.id] === option;
                    return (
                      <button
                        key={option}
                        type="button"
                        className={'ide-plan-option' + (isPicked ? ' active' : '')}
                        aria-pressed={isPicked}
                        onClick={() =>
                          setPicked((prev) => ({ ...prev, [question.id]: isPicked ? '' : option }))
                        }
                      >
                        {option}
                      </button>
                    );
                  })}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <footer className="ide-plan-foot">
        {phase === 'running' ? (
          <>
            <span className="ide-plan-running">
              <span className="ide-status-dot busy" aria-hidden="true" />按计划执行中
            </span>
            {onViewPlan ? (
              <button type="button" className="ide-btn" onClick={onViewPlan}>查看计划</button>
            ) : null}
          </>
        ) : (
          <>
            <button
              type="button"
              className="ide-btn primary"
              disabled={!canApprove}
              onClick={() => onApprove?.(picked)}
            >
              开始执行
            </button>
            {onReplan ? (
              <button type="button" className="ide-btn" onClick={onReplan}>
                <Icon name="refresh" size={ICON_SIZES.sm} /> 重新拆解
              </button>
            ) : null}
            <span className="ide-plan-hint">确认后才会改文件；问题不答也可以先执行。</span>
          </>
        )}
      </footer>
    </section>
  );
}
