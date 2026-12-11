import { useEffect, useState } from 'react';
import Icon, { ICON_SIZES } from './common/icons';
import type { IconName } from './common/icons';
import {
  WORKSPACE_ROOT_EVENT,
  addWorkspaceRoot,
  readWorkspaceRoots,
  removeWorkspaceRoot,
  fetchWorkspaceInfo,
  rootLeaks,
  setActiveWorkspaceRoot,
} from '../api/client';

/** 视图注册表：活动栏图标、资源管理器分组与标签都从这里取，同一份信息只维护一处。 */
export type ViewId = 'chat' | 'workspace' | 'run' | 'replay' | 'compare' | 'sessions' | 'history' | 'plan' | 'skills' | 'batch' | 'sync';

// 顺序即 Ctrl+1…9 的目标（键盘只认 1-9）：历史追加在末尾，不挤走既有编号。
// 第 10、11 项没有数字快捷键，靠活动栏或命令面板打开——这是既有事实，文案必须同步说明。
export const VIEWS: ViewId[] = ['chat', 'workspace', 'run', 'replay', 'compare', 'sessions', 'history', 'plan', 'skills', 'batch', 'sync'];

export const VIEW_LABELS: Record<ViewId, string> = {
  chat: '对话',
  workspace: '工作区',
  run: '运行',
  replay: '回放',
  compare: '对比',
  sessions: '会话',
  history: '历史',
  plan: '计划',
  skills: '技能',
  batch: '批量编辑',
  sync: '同步队列',
};

export const VIEW_ICONS: Record<ViewId, IconName> = {
  chat: 'chat',
  workspace: 'workspace',
  run: 'run',
  replay: 'replay',
  compare: 'compare',
  sessions: 'sessions',
  history: 'clock',
  plan: 'run',
  skills: 'command',
  batch: 'file',
  sync: 'refresh',
};

/*
 * 原本这里还有 ViewGroup 与 VIEW_GROUPS（视图分组表）：
 * 侧栏曾用它把 11 个视图按「对话 / 编码 / 分析 / 管理 / 专业工具」分成可折叠的树。
 * 侧栏收敛为只放工作区内容后，分组表已无任何引用（死值导出门禁会拦下），故整体移除。
 * 视图切换现在只由 ActivityBar 承担，快捷键 Ctrl+1..9 与命令面板仍然可用。
 */

/**
 * 快捷键徽标口径：macOS 写 ⌘，其余写 Ctrl，与工具栏、帮助页三处一致。
 * 视图序号即 VIEWS 下标，外壳的 Ctrl+1…7 与这里同源，不另立映射。
 */
function modifierLabel(): string {
  if (typeof navigator === 'undefined') return 'Ctrl';
  return /mac/i.test(navigator.userAgent ?? '') ? '⌘' : 'Ctrl';
}

interface Props {
  active: ViewId;
  onSelect: (view: ViewId) => void;
  badges: Partial<Record<ViewId, number>>;
  collapsed: boolean;
  onToggleCollapse: () => void;
  /**
   * 可选：把选中的 root 同步给外层（会话状态里的 workspaceRoot）。
   * 不传时只写本地的多 root 注册表，文件与终端请求仍按注册表里的当前值发出。
   */
  onRootChange?: (root: string) => void;
  /**
   * 可选：新建对话。实测「侧边栏没法新建对话」——入口必须常驻在「对话」分组标题上，
   * 不传时不渲染这个按钮，其它调用点行为不变。
   */
  onNewChat?: () => void;
}

/**
 * 多工作区 root 选择：切换后本地保存的 root 列表与当前选中项都写进
 * localStorage，文件与终端请求随后的每一次调用都按新 root 发出；
 * 后端再用 resolveInside 复核一次，越界直接 400。
 */
