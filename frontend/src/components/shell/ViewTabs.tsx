import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import { VIEWS, VIEW_ICONS, VIEW_LABELS } from '../Sidebar';
import type { ViewId } from '../Sidebar';

interface Props {
  active: ViewId;
  /** 用户点标签本体 / 键盘左右切换：需要「打开」语义（会重挂标签）。 */
  onSelect: (view: ViewId) => void;
  /**
   * 纯焦点切换：只改 active，不产生「打开」请求。
   *
   * 关闭当前标签后要把焦点挪到相邻标签，但绝不能走 onSelect ——
   * onSelect 会递增 openRequest.seq，而 openRequest 正是「重挂标签」的信号，
   * 会把刚关闭的那个标签所在的一轮更新搅乱。缺少这条通道时，
   * 关闭动作与复活信号共用同一个入口，是本文件反复出 bug 的根源。
   * 未提供时退化为 onSelect（旧调用方行为不变）。
   */
  onFocus?: (view: ViewId) => void;
  badges: Partial<Record<ViewId, number>>;
  /** 标签全部关掉时通知上层：主区改为空欢迎页，而不是悄悄留一个标签。 */
  onAllClosedChange?: (allClosed: boolean) => void;
  /** 外部显式请求打开某视图（欢迎页/活动栏点击），即使 active 未变也要重挂标签。 */
  openRequest?: { view: ViewId; seq: number } | null;
}

/** VS Code 式面包屑：视图 → 上下文说明；随当前视图变化，只读不可点。 */
const BREADCRUMB: Record<ViewId, string> = {
  chat: '当前会话',
  workspace: '文件树 / 编辑器',
  run: '任务 / 结果',
  replay: 'Trace / 事件',
  compare: '并排对比',
  sessions: '宿主 / 磁盘',
  history: '本地缓存 / trace 分享',
  plan: '计划 / 确认 / 执行',
  skills: '技能编排',
  batch: '多文件事务',
  sync: '离线队列 / 重放',
};

