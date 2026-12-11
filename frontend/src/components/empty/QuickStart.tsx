/**
 * 快速开始：把「这个空白能干什么」变成五张可直接运行的示例任务卡。
 *
 * 只读：不自带任何请求、不读存储；点卡片只把 prompt 交回给上层填进任务输入框。
 * 未传 onPick 时卡片退化为静态展示（data-static），仍可被读屏与键盘遍历。
 */
import type { Stage } from '../../lib/innovationPipeline';
import { QUICK_START_EXAMPLES, quickStartSummary } from '../../lib/emptyKit';
import type { QuickStartExample } from '../../lib/emptyKit';
import { GuideToggle, useGuideCollapse } from './guideCollapse';
import './empty.css';

export interface QuickStartProps {
  /** 示例任务；不传用内置五条（浏览 / 定位 / 理解 / 修改 / 验证各一条）。 */
  examples?: readonly QuickStartExample[];
  /** 点卡片：把该卡片的 prompt 填进任务输入框。不传则卡片不可点。 */
  onPick?: (prompt: string, example: QuickStartExample) => void;
  /** 一次显示几张卡；其余折进「换一组」。默认全显示。 */
  visible?: number;
  /** 标题右侧的补充说明，默认「点一条直接填进任务输入框」。 */
  hint?: string;
  /** 收起引导（受控）；传了就以外部为准，否则组件自己记住。 */
  collapsed?: boolean;
  /** 非受控初值；默认展开。 */
  defaultCollapsed?: boolean;
  /** 点收起 / 展开时回调下一状态。 */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** false 表示这一块不提供开关，始终展开。 */
  collapsible?: boolean;
  className?: string;
}

const STAGE_LABEL: Record<Stage, string> = {
  survey: '浏览',
  locate: '定位',
  understand: '理解',
  modify: '修改',
  verify: '验证',
};

export function QuickStart({
  examples = QUICK_START_EXAMPLES,
  onPick,
  visible,
  hint = '点一条直接填进任务输入框，再按运行',
  collapsed,
  defaultCollapsed = false,
  onCollapsedChange,
  collapsible = true,
  className,
}: QuickStartProps) {
  const list = typeof visible === 'number' ? examples.slice(0, Math.max(0, visible)) : examples;
  const interactive = typeof onPick === 'function';
  const fold = useGuideCollapse({ collapsed, defaultCollapsed, onCollapsedChange, collapsible });
  // 收紧后信息不丢：标题行换成一行摘要（几条示例、露出几条），点「展开」回到完整卡片。
  const summary = quickStartSummary(examples, visible);

  return (
    <section
      className={(className ? className + ' ' : '') + 'wb-qs'}
      aria-label="快速开始"
      id="section-quick-start"
      data-collapsed={fold.collapsed ? 'true' : 'false'}
    >
      <header className="wb-qs-head">
        <span className="wb-qs-title">快速开始</span>
        {fold.collapsed ? (
          <span className="wb-collapse-summary">{summary}</span>
        ) : (
          <span className="wb-qs-hint">{hint}</span>
        )}
        {fold.collapsible ? (
          <GuideToggle collapsed={fold.collapsed} label="快速开始引导" onToggle={fold.toggle} />
        ) : null}
      </header>
      {fold.collapsed ? null : (
      <ul className="wb-qs-grid">
        {list.map((example, index) => (
          <li key={example.id}>
            <button
              type="button"
              className="wb-qs-card"
              data-static={interactive ? 'false' : 'true'}
              disabled={!interactive}
              title={example.prompt}
              onClick={onPick ? () => onPick(example.prompt, example) : undefined}
            >
              <span className="wb-qs-card-top">
                <span className="wb-qs-index">{String(index + 1).padStart(2, '0')}</span>
                <span className="wb-qs-card-title">{example.title}</span>
                <span className="wb-qs-stage">{STAGE_LABEL[example.stage]}</span>
              </span>
              <span className="wb-qs-prompt">{example.prompt}</span>
              <span className="wb-qs-tools">
                {example.tools.map((tool) => (
                  <span key={tool} className="wb-qs-tool">
                    {tool}
                  </span>
                ))}
              </span>
            </button>
          </li>
        ))}
      </ul>
      )}
    </section>
  );
}

