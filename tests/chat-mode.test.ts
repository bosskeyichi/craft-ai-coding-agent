import { describe, expect, it } from 'vitest';
import {
  CHAT_MODES,
  DEFAULT_CHAT_MODE,
  advancePlanPhase,
  canApprovePlan,
  isModeShortcut,
  modeOption,
  nextChatMode,
  planToTaskText,
  unansweredCount,
} from '../frontend/src/components/mode/chatMode';
import { planDraftFromSteps } from '../frontend/src/components/mode/chatMode';
import type { PlanDraft } from '../frontend/src/components/mode/chatMode';
import { buildPlanView } from '../frontend/src/lib/planUi';
import {
  DEFAULT_STARTUP_PREFS,
  STARTUP_PREF_COPY,
  STARTUP_PREF_KEY,
  readStartupPrefs,
  shouldRestoreOnStartup,
  writeStartupPrefs,
} from '../frontend/src/components/mode/startup';
import type { StartupPrefs } from '../frontend/src/components/mode/startup';
import fs from 'node:fs';
import path from 'node:path';

const ACTIVITY_BAR = path.join(__dirname, '..', 'frontend', 'src', 'components', 'shell', 'ActivityBar.tsx');
const activityBarSource = (): string => fs.readFileSync(ACTIVITY_BAR, 'utf8');

const draft: PlanDraft = {
  goal: '把 hello 改成 hi 并运行验证',
  steps: [
    { id: 's1', title: '列出工作区结构', files: ['src'] },
    { id: 's2', title: '搜索 hello 的所有调用点', files: ['src/hello.js', 'src/app.js'] },
    { id: 's3', title: '改写 hello 并执行验证' },
  ],
};

describe('对话模式 · Ask/Plan/Craft（照 CodeBuddy 官方三模式）', () => {
  it('三模式顺序固定，默认是精编', () => {
    expect(CHAT_MODES).toEqual(['ask', 'plan', 'craft']);
    expect(DEFAULT_CHAT_MODE).toBe('craft');
    expect(modeOption('plan').label).toBe('规划');
  });

  it('每个模式都给出会做什么、不会做什么的说明', () => {
    // 说明必须写到"不改文件"这类边界，否则用户无从判断该选哪个。
    expect(modeOption('ask').hint).toContain('不改任何文件');
    expect(modeOption('plan').hint).toContain('你确认后才开始执行');
    expect(modeOption('craft').hint).toContain('逐条列出改动');
  });

  it('快捷键循环：问答 → 规划 → 精编 → 问答', () => {
    expect(nextChatMode('ask')).toBe('plan');
    expect(nextChatMode('plan')).toBe('craft');
    expect(nextChatMode('craft')).toBe('ask');
  });

  it('Alt+I 与 Cmd+I 命中，Shift 组合与其它键不抢', () => {
    expect(isModeShortcut({ key: 'i', altKey: true })).toBe(true);
    expect(isModeShortcut({ key: 'I', metaKey: true })).toBe(true);
    expect(isModeShortcut({ key: 'i', altKey: true, shiftKey: true })).toBe(false);
    expect(isModeShortcut({ key: 'i' })).toBe(false);
    expect(isModeShortcut({ key: 'k', altKey: true })).toBe(false);
  });
});