/** 主区视图标签：图标 + 徽标 + 可关闭 + 面包屑；tablist/tab 语义支持键盘左右切换。 */
export default function ViewTabs({ active, onSelect, onFocus, badges, onAllClosedChange, openRequest }: Props) {
  // 默认「无标签页」：打开应用先看到可操作的空欢迎页，而不是预挂 11 个视图标签。
  // 用户从活动栏/欢迎页/命令面板打开某个视图时，才单独挂上那一个标签。
  // 刷新后同样从空标签开始——标签是本次会话的工作区状态，不做持久化。
  const [closed, setClosed] = useState<ViewId[]>(VIEWS);
  const openViews = VIEWS.filter((view) => !closed.includes(view));
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  // 当前标签始终滚入视口：切换/关闭/恢复后都保证 active tab 可见。
  const revealActive = useCallback((view: ViewId) => {
    const host = scrollRef.current;
    if (!host) return;
    const node = host.querySelector<HTMLElement>('#tab-' + view);
    if (!node) return;
    const hostRect = host.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    if (rect.left < hostRect.left + 4) host.scrollBy({ left: rect.left - hostRect.left - 8, behavior: 'smooth' });
    else if (rect.right > hostRect.right - 4) host.scrollBy({ left: rect.right - hostRect.right + 8, behavior: 'smooth' });
  }, []);

  const syncScrollState = useCallback(() => {
    const host = scrollRef.current;
    if (!host) return;
    setCanScrollLeft(host.scrollLeft > 1);
    setCanScrollRight(host.scrollLeft + host.clientWidth < host.scrollWidth - 1);
  }, []);

  useEffect(() => {
    revealActive(active);
    syncScrollState();
  }, [active, openViews.length, revealActive, syncScrollState]);

  /*
   * 状态机只有一条规则：closed 是唯一真源，只有两个动作能改它。
   *   ① 用户点关闭叉 → 把该 view 加进 closed。
   *   ② 用户显式请求打开某视图（openRequest 变新）→ 把它从 closed 移除。
   *
   * 为什么不再用 active 变化做「复活」判断（这是反复修不好的根因）：
   * 关闭当前标签时，closeTab 会调 onSelect 把焦点切到相邻标签，
   * 于是 active 也变了。用 active 做信号就分不清「用户主动切视图」还是
   * 「关闭动作的副作用」，只能靠 suppressRestore 这类 ref 打补丁；
   * 而 ref 在 React 18 的批处理/StrictMode 双调用下会错位 —— 补丁本身成了新 bug。
   *
   * 现在改成：所有「用户主动打开视图」的入口（活动栏、命令面板、欢迎页、
   * 标签点击）在 App 侧统一走 requestOpenView，它递增 openRequest.seq。
   * 这个信号不与关闭动作重叠，所以不需要任何 ref 标记。
   */
  useEffect(() => {
    if (!openRequest) return;
    setClosed((prev) => (prev.includes(openRequest.view)
      ? prev.filter((item) => item !== openRequest.view)
      : prev));
  }, [openRequest]);

  function scrollTabs(delta: number) {
    scrollRef.current?.scrollBy({ left: delta, behavior: 'smooth' });
  }

  // 全部关闭后从标签条/欢迎页直接恢复：一次性重挂全部标签。
  function restoreTabs() {
    setClosed([]);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const index = openViews.indexOf(active);
    if (index === -1) return;
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = openViews[(index + delta + openViews.length) % openViews.length];
    onSelect(next);
  }

  /*
   * 关闭标签。
   *
   * 修过的真实缺陷（「叉点了不生效」）：原实现先 setClosed 再 onSelect(remaining[0])，
   * 而 onSelect 会把 active 换到另一个视图 —— 恢复 effect 看到「active 由外部切换」
   * 且 closed.includes(active) 成立，就把**刚关掉的那个**从 closed 里移回去，
   * 于是标签又出现了。表现为点叉没反应（尤其是关非当前标签时最明显）。
   *
   * 现在三件事分开做：
   *   ① 先算出关闭后的剩余集合，用函数式更新，避免读到旧 openViews；
   *   ② 用 suppressRestore 记号告诉恢复 effect「这次 active 变化是关闭引起的，别复活」；
   *   ③ 只有关掉的不是当前标签，才不碰 active —— 关非当前标签绝不该切换视图。
   */
  function closeTab(event: MouseEvent, view: ViewId) {
    event.stopPropagation();
    // 关闭后的剩余标签：基于当前渲染值算，closed 是唯一真源。
    const remaining = openViews.filter((item) => item !== view);

    // ① 只做一件事：把该 view 标记为关闭。不碰任何 ref、不碰 openRequest。
    setClosed((prev) => (prev.includes(view) ? prev : [...prev, view]));

    // ② 关的不是当前标签：active 保持不变，连焦点都不切（关背景标签不该抢走视图）。
    if (view !== active) return;

    if (remaining.length > 0) {
      // ③ 关的是当前标签且还有别的：焦点移到相邻标签，走纯切换通道。
      (onFocus ?? onSelect)(remaining[0]);
    }
    // ④ 关的是最后一个：什么都不做，主区自行进入空欢迎页。
  }

  // 全关状态上报：上层据此把主区换成欢迎页；重新打开任意视图后自动回到正常渲染。
  useEffect(() => {
    onAllClosedChange?.(openViews.length === 0);
  }, [openViews.length, onAllClosedChange]);

  return (
    <div className="wb-tabbar-wrap">
      <div className="wb-tabbar" role="tablist" aria-label="视图标签" onKeyDown={onKeyDown}>
        <button
          type="button"
          className="wb-tab-scroll-btn left"
          aria-label="向左滚动标签"
          title="向左滚动标签"
          disabled={!canScrollLeft}
          onClick={() => scrollTabs(-200)}
        >‹</button>
        <div className="wb-tabbar-scroll-region" ref={scrollRef} onScroll={syncScrollState}>
        {openViews.map((view) => {
          const count = badges[view];
          const isActive = active === view;
          return (
            <div key={view} className={'wb-tab-slot' + (isActive ? ' active' : '')}>
              <button
                type="button"
                role="tab"
                id={`tab-${view}`}
                aria-selected={isActive}
                aria-controls={`panel-${view}`}
                tabIndex={isActive ? 0 : -1}
                className={'wb-tab' + (isActive ? ' active' : '')}
                onClick={() => onSelect(view)}
              >
                <Icon name={VIEW_ICONS[view]} size={ICON_SIZES.md} />
                <span>{VIEW_LABELS[view]}</span>
                {count !== undefined && count > 0 ? <span className="wb-tab-count">{count}</span> : null}
              </button>
              <button
                type="button"
                className="wb-tab-close"
                title={`关闭 ${VIEW_LABELS[view]} 标签（视图保留在活动栏）`}
                aria-label={`关闭 ${VIEW_LABELS[view]} 标签`}
                onClick={(event) => closeTab(event, view)}
              >
                <Icon name="close" size={ICON_SIZES.sm} />
              </button>
            </div>
          );
        })}
        {openViews.length === 0 ? (
          <span className="wb-tab-all-closed">
            标签已全部关闭 · 点左侧活动栏任意视图可重新挂标签
            <button type="button" className="wb-tab-restore" onClick={restoreTabs}>恢复全部标签</button>
          </span>
        ) : null}
        </div>
        <button
          type="button"
          className="wb-tab-scroll-btn right"
          aria-label="向右滚动标签"
          title="向右滚动标签"
          disabled={!canScrollRight}
          onClick={() => scrollTabs(200)}
        >›</button>
      </div>
      <div className="wb-breadcrumb" aria-label="面包屑">
        <span className="wb-breadcrumb-root">工作台</span>
        <span className="wb-breadcrumb-sep">/</span>
        <span>{VIEW_LABELS[active]}</span>
        <span className="wb-breadcrumb-sep">/</span>
        <span className="wb-breadcrumb-leaf">{BREADCRUMB[active]}</span>
      </div>
    </div>
  );
}

