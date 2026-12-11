import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, '..', 'frontend');

function read(relative: string): string {
  return fs.readFileSync(path.join(FRONTEND, relative), 'utf8');
}

/** 剥注释：注释里写按钮文案不算渲染，避免门禁被文档式注释骗过。 */
function stripComments(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return withoutBlock
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
}

describe('侧边栏 · 新建对话入口', () => {
  const sidebar = read('src/components/Sidebar.tsx');
  const code = stripComments(sidebar);

  /*
   * 契约演进：侧栏已按 VS Code / Trae 分工收敛——活动栏负责切视图，
   * 侧栏只放当前视图内容。原先「对话分组标题右侧的小图标按钮」随视图树一起移除，
   * 改为侧栏顶部的整行入口（与资源管理器里的一级动作同形态）。
   * 测试意图不变：入口存在、键盘可达、不与其它 button 嵌套。
   */
  it('Sidebar 暴露 onNewChat 回调，并渲染侧栏顶部的整行新建入口', () => {
    expect(code).toContain('onNewChat?: () => void;');
    expect(code).toContain('onNewChat } = props');
    // 入口用整行按钮，类名可被测试与守卫定位。
    expect(code).toContain('wb-sidebar-new-chat-row');
    expect(code).toContain('onClick={onNewChat}');
    // 侧栏不再重复渲染视图树：这是本轮布局收敛的核心，防止回退。
    expect(code).not.toContain('VIEW_GROUPS.map');
  });

  it('新建入口可键盘可达：标题 + 焦点环 + 不小于 24px 的命中区', () => {
    const start = code.indexOf('wb-sidebar-new-chat-row');
    const button = code.slice(start, start + 420);
    expect(button, '缺少可读说明').toContain('title="新建对话');
    expect(button, '缺少可见文案').toContain('新建对话</span>');
    // 焦点环与命中区由 .wb-sidebar-new-chat-row 提供。
    const css = read('src/styles/app.css');
    const rule = css.slice(css.indexOf('.wb-sidebar-new-chat-row'));
    expect(rule, '缺少焦点环').toMatch(/:focus-visible \{[^}]*outline:/);
    expect(rule, '命中区不足 24px').toMatch(/height:\s*(2[4-9]|[3-9]\d)px/);
  });

  it('入口是独立 button，不与其它 button 嵌套', () => {
    // button 套 button 是非法 HTML，浏览器会重排 DOM，键盘焦点也会错乱。
    const start = code.indexOf('wb-sidebar-new-chat-row');
    expect(start, '找不到新建入口').toBeGreaterThan(-1);
    const open = code.lastIndexOf('<button', start);
    const close = code.indexOf('</button>', start);
    expect(open, '入口应位于 button 开标签之后').toBeGreaterThan(-1);
    // 开标签与闭标签之间不得再出现第二个 <button。
    expect(code.slice(open + 7, close)).not.toContain('<button');
  });
});

describe('侧边栏新建对话 · App 接线', () => {
  const app = stripComments(read('src/App.tsx'));

  it('装配 Sidebar 时传 onNewChat：真调 createHost，切视图由 createHost 负责', () => {
    const start = app.indexOf('onNewChat={() => {');
    expect(start).toBeGreaterThan(-1);
    const wiring = app.slice(start, start + 200);
    expect(wiring).toContain('void createHost();');
    /*
     * 切视图的职责已收进 createHost：那里用的是 requestOpenView（会重挂标签），
     * 而不是 setView。原来这里断言 setView('chat') 是把「点了要能看见对话」
     * 这个意图绑在了错误的实现细节上——setView 恰好是修不动的那个 bug。
     * 现在断言意图本身：入口调 createHost，且 createHost 里用 requestOpenView 切到对话。
     */
    expect(wiring, '侧栏入口不应再自带 setView（会与 createHost 的 requestOpenView 重复）')
      .not.toContain("setView('chat');");
    // createHost 是既有实现：调真实 POST /api/host/sessions，不是本地假造会话。
    expect(app).toContain('const createHost = useCallback(async () => {');
    expect(app).toContain('await createHostSession();');
    const create = app.slice(app.indexOf('const createHost = useCallback'));
    expect(create.slice(0, 2000), 'createHost 必须用 requestOpenView 切到对话并重挂标签')
      .toContain("requestOpenView('chat')");
  });
});

describe('会话视图 · sessions 分支显式渲染面板', () => {
  const app = stripComments(read('src/App.tsx'));

  it("renderView 有显式 if (view === 'sessions') 分支，不再靠末尾兜底", () => {
    const start = app.indexOf("if (view === 'sessions') {");
    expect(start).toBeGreaterThan(-1);
    expect(app.slice(start, start + 400)).toContain('return renderSessionsView();');
  });

  it('sessions 视图内容包含 SessionsPanel，且「新建会话」接 createHost', () => {
    const start = app.indexOf('function renderSessionsView()');
    expect(start).toBeGreaterThan(-1);
    const view = app.slice(start, start + 2000);
    expect(view).toContain('<SessionsPanel');
    expect(view).toContain('onNewHost={() => void createHost()}');
    expect(view).toContain('onSelectHost={selectHost}');
    // 面板自带的「新建会话」按钮保持原样：两处入口并存是需求方认可的设计。
    expect(read('src/components/SessionsPanel.tsx')).toContain('新建会话');
  });

  it('对话视图空态保留新建入口：没有会话时主区仍能新建', () => {
    const panel = stripComments(read('src/components/ChatPanel.tsx'));
    expect(panel).toContain('onNewSession');
    expect(panel).toContain('新建会话');
  });
});