function WorkspaceRootPicker({ onRootChange }: { onRootChange?: (root: string) => void }) {
  const [state, setState] = useState(() => readWorkspaceRoots());
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState('');
  /**
   * 工作区绝对路径：用户必须看得到「agent 到底在电脑哪个文件夹里干活」。
   * 之前这里只显示「工作区根」四个字，等于什么都没说。
   */
  const [absRoot, setAbsRoot] = useState('');
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchWorkspaceInfo()
      .then((info) => {
        if (alive) setAbsRoot(info.root);
      })
      .catch(() => {
        // 拉不到就保持空：宁可少显示，也不编一个假路径给用户。
        if (alive) setAbsRoot('');
      });
    return () => {
      alive = false;
    };
  }, []);

  /**
   * 打开电脑上的文件夹作为工作区（VS Code / Trae 的「打开文件夹」）。
   *
   * 桌面端才有原生对话框能力（window.codingAgentDesktop）；浏览器里没有，
   * 此时按钮不出现，而不是弹一个假的文件夹选择框。
   */
  const desktopBridge = (window as unknown as { codingAgentDesktop?: {
    chooseWorkspace?: () => Promise<string | null>;
    switchWorkspace?: (dir: string) => Promise<{ ok: boolean; root?: string; error?: string }>;
  } }).codingAgentDesktop;

  const openFolder = async () => {
    if (!desktopBridge?.chooseWorkspace || !desktopBridge?.switchWorkspace) return;
    setSwitching(true);
    setNote('选择文件夹…');
    try {
      const dir = await desktopBridge.chooseWorkspace();
      if (!dir) {
        setNote('已取消');
        return;
      }
      const result = await desktopBridge.switchWorkspace(dir);
      if (!result?.ok) {
        setNote(result?.error ?? '切换失败');
        return;
      }
      setNote('已打开 ' + (result.root ?? dir));
    } catch (error) {
      setNote('切换失败：' + (error instanceof Error ? error.message : String(error)));
    } finally {
      setSwitching(false);
    }
  };

  // 其它入口（命令面板、别的标签页）改了 root 时跟着同步，避免两处显示不一致。
  useEffect(() => {
    const sync = () => setState(readWorkspaceRoots());
    window.addEventListener(WORKSPACE_ROOT_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(WORKSPACE_ROOT_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const pick = (root: string) => {
    setNote('');
    const next = setActiveWorkspaceRoot(root);
    setState(next);
    onRootChange?.(next.active);
    setNote('已切换到 ' + (next.active === '.' ? '工作区根' : next.active) + '；文件树点「刷新」重取');
  };

  const add = () => {
    const value = draft.trim();
    if (!value) {
      setNote('先填写 root 目录，例如 src');
      return;
    }
    if (rootLeaks(value)) {
      setNote('root 必须是工作区内的相对目录');
      return;
    }
    setDraft('');
    const next = addWorkspaceRoot(value);
    setState(next);
    onRootChange?.(next.active);
    setNote('已新增并切换到 ' + next.active + '；文件树点「刷新」重取');
  };

  const drop = (root: string) => {
    setNote('');
    setState(removeWorkspaceRoot(root));
  };

  return (
    <div className="wb-explorer-root" aria-label="工作区 root">
      <div className="wb-explorer-root-row">
        <select
          className="host-select"
          aria-label="切换工作区 root"
          value={state.active}
          onChange={(event) => pick(event.target.value)}
        >
          {state.roots.map((root) => (
            <option key={root} value={root}>
              {root === '.' ? '工作区根' : root}
            </option>
          ))}
        </select>
        {state.active !== '.' ? (
          <button type="button" title={'从保存列表移除 ' + state.active} onClick={() => drop(state.active)}>
            移除
          </button>
        ) : null}
      </div>
      <div className="wb-explorer-root-row">
        <input
          type="text"
          value={draft}
          placeholder="src 或 packages/app"
          aria-label="新增工作区 root"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            add();
          }}
        />
        <button type="button" title="保存并切换到该 root" onClick={add}>
          添加
        </button>
      </div>
      {/*
        绝对路径展示：这是「工作区在电脑哪个文件夹」的唯一可信答案。
        title 属性给完整路径，方便悬停复制；过长时 CSS 省略而不是换行挤爆侧栏。
      */}
      <div className="wb-explorer-abs" title={absRoot}>
        {absRoot || '（未获取到工作区路径）'}
      </div>
      {desktopBridge?.chooseWorkspace ? (
        <div className="wb-explorer-root-row">
          <button
            type="button"
            className="wb-explorer-open"
            disabled={switching}
            onClick={() => void openFolder()}
            title="打开电脑上的文件夹作为工作区"
          >
            {switching ? '打开中…' : '打开文件夹'}
          </button>
        </div>
      ) : null}
      <div className={note && (note.startsWith('root') || note.startsWith('先填写')) ? 'wb-explorer-note err' : 'wb-explorer-note'}>
        {note || '当前 root ' + (state.active === '.' ? '工作区根' : state.active)}
      </div>
    </div>
  );
}

/**
 * 资源管理器：分组可折叠（VS Code 式 caret + 计数），条目是一级树行，
 * 选中项左侧 2px 强调竖线 + 加深底色，hover 提亮图标；底部固定 root 选择区。
 */
/*
 * active / onSelect / badges 仍保留在 Props 里（App 侧调用不变，接口兼容），
 * 但侧栏已不再渲染视图树——视图切换由 ActivityBar 负责。
 * 用下划线前缀声明「有意不读」，避免误删 Props 造成调用方改动。
 */
export default function Sidebar(props: Props) {
  const { collapsed, onToggleCollapse, onRootChange, onNewChat } = props;
  // 折叠状态是侧栏本地状态：只影响展开/收起，不改变当前视图。
  const [folded, setFolded] = useState<string[]>([]);
  const mod = modifierLabel();
  const toggleGroup = (title: string) =>
    setFolded((prev) => (prev.includes(title) ? prev.filter((item) => item !== title) : [...prev, title]));

  // 折叠时整块移出 DOM：外壳的 :has(.wb-sidebar) 随之失效，主区自动占满剩余列，不留空白。
  if (collapsed) return null;
  return (
    <aside className="wb-sidebar" id="wb-sidebar" aria-label="资源管理器">
      <div className="wb-sidebar-head">
        <span className="wb-sidebar-title">资源管理器</span>
        <span className="wb-sidebar-head-actions">
          {/*
            * 这里原本有个「折叠全部分组」按钮：它把所有视图分组一次收起来。
            * 侧栏收敛为只保留工作区区块后已经不存在「分组列表」，这个按钮点了也没有可见效果，
            * 属于会误导用户的死控件，故移除（VS Code 的资源管理器标题栏也没有对应按钮）。
            */}
          {/* 与活动栏底部常驻开关同一个动作、同一个方向语义：箭头指左 = 收起。
              图标不再用 panel，panel 已专属"对话停靠"，避免两处按钮看起来是同一件事。 */}
          <button
            type="button"
            className="wb-icon-btn"
            title="折叠资源管理器"
            aria-label="折叠资源管理器"
            aria-expanded={!collapsed}
            aria-controls="wb-sidebar"
            onClick={onToggleCollapse}
          >
            <span className="wb-sidebar-collapse-chevron">
              <Icon name="chevron" size={ICON_SIZES.md} />
            </span>
          </button>
        </span>
      </div>
      {/*
        * 侧栏不再列出全部视图。
        *
        * 真实缺陷（截图对照）：左侧活动栏已经用图标切换视图，侧栏里又把
        * 对话/编码/工作区/运行/分析/回放/对比/会话/历史/计划/技能/批量编辑/同步队列
        * 完全相同地再列一遍 —— 同一件事两套入口，既占空间又让人分不清点哪个。
        * VS Code / Trae 的分工是：活动栏负责「切到哪个视图」，侧栏只放「当前视图的内容」。
        * 这里照此收敛：侧栏只保留工作区区块（文件树入口与 root 选择），
        * 视图切换统一由 ActivityBar 承担，键盘仍可用 Ctrl+1..9 与命令面板。
        */}
      <nav className="wb-sidebar-nav" aria-label="工作区">
        {/*
          * 当前视图的快捷入口只保留「新建对话」这一个高频动作，
          * 它不属于视图切换，因此留在这里不会和活动栏重复。
          */}
        {onNewChat ? (
          <div className="wb-sidebar-section">
            <button
              type="button"
              className="wb-sidebar-new-chat-row"
              title="新建对话（发一条新任务，历史留在原会话）"
              onClick={onNewChat}
            >
              <Icon name="plus" size={ICON_SIZES.md} />
              <span>新建对话</span>
            </button>
          </div>
        ) : null}
        <div className="wb-sidebar-section">
          <button
            type="button"
            className="wb-sidebar-section-head"
            aria-expanded={!folded.includes('root')}
            onClick={() => toggleGroup('root')}
          >
            <span className={'wb-sidebar-caret' + (folded.includes('root') ? ' collapsed' : '')}>
              <Icon name="chevron" size={ICON_SIZES.sm} />
            </span>
            工作区 root
          </button>
          {folded.includes('root') ? null : <WorkspaceRootPicker onRootChange={onRootChange} />}
        </div>
      </nav>
      {/* 底栏只留品牌与版本：五阶段文案由状态条承载，这里只做工作区标识。 */}
      <div className="wb-sidebar-foot" title={'浏览 → 定位 → 理解 → 修改 → 验证；按 ? 打开快捷键帮助（' + mod + '+K 命令面板）'}>
        <span>Craft · 匠造</span>
        <span className="wb-sidebar-count">v0.1</span>
      </div>
    </aside>
  );
}
