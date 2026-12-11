/**
 * Plan 模式的确认卡：先出计划，用户确认后才执行——CodeBuddy Plan 模式的硬契约。
 *
 * 相位由上层持有（chatMode.ts 的 advancePlanPhase 守门），本组件只渲染与回传：
 * 未答完的澄清问题不允许点「开始执行」，按钮直接 disabled，不做「点了没反应」的假交互。
 */
import { useState } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { PlanDraft, PlanPhase } from './chatMode';
import { canApprovePlan, unansweredCount } from './chatMode';
import './mode.css';

export interface PlanConfirmProps {
  phase: PlanPhase;
  draft: PlanDraft | null;
  /** 确认执行：带回澄清问题的答案，由上层转成任务文本再发送。 */
  onApprove: (answers: Record<string, string>) => void;
  /** 重新拆解。 */
  onReplan?: () => void;
  /** 放弃这次计划，回到普通输入。 */
  onDiscard?: () => void;
  className?: string;
}

const PHASE_TEXT: Record<PlanPhase, string> = {
  idle: '待拆解',
  planning: '正在拆解',
  review: '等待你确认',
  running: '执行中',
};

export default function PlanConfirm({ phase, draft, onApprove, onReplan, onDiscard, className }: PlanConfirmProps) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const questions = draft?.questions ?? [];
  const steps = draft?.steps ?? [];
  const missing = unansweredCount(draft, answers);
  const ready = canApprovePlan(phase, draft, answers);

  if (!draft || phase === 'idle') return null;

  return (
    <section className={'mode-plan' + (className ? ' ' + className : '')} aria-label="计划确认">
      <header className="mode-plan-head">
        <span className="mode-plan-title">执行计划</span>
        <span className={'mode-plan-phase ' + phase}>{PHASE_TEXT[phase]}</span>
        <span className="mode-plan-meta">
          {steps.length} 步
          {missing > 0 ? ' · 还有 ' + missing + ' 个问题待确认' : ''}
        </span>
      </header>

      <p className="mode-plan-goal" title={draft.goal}>{draft.goal}</p>

      {phase === 'planning' ? (
        <p className="mode-plan-note">正在按「浏览 → 定位 → 理解 → 修改 → 验证」拆解，完成后停在这里等你确认。</p>
      ) : null}

      {steps.length > 0 ? (
        <ol className="mode-plan-steps">
          {steps.map((step, index) => (
            <li key={step.id} className="mode-plan-step">
              <span className="mode-plan-step-no">{String(index + 1).padStart(2, '0')}</span>
              <span className="mode-plan-step-body">
                <span className="mode-plan-step-title">{step.title}</span>
                {step.why ? <span className="mode-plan-step-why">{step.why}</span> : null}
                {step.files && step.files.length > 0 ? (
                  <span className="mode-plan-step-files">{step.files.join(' · ')}</span>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mode-plan-note">还没有可执行的步骤。</p>
      )}

      {questions.length > 0 ? (
        <div className="mode-plan-questions">
          <span className="mode-plan-questions-title">执行前需要你确认</span>
          {questions.map((question) => (
            <div className="mode-plan-question" key={question.id}>
              <span className="mode-plan-question-text">{question.text}</span>
              {question.options && question.options.length > 0 ? (
                <span className="mode-plan-options">
                  {question.options.map((option) => (
                    <button
                      key={option}
                      type="button"
                      className={'mode-plan-option' + (answers[question.id] === option ? ' picked' : '')}
                      aria-pressed={answers[question.id] === option}
                      onClick={() => setAnswers((prev) => ({ ...prev, [question.id]: option }))}
                    >
                      {option}
                    </button>
                  ))}
                </span>
              ) : (
                <input
                  type="text"
                  className="mode-plan-answer"
                  aria-label={question.text}
                  value={answers[question.id] ?? ''}
                  placeholder="填写答案后即可执行"
                  onChange={(event) => setAnswers((prev) => ({ ...prev, [question.id]: event.target.value }))}
                />
              )}
            </div>
          ))}
        </div>
      ) : null}

      <footer className="mode-plan-foot">
        <button
          type="button"
          className="mode-plan-approve primary"
          disabled={!ready}
          title={ready ? '按这份计划开始执行' : '先把上面待确认的问题回答完'}
          onClick={() => onApprove(answers)}
        >
          <Icon name="check" size={ICON_SIZES.md} />
          开始执行
        </button>
        {onReplan ? (
          <button type="button" className="mode-plan-replan" onClick={onReplan}>重新拆解</button>
        ) : null}
        {onDiscard ? (
          <button type="button" className="mode-plan-discard" onClick={onDiscard}>放弃计划</button>
        ) : null}
        <span className="mode-plan-foot-note">确认之前不会改动任何文件。</span>
      </footer>
    </section>
  );
}