describe('计划确认 · 先出计划再执行，不能自动开跑', () => {
  it('正常流转：拆解 → 等待确认 → 执行', () => {
    expect(advancePlanPhase('idle', 'start')).toBe('planning');
    expect(advancePlanPhase('planning', 'planned')).toBe('review');
    expect(advancePlanPhase('review', 'approve')).toBe('running');
  });

  it('拆解完成只到等待确认，绝不直接进执行', () => {
    // 这是本次的核心契约：CodeBuddy 的 Plan 必须先让用户点开始。
    const afterPlanned = advancePlanPhase('planning', 'planned');
    expect(afterPlanned).toBe('review');
    expect(afterPlanned).not.toBe('running');
  });

  it('未经 review 直接 approve 被拒绝，返回 null 而不是放行', () => {
    expect(advancePlanPhase('idle', 'approve')).toBeNull();
    expect(advancePlanPhase('planning', 'approve')).toBeNull();
    expect(advancePlanPhase('running', 'approve')).toBeNull();
  });

  it('执行中不能再拆解，只能重置', () => {
    expect(advancePlanPhase('running', 'replan')).toBeNull();
    expect(advancePlanPhase('running', 'reset')).toBe('idle');
  });

  it('只有 review 且有步骤才允许确认', () => {
    expect(canApprovePlan('review', draft, {})).toBe(true);
    expect(canApprovePlan('planning', draft, {})).toBe(false);
    expect(canApprovePlan('review', null, {})).toBe(false);
    expect(canApprovePlan('review', { goal: 'x', steps: [] }, {})).toBe(false);
  });

  it('有澄清问题未答完时不许确认，答完才放行', () => {
    const asked: PlanDraft = {
      ...draft,
      questions: [
        { id: 'q1', text: 'hello 只出现在 src 下吗？', options: ['是', '还有别处'] },
        { id: 'q2', text: '验证命令用什么？' },
      ],
    };
    expect(unansweredCount(asked, {})).toBe(2);
    expect(canApprovePlan('review', asked, {})).toBe(false);
    expect(canApprovePlan('review', asked, { q1: '是' })).toBe(false);
    expect(unansweredCount(asked, { q1: '是', q2: ' npm run verify ' })).toBe(0);
    expect(canApprovePlan('review', asked, { q1: '是', q2: 'npm run verify' })).toBe(true);
    // 空白字符串不算回答，避免"随便敲个空格就能执行"。
    expect(canApprovePlan('review', asked, { q1: '是', q2: '   ' })).toBe(false);
  });
});

describe('计划转任务文本', () => {
  it('目标、已确认前提与编号步骤都在，文件提示不丢', () => {
    const text = planToTaskText(
      { ...draft, questions: [{ id: 'q1', text: '验证命令用什么？' }] },
      { q1: 'npm run verify' },
    );
    expect(text.startsWith('把 hello 改成 hi 并运行验证')).toBe(true);
    expect(text).toContain('已确认的前提：');
    expect(text).toContain('验证命令用什么？ → npm run verify');
    expect(text).toContain('01. 列出工作区结构（src）');
    expect(text).toContain('02. 搜索 hello 的所有调用点（src/hello.js、src/app.js）');
    expect(text).toContain('03. 改写 hello 并执行验证');
  });

  it('没有澄清问题时不出现空的前提小节', () => {
    const text = planToTaskText(draft, {});
    expect(text).not.toContain('已确认的前提：');
    expect(text).toContain('按以下顺序执行');
  });
});

describe('F2 回归 · Ask/Plan/Craft 模式只有一份真源', () => {
  const FRONTEND_SRC = path.join(__dirname, '..', 'frontend', 'src');
  const readSrc = (rel: string): string => fs.readFileSync(path.join(FRONTEND_SRC, rel), 'utf8');

  it('ide/ 目录不再有第二份模式条：ModeSwitch 文件与导出都已移除', () => {
    // 曾经有两套模式条（components/mode/ModeBar 与 components/ide/ModeSwitch），
    // 状态分别存在 chatMode 与 ideMode，Alt+I 只改后者，界面上两处显示不一致。
    expect(fs.existsSync(path.join(FRONTEND_SRC, 'components', 'ide', 'ModeSwitch.tsx'))).toBe(false);
    const ideIndex = readSrc('components/ide/index.ts');
    expect(ideIndex).not.toContain('ModeSwitch');
    expect(ideIndex).not.toContain('CODEBUDDY_MODES');
    // 人审（StepApproval）仍在 ide/，合并只针对对话模式与工作模式开关。
    expect(ideIndex).toContain('ModeAndAgents');
    expect(ideIndex).toContain('StepApproval');
  });

  it('App 只有一个对话模式状态，模式条与快捷键共用它', () => {
    const app = readSrc('App.tsx');
    // 只有 chatMode 一个模式状态：ideMode / IdeChatMode 彻底消失。
    expect(app).not.toContain('ideMode');
    expect(app).not.toContain('IdeChatMode');
    expect(app).toMatch(/const \[chatMode, setChatMode\] = useState<ChatMode>/);
    // 快捷键走 nextChatMode（与模式条同一份顺序表），不再手写三元链。
    expect(app).toContain('setChatMode((prev) => nextChatMode(prev))');
    expect(app).not.toContain("prev === 'ask' ? 'plan'");
    // 模式条只有 components/mode 的 ModeBar，且都绑同一个 chatMode。
    const modeBarUses = app.match(/<ModeBar mode=\{chatMode\} onChange=\{\(next\) => changeChatMode\(next\)\} \/>/g) ?? [];
    expect(modeBarUses.length).toBe(1);
    expect(app).toContain("from './components/mode'");
    // 对话视图里不再额外渲染模式条：输入框下方那一处才是唯一入口。
    expect(app).not.toMatch(/<ModeBar[^/]*\/>\s*\}<\/div>\s*\);/);
  });

  it('切换模式的唯一入口会同时清掉计划相位，避免拿旧计划执行新任务', () => {
    const app = readSrc('App.tsx');
    expect(app).toContain('const changeChatMode = useCallback(');
    // 模式条两处接线都调 changeChatMode，不直接 setChatMode。
    const directSets = app.match(/onChange=\{\(next\) => setChatMode\(next\)\}/g) ?? [];
    expect(directSets).toHaveLength(0);
    expect(app).toContain('onChange={(next) => changeChatMode(next)}');
    const changeBlock = app.slice(app.indexOf('const changeChatMode = useCallback('));
    const body = changeBlock.slice(0, changeBlock.indexOf('[toast]'));
    expect(body).toContain('setChatMode(next)');
    expect(body).toContain("setPlanPhase('idle')");
    expect(body).toContain('setPlanDraft(null)');
  });
});

describe('F3 回归 · Plan 模式先出计划、确认后才执行', () => {
  const FRONTEND_SRC = path.join(__dirname, '..', 'frontend', 'src');
  const app = (): string => fs.readFileSync(path.join(FRONTEND_SRC, 'App.tsx'), 'utf8');

  it('planDraftFromSteps 把结构化计划折成可确认的草稿，步骤带阶段与工具', () => {
    const view = buildPlanView({ task: '把 backend/src/app.ts 里的 hello 改成 hi 并验证' });
    expect(view.empty).toBe(false);
    const draft = planDraftFromSteps(view.task, view.steps);
    expect(draft.goal).toBe(view.task);
    expect(draft.steps).toHaveLength(view.steps.length);
    expect(draft.steps[0].title).toContain('[浏览]');
    expect(draft.steps[0].title).toContain('list_dir');
    expect(draft.steps[0].why).toContain('预期：');
    // 计划本身就是确认对象：不额外编造澄清问题，确认按钮可直接点。
    expect(draft.questions).toEqual([]);
    expect(canApprovePlan('review', draft, {})).toBe(true);
    // 步骤 id 唯一，React 列表与测试都能稳定对照。
    const ids = draft.steps.map((step) => step.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('planDraftFromSteps 对空任务与可选步骤都有确定行为', () => {
    const draft = planDraftFromSteps('   ', [
      { stage: 'modify', tool: 'write', goal: '若不存在则新建', expect: 'WRITE_EXISTS 说明已存在', required: false, args: {} },
    ]);
    expect(draft.goal).toBe('未命名任务');
    expect(draft.steps[0].why).toContain('（可选步骤）');
    // 没有 path 参数时不硬塞 files 字段。
    expect(draft.steps[0].files).toBeUndefined();
  });

  it('plan 模式发送只生成确认卡，不调用 chatSend', () => {
    const source = app();
    expect(source).toContain('const chatSubmit = useCallback(');
    const block = source.slice(source.indexOf('const chatSubmit = useCallback('));
    // 依赖数组可能追加成员（如 workspace），所以只按前缀匹配，不要求精确等于。
    const body = block.slice(0, block.indexOf('[chatMode, chatSend, openPlanFor'));
    // 硬契约：plan 分支只 openPlanFor 后 return，绝不落到 chatSend。
    expect(body).toContain("if (chatMode === 'plan')");
    expect(body).toContain('openPlanFor(text);');
    expect(body).toContain('return;');
    const planBranch = body.slice(body.indexOf("if (chatMode === 'plan')"), body.indexOf('chatSend(text);'));
    expect(planBranch).not.toContain('chatSend(text)');
    // 其它模式仍直接发送：chatSend 只出现在 plan 分支之后，是函数的最后一句。
    expect(body).toMatch(/chatSend\(text\);\s*\},?\s*$/);
  });

  it('确认卡接线：approve 才转任务文本并执行，replan 重新生成，discard 只清状态', () => {
    const source = app();
    expect(source).toContain('const openPlanFor = useCallback(');
    // openPlanFor 生成草稿并进入 review 相位（不是 running）。
    const openBlock = source.slice(source.indexOf('const openPlanFor = useCallback('));
    const openBody = openBlock.slice(0, openBlock.indexOf('[toast]'));
    expect(openBody).toContain('buildPlanView({ task: text })');
    expect(openBody).toContain('planDraftFromSteps(text, view.steps)');
    expect(openBody).toContain("setPlanPhase('review')");
    // 确认后才 planToTaskText + chatSend。
    expect(source).toContain('const text = planToTaskText(planDraft, answers);');
    expect(source).toContain('chatSend(text);');
    // 重新拆解复用同一个任务原文，不把空任务丢给 buildPlanView。
    expect(source).toContain('planTaskRef.current');
    expect(source).toContain('openPlanFor(task)');
    // 放弃计划只清状态，不发请求。
    expect(source).toContain("onPlanDiscard={() => { setPlanPhase('idle'); setPlanDraft(null); }}");
  });

  it('ChatPanel 的发送按钮走 chatSubmit，且渲染确认卡需要 planDraft 非空', () => {
    const panel = fs.readFileSync(path.join(FRONTEND_SRC, 'components', 'ChatPanel.tsx'), 'utf8');
    expect(panel).toContain('planPhase && planDraft && onPlanApprove');
    const source = app();
    /*
     * 现在只有**一份** ChatPanel 实现（buildChatPanel），主区与右侧停靠栏都渲染它。
     *
     * 原来的断言要求源码里出现两份 onSend —— 那是旧设计的缺陷本身：停靠栏是主区的
     * 精简复制品，漏传了 sessions / onSelectSession 等回调，导致停靠栏里无法切换会话、
     * 删除/改名/导出/重试全部失效。两份 JSX 分开维护必然漂移，所以合成一份。
     *
     * 改为验证新契约：onSend 只出现在 buildChatPanel 里一次，且两处都在渲染它。
     */
    const submits = source.match(/onSend=\{\(text\) => chatSubmit\(text\)\}/g) ?? [];
    expect(submits.length, 'onSend 只该有一处实现').toBe(1);
    expect(source, '主区与停靠栏必须共用同一份实现').toContain('buildChatPanel()');
    const uses = source.match(/buildChatPanel\(\)/g) ?? [];
    expect(uses.length, '定义 1 次 + 使用 2 次').toBe(3);
    // 计划闸门不能被旁路：发送必须走 chatSubmit（它内部才走 chatSend + 计划判定）。
    expect(source).not.toContain('onSend={(text) => chatSend(text)}');
    // 停靠栏必须拿到会话切换能力 —— 这正是不再复制一份的原因。
    expect(source).toContain('onSelectSession={(id) => selectHost(id)}');
    expect(source).toContain('sessions={hostSessions.map');
  });
});

describe('启动偏好 · 默认干净启动，且不删缓存', () => {
  it('默认值就是关闭：不做任何设置时启动只显示空态', () => {
    expect(DEFAULT_STARTUP_PREFS.restoreSnapshot).toBe(false);
  });

  it('偏好键与快照键分开，清缓存不会连启动偏好一起清掉', () => {
    expect(STARTUP_PREF_KEY).not.toBe('coding-agent-ui-snapshot-v1');
    expect(STARTUP_PREF_KEY).toContain('startup-pref');
  });

  it('无 storage 环境下读偏好退回默认值，写入也不抛错', () => {
    // 单测运行在 Node，没有 window.localStorage：这条同时覆盖隐私模式降级。
    expect(readStartupPrefs()).toEqual({ restoreSnapshot: false });
    expect(() => writeStartupPrefs({ restoreSnapshot: true })).not.toThrow();
  });

  it('只有显式 true 才恢复，缺字段一律按干净启动处理', () => {
    expect(shouldRestoreOnStartup({ restoreSnapshot: true })).toBe(true);
    expect(shouldRestoreOnStartup({ restoreSnapshot: false })).toBe(false);
    expect(shouldRestoreOnStartup({} as StartupPrefs)).toBe(false);
  });

  it('文案明确承诺「关闭不删缓存」，避免用户以为数据丢了', () => {
    expect(STARTUP_PREF_COPY.keepNote).toContain('不会删除');
    expect(STARTUP_PREF_COPY.off).toContain('本地快照仍然保留');
  });
});

describe('活动栏 · 终端与侧栏的恢复入口常驻', () => {
  it('终端按钮在活动栏底部常驻，不随面板开关消失', () => {
    const src = activityBarSource();
    // 只有 onToggleTerminal 未传时才不渲染：其余状态都常驻。
    expect(src).toContain('props.onToggleTerminal ?');
    expect(src).toContain('<Icon name="terminal"');
    expect(src).toContain('data-terminal-toggle');
  });

  it('终端按钮状态语义清晰：开=隐藏，关=显示，且带 aria-pressed', () => {
    const src = activityBarSource();
    expect(src).toContain("props.terminalOpen ? '隐藏终端面板' : '显示终端面板'");
    expect(src).toContain('aria-pressed={props.terminalOpen ?? false}');
    // 打开态走 active，与活动栏其它开关同一套视觉语言。
    expect(src).toContain("props.terminalOpen ? ' active' : ''");
  });

  it('标签关闭是单一真源：只有关闭与显式打开能改 closed', async () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'components', 'shell', 'ViewTabs.tsx'),
      'utf8',
    );
    /*
     * 反复修不好的根因：用 active 变化做「标签复活」判断。
     * 关闭当前标签时 closeTab 会切换焦点，active 也跟着变，
     * 于是分不清「用户主动切视图」与「关闭的副作用」，只能靠 ref 打补丁；
     * ref 在批处理/StrictMode 下会错位，补丁本身成了新 bug。
     *
     * 现在：closed 只能被两处修改 —— 关闭按钮、openRequest effect。
     */
    /*
     * 恰好三处，各自职责互不重叠：
     *   ① closeTab         —— 关一个
     *   ② openRequest effect —— 开一个
     *   ③ restoreTabs      —— 全恢复（用户点「恢复全部标签」）
     * 任何一个变多，都意味着又出现了一条会偷偷修改标签集合的路径。
     */
    const writes = src.match(/setClosed\(\(?/g) ?? [];
    expect(writes.length, 'setClosed 应恰好 3 处：关闭 / 打开 / 全恢复').toBe(3);
    expect(src).toContain('function restoreTabs()');
    // 不再有 ref 打补丁式标记（先剥掉注释，历史说明里还提到这些名字）。
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly, '代码里不应再有 suppressRestore').not.toContain('suppressRestore');
    expect(codeOnly, '代码里不应再有 closedActive').not.toContain('closedActive');
    // 关闭后的焦点切换必须走纯切换通道，不能走会重挂标签的 onSelect。
    expect(src).toContain('(onFocus ?? onSelect)(remaining[0])');
  });

  it('App 给 ViewTabs 提供 onFocus 纯切换（不递增 openRequest）', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'App.tsx'),
      'utf8',
    );
    expect(src).toContain('onFocus={setView}');
    // onSelect 仍是 requestOpenView（打开语义），两者不能混。
    expect(src).toContain('onSelect={requestOpenView}');
  });

  it('aria-controls 指向真实存在的终端面板 id', () => {
    const src = activityBarSource();
    expect(src).toContain("aria-controls={props.terminalOpen ? 'section-terminal' : undefined}");
    // id 挂在面板容器上（两个标签共用一个锚点），不在 PtyTerminal 里。
    const dock = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'components', 'terminal', 'TerminalPanel.tsx'),
      'utf8',
    );
    // 面板根节点必须真的有这个 id，否则 aria-controls 是空指针。
    expect(dock).toContain('id="section-terminal"');
  });

  it('侧栏折叠开关仍是命中区足够的独立常驻格', () => {
    const src = activityBarSource();
    expect(src).toContain('wb-activity-collapse');
    expect(src).toContain('data-collapse-toggle');
  });
});
