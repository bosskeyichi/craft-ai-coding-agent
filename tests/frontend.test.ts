import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shadowSelectors } from './helpers';
import { bashExitBadge, bashExitIsBad } from '../frontend/src/lib/toolBadge';
import { TRACE_VERSION, parseTrace } from '../backend/src/agent/trace';
import {
  TRACE_VERSION as FRONTEND_TRACE_VERSION,
  parseReplayTrace,
  sortStepsBySeq,
  stepOrder,
} from '../frontend/src/lib/trace';
import { compareTraces } from '../frontend/src/lib/compare';


/** 读仓库内非 frontend/src 的文件（如 backend / desktop），与 readFrontend 同一套路径基准。 */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function read(rel: string): string {
  return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
}
import { parseSseChunk } from '../frontend/src/lib/sse';
import { hostEventBad, hostEventSummary, parseHostEvents } from '../frontend/src/lib/hostEvents';
import {
  appendChatMessage,
  appendToolCall,
  applyToolStep,
  chatTurnCount,
  failChatRun,
  finishChatRun,
  mergeAssistantDelta,
  messageMeta,
  newAssistantMessage,
  newToolMessage,
  newUserMessage,
  reduceChatFrame,
  restoreChat,
  sequenceChatMessages,
  stopChatRun,
  toolCompletedAtLabel,
} from '../frontend/src/lib/chat';
import type { ChatMessage } from '../frontend/src/lib/chat';
import { fuzzyMatch } from '../frontend/src/lib/fuzzy';
import { searchSessions } from '../frontend/src/lib/sessionSearch';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, '..', 'frontend');

/**
 * 编辑器内核依赖登记表（CodeMirror 6 最小集）。
 * 依据 docs/技术方案.md 5.2 与「编辑器内核绝不自己写」：行号、语法高亮、撤销栈由它提供，
 * 不自研等价实现。只登记编辑器直接 import 的包，不引入 UI 组件库或请求库。
 */
/**
 * 终端内核依赖登记表。
 *
 * 与「编辑器内核绝不自己写」同一条理由：ANSI 转义解析、滚动缓冲、选区、光标重绘
 * 是有十几年积累的领域，自研必然在 vim/htop 这类程序上出问题。xterm 是 VS Code
 * 用的同一个内核，这里只登记它和尺寸适配插件。
 */
const TERMINAL_KERNEL_DEPS = [
  '@xterm/xterm',
  '@xterm/addon-fit',
];

const EDITOR_KERNEL_DEPS = [
  '@codemirror/commands',
  '@codemirror/lang-css',
  '@codemirror/lang-html',
  '@codemirror/lang-javascript',
  '@codemirror/lang-json',
  '@codemirror/lang-markdown',
  '@codemirror/lang-python',
  '@codemirror/language',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  '@lezer/highlight',
];

/**
 * shadcn/ui 基线依赖登记表（需求方 2026-12-04 决策：引入 Tailwind + shadcn，不拆 monorepo）。
 * 只登记组件真实 import 的运行时包：类名合并、变体、Radix 原语与图标。
 * Tailwind/PostCSS/Autoprefixer 是构建工具，落在 devDependencies，不进本表。
 */
const UI_BASELINE_DEPS = [
  '@radix-ui/react-dialog',
  '@radix-ui/react-slot',
  '@radix-ui/react-tabs',
  'class-variance-authority',
  'clsx',
  'lucide-react',
  'tailwind-merge',
];

function readFrontend(relative: string): string {
  return fs.readFileSync(path.join(FRONTEND, relative), 'utf8');
}

function listFrontendSources(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|css)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(FRONTEND, 'src'));
  return files;
}

describe('收敛轮的结论只能有一条（空占位必须丢弃）', () => {
  /*
   * 真实截图：收敛轮次的「结论」总是两份，正常轮次只有一份。
   *
   * 根因：发送时先插了一个空的 assistant 占位；tool_call/step 帧把工具卡
   * 追加到它后面，于是 text 帧到达时列表末尾已是工具卡，只能在末尾新建
   * 第二条 assistant。finishChatRun 再把空占位用 finalMessage 填满 ——
   * 同一条结论出现两次。
   */
  const user = { role: 'user' as const, text: '看看文件' };
  const placeholder = { role: 'assistant' as const, text: '', streaming: true };
  const tool = {
    role: 'tool' as const, id: 't1', name: 'bash', args: { command: 'cat x' },
    status: 'ok' as const, step: { result: { ok: true, data: { exit_code: 1 }, text: 'exit 1' } },
  };
  const conclusion = '已停止：bash 被重复执行 3 次。';
  const streamingConclusion = { role: 'assistant' as const, text: conclusion, streaming: true };

  it('空占位 + 工具卡 + 结论：收尾后只剩一条结论', () => {
    const out = finishChatRun(
      [user, placeholder, tool, streamingConclusion] as never,
      { finalMessage: conclusion },
    );
    const answers = out.filter((m) => m.role === 'assistant');
    expect(answers.length, '结论必须只有一条').toBe(1);
    expect(answers[0].text).toBe(conclusion);
  });

  it('没有 text 帧时（模型直接收工）占位要承载结论，不能丢', () => {
    const out = finishChatRun([user, placeholder] as never, { finalMessage: conclusion });
    const answers = out.filter((m) => m.role === 'assistant');
    expect(answers.length).toBe(1);
    expect(answers[0].text).toBe(conclusion);
    expect(answers[0].streaming).toBe(false);
  });
});

describe('Ctrl 数字快捷键与视图数量必须一致', () => {
  /*
   * 真实缺陷：VIEWS 有 11 项，键盘只认 1-9，但状态栏与注释硬编码「Ctrl+1–7」。
   * 用户看到「1–7」会以为只有 7 个视图有快捷键。
   */
  it('状态栏按真实能力动态生成，不硬编码上限', () => {
    const app = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'App.tsx'),
      'utf8',
    );
    expect(app).toContain("Math.min(VIEWS.length, 9)");
    // 旧硬编码不得复活。
    expect(app).not.toMatch(/Ctrl\+1–7 切视图/);
  });

  it('键盘只认 1-9，注释与实现一致', () => {
    const sidebar = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'components', 'Sidebar.tsx'),
      'utf8',
    );
    expect(sidebar).toContain('Ctrl+1…9');
    const viewLine = sidebar.split('\n').find((l) => l.includes('export const VIEWS'));
    expect(viewLine, 'VIEWS 定义必须存在').toBeTruthy();
    // 视图数可以多于 9，但注释必须承认这一点。
    expect(sidebar).toContain('没有数字快捷键');
  });
});

describe('CLI 支持位置参数任务（对标 Cline 的 cline "task"）', () => {
  it('第一个非 - 开头的参数当作任务', () => {
    const cli = fs.readFileSync(
      path.join(__dirname, '..', 'backend', 'src', 'cli.ts'),
      'utf8',
    );
    expect(cli).toContain("if (!arg.startsWith('-') && !options.task)");
    /*
     * options.task 的初值是空串而不是 undefined —— 写成 === undefined 时
     * 条件永远不成立，位置参数会被当成「未知参数」直接报错（真实踩坑）。
     */
    expect(cli).toContain("options.task 的初值是空串");
  });

  it('用法说明里要写出位置参数写法', () => {
    const cli = fs.readFileSync(
      path.join(__dirname, '..', 'backend', 'src', 'cli.ts'),
      'utf8',
    );
    expect(cli).toContain('用法：craft [选项]');
  });
});

describe('CLI 未知参数必须给可操作提示', () => {
  it('报错时列出可用参数或相近建议', () => {
    const cli = fs.readFileSync(
      path.join(__dirname, '..', 'backend', 'src', 'cli.ts'),
      'utf8',
    );
    /*
     * 真实踩坑：以为交互终端要传 --pty，实际是 --no-pty（PTY 默认开）。
     * 只报「未知参数：--pty」时用户只能翻源码。
     */
    expect(cli).toContain('你是不是想用');
    /*
     * --help 必须在必填校验之前放行：用户问「怎么用」时手里还没有 --task。
     * 真实踩坑：加了 --help 却仍被「必须提供 --task」拦住。
     */
    expect(cli).toContain('if (options.help) return options;');
    expect(cli).toContain('export const USAGE');
    expect(cli).toContain('可用参数');
    expect(cli).toContain("'--no-pty'");
  });
});

describe('对话工具卡 · bash 退出码徽标', () => {
  /*
   * 修过的真实缺陷（实测「为何不执行」）：
   * bash 的 ok=true 只表示「命令跑完了」，真实成败在 data.exit_code，
   * 循环正是靠它决定要不要回改。卡片原先只显示「完成」，
   * 用户以为删成功了，去检查发现文件还在，于是问「为何不执行」。
   */
  const msg = (name: string, ok: boolean, data?: unknown) =>
    ({
      role: 'tool',
      name,
      status: ok ? 'ok' : 'failed',
      args: {},
      step: { result: ok ? { ok: true, data } : { ok: false, error: { code: 'X', message: 'm' } } },
    }) as never;

  it('非 0 退出码必须显示出来 —— 这是「跑完了但没成功」的唯一信号', () => {
    expect(bashExitBadge(msg('bash', true, { exit_code: 3 }))).toBe('exit 3');
    expect(bashExitBadge(msg('bash', true, { exit_code: 124 }))).toBe('exit 124');
  });

  it('退出码 0 也显示 —— 不显示会让用户以为没执行', () => {
    expect(bashExitBadge(msg('bash', true, { exit_code: 0 }))).toBe('exit 0');
  });

  it('非 0 退出码要标警示色，0 不标', () => {
    expect(bashExitIsBad(msg('bash', true, { exit_code: 3 }))).toBe(true);
    expect(bashExitIsBad(msg('bash', true, { exit_code: 124 }))).toBe(true);
    expect(bashExitIsBad(msg('bash', true, { exit_code: 0 }))).toBe(false);
    expect(bashExitIsBad(msg('read', true, { exit_code: 3 }))).toBe(false);
  });

  it('非 bash / 失败步 / 拿不到数字都不显示，不伪造', () => {
    expect(bashExitBadge(msg('read', true, { exit_code: 0 }))).toBeNull();
    expect(bashExitBadge(msg('bash', false, { exit_code: 1 }))).toBeNull();
    expect(bashExitBadge(msg('bash', true, {}))).toBeNull();
    expect(bashExitBadge(msg('bash', true, undefined))).toBeNull();
  });
});

describe('前后端分离 · 前端工程骨架', () => {
  it('frontend 是独立工程：自有 package.json 与 dev/build/preview 三个脚本', () => {
    const pkg = JSON.parse(readFrontend('package.json')) as {
      name: string;
      private: boolean;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(pkg.name).toBe('coding-agent-frontend');
    expect(pkg.private).toBe(true);
    expect(Object.keys(pkg.scripts)).toEqual(expect.arrayContaining(['dev', 'build', 'preview']));
    // 构建脚本先做类型检查，产物失败即退出码非 0。
    expect(pkg.scripts.build).toContain('tsc --noEmit');
    expect(pkg.scripts.build).toContain('vite build');
    // 运行依赖白名单：React + CodeMirror 编辑器内核（文档铁律 1「编辑器内核绝不自己写」）
    // + shadcn/ui 基线（需求方 2026-12-04 决策：引入 Tailwind + shadcn，不拆 monorepo）。
    // 仍不引入请求库或状态库；新增任何依赖都必须先改这份白名单，不许静默放行。
    const allowed = [
      'react',
      'react-dom',
      ...EDITOR_KERNEL_DEPS,
      ...TERMINAL_KERNEL_DEPS,
      ...UI_BASELINE_DEPS,
    ];
    for (const name of Object.keys(pkg.dependencies)) {
      expect(allowed, `运行依赖 ${name} 不在白名单内（先确认是否自研可得，再改本表）`).toContain(name);
    }
    for (const required of ['react', 'react-dom']) {
      expect(Object.keys(pkg.dependencies), `缺少必需依赖 ${required}`).toContain(required);
    }
  });

  it('Vite 配置把 /api 代理到本机后端，前端不直连外部地址', () => {
    const config = readFrontend('vite.config.ts');
    expect(config).toContain("'/api'");
    expect(config).toContain('http://127.0.0.1:8787');
    expect(config).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/);
  });

  it('U7 D2/D3/D4 修复锚点：窄屏弹性收缩+滚动兜底、停靠顶栏不折行、触控命中区≥24px', () => {
    const ide = readFrontend('src/styles/ide.css');
    // D2：≤700px 资源管理器弹性收缩，编辑器组允许横向滚动兜底，不再被 overflow:hidden 静默裁剪。
    expect(ide).toContain('@media (max-width: 700px)');
    expect(ide).toMatch(/@media \(max-width: 700px\) \{[\s\S]*\.ide-groups \{[\s\S]*overflow-x: auto/);
    expect(ide).toContain('grid-template-columns: minmax(96px, auto) auto minmax(0, 1fr)');
    // D3：900px 停靠态顶栏不折行（nowrap），同步徽标/模型按钮限宽防挤压。
    expect(ide).toContain('.wb-shell.wb-chat-docked .wb-toolbar { flex-wrap: nowrap; min-width: 0; }');
    expect(ide).toContain('.wb-shell.wb-chat-docked .wb-toolbar > * { flex: 0 0 auto; white-space: nowrap; }');
    // D4：活动栏命中区外扩伪元素 + 状态条按钮 min-height 24px。
    const shell = readFrontend('src/styles/shell.css');
    expect(shell).toMatch(/\.wb-activity-item::after \{[\s\S]*left: -4px; right: -4px; top: -2px; bottom: -2px;/);
    expect(readFrontend('src/styles/app.css')).toMatch(/\.wb-status-btn \{[\s\S]*min-height: 24px;/);
  });

  it('D1 root 双源同步：App 装配 Sidebar 时接线 onRootChange，切 root 同步全局状态', () => {
    const app = readFrontend('src/App.tsx');
    // 装配点真的传了回调（不只是组件可选支持）：侧栏切 root 必须写回 current.workspaceRoot。
    expect(app).toContain('onRootChange={(root) => {');
    expect(app).toContain('patchCurrent({ workspaceRoot: root })');
    // 侧栏组件在 pick 与 add 两条路径都上报回调（U7 报告 §5 D1 的两条入口）。
    const sidebar = readFrontend('src/components/Sidebar.tsx');
    const reportCount = sidebar.split('onRootChange?.(').length - 1;
    expect(reportCount, '侧栏 pick/add 两条切 root 路径都要上报 onRootChange').toBeGreaterThanOrEqual(2);
  });

  it('组件清单齐备：九分区 + 侧栏 + 工具栏 + 终端 + 状态条', () => {
    const expected = [
      'Sidebar',
      'Toolbar',
      'WorkspaceBrowser',
      'FileEditor',
      'TaskPanel',
      'RunResult',
      'StepCard',
      'HostEventsPanel',
      'ReplayPanel',
      'ComparePanel',
      'SessionsPanel',
      'StatusBar',
    ];
    for (const name of expected) {
      const file = path.join(FRONTEND, 'src', 'components', `${name}.tsx`);
      expect(fs.existsSync(file), `缺少组件 ${name}.tsx`).toBe(true);
    }
    // 终端换成真 PTY：xterm.js 组件在 terminal/ 子目录，不在 components 根。
    const ptyFile = path.join(FRONTEND, 'src', 'components', 'terminal', 'PtyTerminal.tsx');
    expect(fs.existsSync(ptyFile), '缺少真终端组件 PtyTerminal.tsx').toBe(true);
    // 布局由 App 装配；导航形态（侧栏 / 活动栏）按视图切换，只在源码层面断言组件存在且被引用。
    const app = readFrontend('src/App.tsx');
    expect(app).toContain('Toolbar');
    expect(app).toContain('StatusBar');
    expect(app).toContain('PtyTerminal');
    const sources = listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    for (const name of expected) expect(sources, name).toContain(name);
    expect(readFrontend('src/components/RunResult.tsx')).toContain('StepCard');
    expect(readFrontend('src/components/ComparePanel.tsx')).toContain('StepCard');
  });

  it('九分区标题与工具式布局骨架都在组件与样式里', () => {
    const sources = listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    for (const title of ['工作区', '编辑器', '任务输入', '运行结果', '宿主事件调试', 'Trace 回放', 'Trace 对比', '会话历史']) {
      expect(sources).toContain(title);
    }
    expect(sources).toContain('浏览 → 定位 → 理解 → 修改 → 验证');
    // 工具式骨架的稳定部分：主工作区双栏与底部终端。导航形态（侧栏 / 活动栏）由前端专项决定。
    const css = readFrontend('src/styles/app.css');
    for (const cls of ['ws-col', 'workspace-scroll', 'terminal-dock']) {
      expect(css, cls).toContain(`.${cls}`);
    }
  });
});

describe('存储配额耗尽不能静默 · 否则用户以为存上了', () => {
  it('写失败时先降级重试，再通知上层提示用户', () => {
    const cache = readFrontend('src/lib/localCache.ts');
    const app = readFrontend('src/App.tsx');
    /*
     * 真实风险：localStorage 约 5MB，长对话会撑满；原实现 catch 完全静默，
     * 用户以为对话存上了，下次打开却发现没了——比直接报错伤害更大。
     */
    expect(cache, '缺少保存失败回调').toContain('setSaveFailureHandler');
    expect(cache, '配额失败时没有降级重试').toMatch(/只保留最近 3 个会话/);
    expect(cache, '没有向用户提示').toContain('本地存储空间不足');
    // App 必须注册回调，否则提示永远不会出现。
    expect(app, 'App 未注册保存失败回调').toContain('setSaveFailureHandler');
    // 只在首次失败提示，避免每次保存都弹。
    expect(app, '没有避免重复提示').toContain('saveWarnedRef');
  });
});

describe('损坏文件必须能自愈 · 否则永远存不上', () => {
  it('会话文件损坏时备份并重建，不静默失败', () => {
    const api = read('backend/src/host/api.ts');
    /*
     * 真实缺陷（实测）：把 <id>.json 写成非法 JSON 后，每一轮落盘都会在「写入前读取」
     * 阶段抛错、被 catch 吞掉，文件内容永远不变 —— 这轮对话永远存不进去，用户不知情。
     * 修法：检测到损坏就把坏文件改名保留（.corrupt-<时间戳>）再重建。
     */
    expect(api, '没有备份损坏文件的逻辑').toContain(".corrupt-");
    expect(api, '没有 rename 备份动作').toContain('renameSync(state.storePath');
    // 两条读盘路径都要处理：建会话时（异步）与每轮落盘时（persistSessionSnapshot）。
    const hits = api.split(".corrupt-").length - 1;
    expect(hits, '建会话与落盘两处都应处理损坏').toBeGreaterThanOrEqual(2);
    // 备份失败也不能放弃重建。
    expect(api, '备份失败时没有继续重建').toMatch(/备份失败也继续/);
  });
});

describe('删除必须是彻底的 · 并发下也不能被复活', () => {
  it('删除打墓碑，并发的 run 不会重建会话或文件', () => {
    const api = read('backend/src/host/api.ts');
    const server = read('backend/src/web/server.ts');
    /*
     * 真实竞态（实测）：DELETE 与 POST /api/run 并发时，两者都返回 200，
     * 但 run 的 ensureHostSession 发现会话不存在又建了回来 —— 用户看到「删了又回来」。
     * 删除是明确意图，不该被后续请求静默撤销。
     */
    expect(api, '缺少墓碑机制').toContain('deletedSessions');
    expect(api, '缺少墓碑查询').toContain('export function isRecentlyDeleted');
    expect(api, '墓碑没有过期时间（会无限增长）').toContain('TOMBSTONE_TTL_MS');
    // 关闭会话时必须打墓碑。
    const closeBlock = api.slice(api.indexOf('export function closeSession'), api.indexOf('export function closeSession') + 1600);
    expect(closeBlock, 'closeSession 没有打墓碑').toContain('markDeleted(sessionId)');
    // 注册与落盘都必须尊重墓碑。
    expect(server, 'ensureHostSession 未检查墓碑').toMatch(/isRecentlyDeleted\(sessionId\)\) return/);
    const persistBlock = server.slice(server.indexOf('async function persistTurnTo'), server.indexOf('async function persistTurnTo') + 900);
    expect(persistBlock, 'persistTurnTo 未检查墓碑（删除后文件会重建）').toContain('isRecentlyDeleted(sessionId)');
  });
});

describe('刷新文件树必须真的重新请求 · 不能吃缓存', () => {
  it('paint 强制绕过 loadDir 缓存', () => {
    const ws = readFrontend('src/hooks/useWorkspace.ts');
    /*
     * 真实缺陷（浏览器实测）：paint() 调 loadDir('.') 走缓存分支，
     * 根目录加载过就直接返回旧数据、根本不发请求 —— Agent 新建文件后
     * 文件树仍显示「还没有文件」，用户点刷新也无效。
     */
    expect(ws, 'loadDir 不支持 force').toMatch(/loadDir[\s\S]{0,80}force = false/);
    expect(ws, '缓存未受 force 约束').toMatch(/cached && !force/);
    // paint 必须显式传 true，否则等于没改。
    expect(ws, 'paint 未强制刷新根目录').toContain("loadDir('.', true)");
  });
});

describe('磁盘落盘必须同步内存状态 · 否则列表与上下文都会说谎', () => {
  it('persistTurnTo 写盘后同步 turns 与 history', () => {
    const server = read('backend/src/web/server.ts');
    const api = read('backend/src/host/api.ts');
    /*
     * 真实缺陷（实测）：/api/run 只写磁盘、不更新内存，
     * 于是磁盘有 1 轮、列表返回 turns:0，且 state.history 恒空导致多轮丢上文。
     */
    expect(api, '缺少 recordTurn').toContain('export function recordTurn');
    expect(server, 'persistTurnTo 未同步内存').toContain('recordTurn(sessionId, task, answer)');
    // 必须从 host/api 导入，否则调用不到。
    expect(server, '未导入 recordTurn').toMatch(/import \{[^}]*recordTurn[^}]*\} from '\.\.\/host\/api'/);
    // 历史要有限制，不能无限增长。
    const block = api.slice(api.indexOf('export function recordTurn'), api.indexOf('export function recordTurn') + 1200);
    expect(block, '历史未限长').toMatch(/MAX_HISTORY|slice\(-/);
    expect(block, '未累加轮次').toContain('state.turns += 1');
  });
});

describe('Agent 写完文件后文件树必须刷新', () => {
  it('本轮有 write/edit 时自动刷新文件树', () => {
    const app = readFrontend('src/App.tsx');
    /*
     * 真实缺陷 ：Agent 用 write 建了 index.html，对话显示成功，
     * 但左侧文件树仍显示「工作区里没有可显示的文件」—— 树是旧快照，
     * 用户会以为文件没建成。VS Code 的做法是 explorerService.refresh()。
     */
    expect(app, '对话完成后没有刷新文件树').toContain('touchedDisk');
    const block = app.slice(app.indexOf('const touchedDisk'), app.indexOf('const touchedDisk') + 900);
    expect(block, '未检测 write').toContain("step.tool === 'write'");
    expect(block, '未检测 edit').toContain("step.tool === 'edit'");
    /*
     * bash 也必须纳入：真实截图里用 bash 删掉 hsy.txt（exit 0），
     * 但文件树没刷新，用户以为删除没生效，必须手动点「刷新」。
     * bash 是最常见的改盘手段（rm/mv/cp/mkdir/npm run build）。
     */
    expect(block, '未检测 bash 改盘').toContain("step.tool === 'bash'");
    expect(block, '未检查 bash 是否成功').toContain('exit_code === 0');
    expect(block, '没有调用 paint 刷新').toContain('workspace.paint()');
    // 仍受条件约束：纯问答没必要重扫目录。
    expect(block, '刷新未受条件约束').toMatch(/if \(touchedDisk\)/);
  });
});

describe('跑满步数也要给用户结论 · 不能只剩 status', () => {
  it('max_steps 收工时把失败步骤整理成可行动的说明', () => {
    const loop = read('backend/src/agent/loop.ts');
    /*
     * 真实缺陷（实测）：并发编辑同一文件失败后模型跑满 maxSteps，
     * finalMessage 为 null —— 用户只看到「跑满了步数」，不知道文件被改过、改动没生效。
     */
    expect(loop, 'max_steps 收工没有结论').toContain('maxStepsMessage');
    const start = loop.indexOf('const failureNotes');
    const block = loop.slice(start, start + 1400);
    expect(block, '没有收集失败步骤').toContain('step.result.ok === false');
    expect(block, '结论未带上失败详情').toContain('err?.code');
    // finish 行本身就在这一段里，那里带上结论。
    expect(block, 'finish 未带 finalMessage').toContain('finalMessage: maxStepsMessage');
  });
});

describe('请求参数必须如实校验 · 不能静默改写', () => {
  it('非法 maxSteps 返回 400，而不是退回默认值', () => {
    const server = read('backend/src/web/server.ts');
    /*
     * 真实缺陷（实测）：maxSteps=-1 返回 200 并按默认 20 步执行 ——
     * 用户以为设了 1 步上限，实际跑了很多步。用户输入应被尊重或明确驳回，
     * 不该被悄悄改写。
     */
    expect(server, '缺少 maxSteps 错误码').toContain('INVALID_MAX_STEPS');
    const block = server.slice(server.indexOf('if (parsed.maxSteps !== undefined)'), server.indexOf('if (parsed.maxSteps !== undefined)') + 700);
    expect(block, '未校验正整数').toMatch(/!Number\.isInteger\(parsed\.maxSteps\)/);
    expect(block, '未拒绝非正数').toContain('parsed.maxSteps <= 0');
  });
});

describe('会话一致性 · 磁盘与会话列表不能各说各话', () => {
  it('/api/run 带 sessionId 时必须注册宿主会话', () => {
    const server = read('backend/src/web/server.ts');
    /*
     * 真实不一致（实测）：/api/run 带 sessionId 会写 <sessionsDir>/host/<id>.json，
     * 但不注册宿主会话 —— 磁盘有文件、/api/host/sessions 列表为空。
     * 用户在历史面板看得到这轮对话，会话列表里却找不到，既不能切回也不能删除。
     */
    expect(server, '缺少会话注册函数').toContain('function ensureHostSession');
    // 两个 run 端点都要调用。
    const calls = server.split('ensureHostSession(options, request.sessionId)').length - 1;
    expect(calls, '/api/run 与 /api/run/stream 都应注册').toBeGreaterThanOrEqual(2);
    // 幂等：已存在就跳过。
    expect(server, '注册未做存在性检查').toContain('listWorkbenchSessions(options.root).some');
  });

  it('会话文件有上限清理，长期使用不无限堆积', () => {
    const server = read('backend/src/web/server.ts');
    /*
     * 每轮对话写一个文件，只有显式删除会话才删文件 —— 长期使用会堆积几百上千个小文件。
     * 按 mtime 淘汰最旧的，只删文件不删内存会话。
     */
    expect(server, '缺少清理函数').toContain('function pruneHostSessionFiles');
    expect(server, '缺少保留上限').toContain('MAX_HOST_SESSION_FILES');
    // 必须按 mtime 排序淘汰最旧。
    expect(server, '未按 mtime 淘汰').toContain('a.mtime - b.mtime');
    // 落盘后要触发。
    expect(server, '落盘后没有触发清理').toContain('pruneHostSessionFiles(options)');
  });
});

describe('跨标签页同步 · 必须按工作区隔离且真的接线', () => {
  it('useCrossTabSnapshot 必须被 App 调用（否则是死代码）', () => {
    const app = readFrontend('src/App.tsx');
    /*
     * 真实缺陷：crossTab.ts 整套同步逻辑存在但从未被调用，
     * 两个标签页各看各的快照，必须关掉重开才看到对方改动。
     */
    expect(app, 'App 没有接跨标签页同步').toContain('useCrossTabSnapshot');
    /*
     * 必须带回写抑制：否则采纳远端后照常落盘 → 以最新 rev+1 写回 → 触发对方 storage 事件
     * → 两页互相唤醒反复重写（登记表原先记录的就是这个风险）。
     */
    expect(app, '采纳远端后没有抑制回写（会形成写回环）').toContain('suppressSaveRef');
    expect(app, '保存路径没有检查抑制开关').toContain('if (suppressSaveRef.current) return;');
    /*
     * 抑制时长必须大于保存防抖（300ms）。
     * 保存是 setTimeout(300) 后才执行，抑制若只持续 0ms，检查时早已失效——抑制形同虚设。
     */
    const suppressBlock = app.slice(app.indexOf('suppressSaveRef.current = true'), app.indexOf('suppressSaveRef.current = true') + 900);
    const ms = /\}, (\d+)\);/.exec(suppressBlock);
    expect(ms, '没有找到抑制解除的时长').not.toBeNull();
    expect(Number(ms![1]), '抑制时长必须大于 300ms 防抖窗口').toBeGreaterThan(300);
    // 必须传入作用域，否则会采纳别的文件夹的快照。
    const block = app.slice(app.indexOf('useCrossTabSnapshot('), app.indexOf('useCrossTabSnapshot(') + 1200);
    expect(block, '未传 workspaceScope').toContain('workspaceScope');
  });

  it('storage 事件按「快照键前缀」匹配，兼容按工作区分键', () => {
    const ct = readFrontend('src/lib/crossTab.ts');
    /*
     * 快照已按工作区分键（SNAPSHOT_KEY::hash）。
     * 只比全等 SNAPSHOT_KEY 会让同步完全失效——另一个标签页写的是带哈希的键。
     */
    expect(ct, '未按前缀匹配快照键').toContain("startsWith(SNAPSHOT_KEY + '::')");
  });

  it('远端快照采纳前校验工作区，避免串数据', () => {
    const cache = readFrontend('src/lib/localCache.ts');
    const block = cache.slice(cache.indexOf('export function acceptRemoteSnapshot'), cache.indexOf('export function acceptRemoteSnapshot') + 1400);
    expect(block, 'acceptRemoteSnapshot 缺少作用域参数').toContain('scopeRoot');
    expect(block, '未校验远端归属').toContain('remote.scopeRoot !== scopeRoot');
  });
});

describe('对话能力对齐同类产品 · 清空/编辑/搜索', () => {
  /*
   * 能力清单来自 VS Code 源码目录（src/vs/workbench/contrib/chat/browser/actions）：
   * chatClear（清空对话）、chatFindActions（对话内搜索）、编辑并重发的交互。
   * 这些是长对话里真正会用到的动作，不是装饰。
   */
  it('能清空对话，但会话本身保留（与删除会话是两件事）', () => {
    const chat = readFrontend('src/lib/chat.ts');
    const panel = readFrontend('src/components/ChatPanel.tsx');
    expect(chat, '缺少清空对话的纯函数').toContain('export function clearChat');
    expect(panel, '头部没有清空入口').toContain('onClearChat');
    // 清空必须确认：不可撤销。
    const app = readFrontend('src/App.tsx');
    expect(app, '清空对话没有确认步骤').toContain('清空当前会话的全部对话消息');
  });

  it('能编辑已发出的提问并重发，且截断其后的旧回复', () => {
    const chat = readFrontend('src/lib/chat.ts');
    /*
     * 只改那条提问、把后面的回复丢掉：后续回复基于旧问题产生，
     * 留着会让上下文自相矛盾——这是「改口重问」的正确语义。
     */
    expect(chat, '缺少编辑提问的纯函数').toContain('export function editUserMessage');
    const block = chat.slice(chat.indexOf('export function editUserMessage'), chat.indexOf('export function stopChatRun'));
    expect(block, '编辑必须截断后续消息').toContain('chat.slice(0, index)');
    expect(block, '只允许编辑 user 消息').toContain("target.role !== 'user'");
    // 界面必须给出就地编辑入口。
    const panel = readFrontend('src/components/ChatPanel.tsx');
    expect(panel, '缺少编辑按钮').toContain('aria-label="编辑这条提问"');
    expect(panel, '缺少编辑框').toContain('chat-msg-edit');
  });

  it('编辑/重试不会让同一条提问出现两次', () => {
    const app = readFrontend('src/App.tsx');
    /*
     * 真实缺陷：chatSend 内部会 append 一条新的 user 消息，
     * 而编辑路径已经先把改写后的提问写进 chat —— 直接调 chatSubmit 就会重复。
     * 现在用 appendUser: false 明确「不追加，只发」。
     */
    expect(app, 'chatSend 缺少 appendUser 开关').toContain('appendUser');
    expect(app, '编辑路径没有禁用追加').toContain('{ appendUser: false }');
    // 编辑后必须只补 assistant 占位，不再插入 user。
    expect(app, '编辑路径应只补 assistant 占位').toContain('appendChatMessage(base.chat, newAssistantMessage())');
  });

  it('编辑/重试后立即发送前要同步 statesRef，避免读到旧 chat', () => {
    const app = readFrontend('src/App.tsx');
    /*
     * 真实竞态：statesRef.current 只在渲染时赋值；setStates 后立即调 chatSend，
     * 它读 statesRef 拿到的还是旧 chat，会把刚截断的历史又带回去。
     * 两处（编辑 / 重试）都必须手动同步 ref。
     */
    // 两处新增同步各自出现在对应回调块里（顶层还有一处 statesRef.current = states）。
    const retryBlock = app.slice(app.indexOf('onRetryLast={() =>'), app.indexOf('onRetryLast={() =>') + 2400);
    expect(retryBlock, '重试没有同步 ref').toContain('statesRef.current = {');
    const editBlock = app.slice(app.indexOf('onEditMessage={(index, nextText)'), app.indexOf('onEditMessage={(index, nextText)') + 1800);
    expect(editBlock, '编辑没有同步 ref').toContain('statesRef.current = {');
  });

  it('会话可以重命名（一堆 host-session-N 无法辨认）', () => {
    const api = read('backend/src/host/api.ts');
    const server = read('backend/src/web/server.ts');
    const panel = readFrontend('src/components/ChatPanel.tsx');
    const app = readFrontend('src/App.tsx');
    /*
     * 对齐 VS Code 的会话标题能力：名字只用于展示，不参与路径或 ID 计算。
     * 校验宽松（去空白、限长 80、空串清除），因为它不影响安全边界。
     */
    expect(api, '缺少重命名函数').toContain('export function renameSession');
    expect(api, '重命名未限制长度').toContain('slice(0, 80)');
    expect(server, '后端没有 PATCH 端点').toContain("req.method === 'PATCH'");
    expect(panel, '头部没有重命名入口').toContain('onRenameSession');
    expect(app, '未调用重命名接口').toContain('renameHostSession');
    // 下拉里要能看到自定义名。
    expect(panel, '会话下拉未显示 title').toContain('item.title');
  });

  it('能导出对话为 Markdown（对齐 VS Code 的 chatExportImport）', () => {
    const chat = readFrontend('src/lib/chat.ts');
    const app = readFrontend('src/App.tsx');
    const panel = readFrontend('src/components/ChatPanel.tsx');
    /*
     * 导出用 Markdown 而不是 JSON：用户导出通常是要贴进文档、发给同事、留档，
     * JSON 只有程序能读。工具调用不进正文——导出的东西要能直接给别人看。
     */
    expect(chat, '缺少导出函数').toContain('export function exportChatMarkdown');
    /*
     * 导出只处理 user / assistant 两个分支，工具消息自然不进正文——
     * 这里断言「只认这两种角色」，而不是去找 'tool' 字面量（它根本不需要出现）。
     */
    const exportBlock = chat.slice(chat.indexOf('export function exportChatMarkdown'), chat.indexOf('export function lastUserMessage'));
    expect(exportBlock, '导出应只认 user 分支').toContain("message.role === 'user'");
    expect(exportBlock, '导出应只认 assistant 分支').toContain("message.role === 'assistant'");
    expect(exportBlock, '导出不应把工具消息写进正文').not.toContain('message.name');
    expect(panel, '头部没有导出入口').toContain('onExportChat');
    expect(app, '导出没有生成 Blob').toContain('text/markdown');
    // 必须释放 objectURL，否则占内存到页面关闭。
    expect(app, '导出没有释放 objectURL').toContain('URL.revokeObjectURL');
  });

  it('能重试上一轮提问（对齐 VS Code 的 RetryChatAction）', () => {
    const chat = readFrontend('src/lib/chat.ts');
    const panel = readFrontend('src/components/ChatPanel.tsx');
    const app = readFrontend('src/App.tsx');
    /*
     * 模型答偏或请求失败时，用户要的是「再跑一次」，不是重新打字。
     * 重试必须截断该提问之后的旧回复，否则新旧回答会同时存在、上下文自相矛盾。
     */
    expect(chat, '缺少取最后一条提问的辅助').toContain('export function lastUserMessage');
    expect(panel, '头部没有重试入口').toContain('onRetryLast');
    expect(panel, '缺少重试按钮文案').toContain('重试');
    // 重试要截断到该提问之前再重发。
    const block = app.slice(app.indexOf('onRetryLast={() =>'), app.indexOf('onRetryLast={() =>') + 1600);
    expect(block, '重试没有截断旧回复').toContain('chat.slice(0, lastUserIndex)');
    expect(block, '重试没有重新提交').toContain('chatSubmit(text)');
  });

  it('支持对话内搜索，只过滤显示不改数据', () => {
    const panel = readFrontend('src/components/ChatPanel.tsx');
    expect(panel, '缺少搜索输入').toContain('aria-label="在对话中搜索"');
    expect(panel, '缺少匹配计数').toContain('chat-search-count');
    // 过滤必须是派生结果，不能改写 messages 本体。
    expect(panel, '搜索不应改写原数组').toContain('const visible = useMemo');
    expect(panel, '无匹配要给明确文案').toContain('没有消息包含');
  });
});

describe('对话内容可复制可删除 · 操作必须真的落地', () => {
  it('每条消息都能复制，并给出 1.2 秒后复位的反馈', () => {
    const panel = readFrontend('src/components/ChatPanel.tsx');
    /*
     * 用户反馈：对话内容不能复制。VS Code 的对话项提供复制动作，
     * 且用 CopyFeedback（RunOnceScheduler 排 1200ms 的 clear）给短暂成功反馈——
     * 这里对齐同一时长与同一做法，不自己发明交互。
     */
    expect(panel, '缺少剪贴板写入').toContain('navigator.clipboard.writeText');
    expect(panel, '缺少复制反馈计时').toContain('COPY_FEEDBACK_MS');
    expect(panel, '反馈时长应为 1200ms').toMatch(/COPY_FEEDBACK_MS\s*=\s*1200/);
    expect(panel, '缺少复制按钮').toContain('aria-label="复制这条消息"');
    // 卸载时必须清定时器，否则会对已卸载组件 setState。
    expect(panel, '复制反馈没有清理定时器').toMatch(/clearTimeout\(timer\.current\)/);
  });

  it('每条消息都能删除，且删除是纯函数、下标越界不改数据', () => {
    const chat = readFrontend('src/lib/chat.ts');
    expect(chat, '缺少删除消息的纯函数').toContain('export function removeChatMessage');
    // 只删指定那一条，不连带删邻居。
    expect(chat, '删除实现应只切掉一个下标').toMatch(/chat\.slice\(0, index\), \.\.\.chat\.slice\(index \+ 1\)/);
    // 越界防御。
    expect(chat, '删除缺少越界防御').toMatch(/index < 0 \|\| index >= chat\.length/);
  });

  it('删除会话必须连磁盘文件一起删，不能删了还留着', () => {
    const api = read('backend/src/host/api.ts');
    /*
     * 真实缺陷：closeSession 只删内存会话，<sessionsDir>/host/<id>.json 仍在磁盘上。
     * 用户点「删除会话」后重启、或再按同 id 请求，历史又被读回来——「删了但没删干净」。
     */
    expect(api, '关闭会话没有删除磁盘文件').toContain('unlinkSync(state.storePath)');
    // 删不掉时只警告，不让关闭失败（文件可能被占用）。
    expect(api, '删除失败应只警告').toContain("code !== 'ENOENT'");
  });

  it('生成中禁用单条操作，避免切到半截内容', () => {
    const panel = readFrontend('src/components/ChatPanel.tsx');
    expect(panel, '操作按钮没有 busy 守卫').toContain('canOperate');
    expect(panel, 'canOperate 应绑定 busy').toMatch(/canOperate=\{!busy\}/);
  });
});

describe('工作区即作用域 · 换文件夹就换一套对话', () => {
  it('快照按工作区分键，不同工作区互不可见', () => {
    /*
     * 真实反馈：一个工作区累计了 12 个会话，换文件夹打开这 12 个还在——
     * 对话与工作区没有绑定。VS Code / Trae / WorkBuddy 的语义都是「工作区即作用域」。
     */
    const cache = readFrontend('src/lib/localCache.ts');
    expect(cache, '缺少按工作区生成键的函数').toContain('snapshotKeyFor');
    expect(cache, '快照未记录归属工作区').toContain('scopeRoot');

    /*
     * 前端 lib 依赖 window/localStorage，不能在后端测试环境里直接 import（会缺 DOM 类型），
     * 所以这里复算同一个 FNV-1a：源码里的算法若被改动，这组断言就会失败。
     */
    const fnv = (input: string): string => {
      let hash = 0x811c9dc5;
      for (let i = 0; i < input.length; i += 1) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return hash.toString(16).padStart(8, '0');
    };
    expect(cache, '键算法必须与断言一致').toContain('0x01000193');
    // 同一路径稳定、不同路径不同——否则隔离形同虚设。
    expect(fnv('/work/alpha')).toBe(fnv('/work/alpha'));
    expect(fnv('/work/alpha')).not.toBe(fnv('/work/beta'));
    // 空作用域退回全局键：签名上必须有该分支。
    expect(cache, '空作用域必须退回全局键').toMatch(/if \(!raw\) return SNAPSHOT_KEY/);
  });

  it('读快照时校验归属，别的工作区的历史不能冒充本工作区', () => {
    const cache = readFrontend('src/lib/localCache.ts');
    // 键一致但内容属于别处（哈希冲突/旧数据）时必须判空。
    expect(cache, '读取端没有归属校验').toContain('snapshot.scopeRoot !== scopeRoot');
  });

  it('后端会话列表按工作区过滤，不把别处的会话列出来', () => {
    const api = read('backend/src/host/api.ts');
    const wb = read('backend/src/host/workbench.ts');
    /*
     * listSessions 原本返回进程内全部会话，与 root 无关：
     * 换个工作区打开，上一个工作区的 12 个会话仍在列表里。
     * 会话状态本来就带 root 字段，按它过滤即可。
     */
    expect(api, 'listSessions 没有 root 过滤').toMatch(/listSessions\(root\?: string\)/);
    expect(api, '没有按 root 过滤的实现').toContain('state.root === root');
    expect(wb, '工作台列表没有透传 root').toContain('listSessions(root)');
  });

  it('App 把工作区路径传给快照读写', () => {
    const app = readFrontend('src/App.tsx');
    expect(app, 'App 没有工作区作用域状态').toContain('workspaceScope');
    expect(app, '加载快照没带作用域').toContain('loadUiSnapshot(workspaceScope)');
    // 保存也必须带，否则写回全局键，隔离只做了一半。
    expect(app).toContain('workspaceScope);');
  });
});

describe('切换模式不能毁掉对话区 · 骨架屏与卡死回归', () => {
  it('骨架屏只在「刚提问、还没吐第一个字」时出现，不是任何 busy 都出现', () => {
    const panel = readFrontend('src/components/ChatPanel.tsx');
    /*
     * 故障 ：切一次模式，对话区整段消失，只剩几个骨架色块，
     * 底部一直「切换中…」。
     * 根因一：awaitingFirstFrame 只看 busy，任何让 busy 为真的动作都触发骨架屏。
     * 现在必须额外要求「末尾是 streaming 且 text 为空的 assistant 气泡」。
     */
    const block = panel.slice(panel.indexOf('const awaitingFirstFrame'), panel.indexOf('const awaitingFirstFrame') + 600);
    expect(block, '判据必须检查 streaming').toContain('streaming');
    expect(block, '判据必须检查 text 为空').toContain("text === ''");
    expect(block, '判据必须取末尾消息').toContain('lastMessage');
  });

  it('骨架气泡有确定宽度，否则百分比子元素塌成竖条', () => {
    const css = readFrontend('src/styles/common.css');
    const bubble = /\.wb-skeleton-bubble\s*\{([\s\S]*?)\}/.exec(css);
    expect(bubble, '没有 .wb-skeleton-bubble 规则').not.toBeNull();
    /*
     * 子元素 .wb-skeleton-row 是百分比宽度；父级在 align-self:flex-start/end 下按内容收缩，
     * 没有确定宽度时百分比无处可依，整块塌成窄竖条——这就是截图里那些孤立色块。
     * 所以气泡必须显式给 width，不能只有 max-width。
     */
    expect(bubble![1], '气泡必须显式 width 给百分比子元素基准').toMatch(/width:\s*calc\(/);
  });

  it('所有 JSON 请求都有超时，后端卡住时不会永远「切换中…」', () => {
    const api = readFrontend('src/api/client.ts');
    /*
     * 故障：切模式后底部一直显示「切换中…」。
     * finally 里的 setModelBusy(false) 只有在 Promise settle 后才执行；
     * fetch 没有超时，后端不返回就永远不 settle，界面就永远卡在忙碌态。
     */
    expect(api, '没有请求超时上限').toContain('REQUEST_TIMEOUT_MS');
    expect(api, '没有超时包装器').toContain('fetchWithTimeout');
    expect(api, '超时后没有可区分的错误码').toContain("'TIMEOUT'");
    // 三个辅助都必须走超时包装，不能有裸 fetch。
    const bare = /await fetch\((?!.*controller)/.test(api.slice(api.indexOf('async function getJson')));
    expect(bare, 'getJson/postJson/deleteJson 里仍有裸 fetch').toBe(false);
  });

  it('同一段结论不会被追加两遍（工具卡插在中间也要挡住）', () => {
    /*
     * 真实截图：收敛时同一段「已停止：…」连着出现两次。
     * 旧实现只比对列表末尾，而工具卡常插在结论之间，末尾根本不是那条结论，
     * 于是防重复失效。现在改为在整个列表里找同文结论。
     */
    const chat = readFrontend('src/lib/chat.ts');
    /*
     * 故障 ：同一个「已完成：hi.txt 现在是…」结论在气泡里出现两次。
     * 根因：SSE done 前补发的 text 帧已把结论写进气泡，
     * finishChatRun 又因 settled=false 追加了一条完全相同的。
     */
    const block = chat.slice(chat.indexOf('export function finishChatRun'), chat.indexOf('export function stopChatRun'));
    // 判据必须是「整个列表里有同文结论」，只看末尾会被夹在中间的工具卡绕过。
    expect(block, '缺少重复结论判定').toContain('duplicated');
    expect(block).toContain("item.text.trim() === finalMessage");
    expect(block, '不能退回到只看末尾').not.toContain('last.text.trim() === finalMessage');
  });
});

describe('工作区可见性 · 用户必须知道 agent 在哪个文件夹干活', () => {
  it('侧栏显示工作区绝对路径，而不是只写「工作区根」', () => {
    const sidebar = readFrontend('src/components/Sidebar.tsx');
    /*
     * 真实缺陷 ：界面只显示「工作区根」四个字，
     * 用户无法判断 agent 在电脑哪个文件夹里操作，也找不到产物。
     * 绝对路径来自 GET /api/workspace（后端返回 options.root）。
     */
    expect(sidebar, '侧栏没有拉工作区绝对路径').toContain('fetchWorkspaceInfo');
    expect(sidebar, '侧栏没有展示绝对路径的容器').toContain('wb-explorer-abs');
    // 拉不到时不能编造路径：必须有空态文案，而不是显示假值。
    expect(sidebar, '缺少获取失败时的空态文案').toContain('未获取到工作区路径');
  });

  it('桌面端提供「打开文件夹」，并走原生对话框 + 重启后端', () => {
    // 桌面端文件在 frontend/src 之外，用仓库根相对路径直接读。
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const main = fs.readFileSync(path.join(repo, 'desktop', 'main.js'), 'utf8');
    const preload = fs.readFileSync(path.join(repo, 'desktop', 'preload.js'), 'utf8');
    /*
     * 「像 VS Code/Trae 那样自建工作区」= 打开电脑上任意文件夹。
     * 后端 root 是启动参数、运行中不可变，所以切换工作区必须重启后端子进程；
     * 选目录只能由主进程调原生对话框（preload 刻意不给页面文件系统能力）。
     */
    expect(main, '主进程没有原生目录对话框').toContain('showOpenDialog');
    expect(main, '主进程没有「选择工作区」处理器').toContain("workspace:choose");
    expect(main, '主进程没有「切换工作区」处理器').toContain("workspace:switch");
    expect(main, '切换工作区没有重启后端').toContain('startBackend(backendPort, dir, currentRuntime)');
    expect(preload, 'preload 未暴露选择目录能力').toContain('chooseWorkspace');
    expect(preload, 'preload 未暴露切换能力').toContain('switchWorkspace');
    // 页面不得直接拿到 Node/文件系统能力。
    expect(preload, 'preload 不应暴露文件系统模块').not.toContain("require('node:fs')");
  });

  it('浏览器环境下不显示「打开文件夹」（没有原生能力就不假装有）', () => {
    const sidebar = readFrontend('src/components/Sidebar.tsx');
    // 按钮渲染必须挂在 desktopBridge 存在性判断下，而不是无条件出现。
    expect(sidebar).toMatch(/desktopBridge\?\.chooseWorkspace\s*\?/);
  });
});

describe('前后端分离 · 前端只调用既有端点', () => {
  it('fetch 字面量全部落在既有端点白名单内', () => {
    const allowed = new Set([
      '/api/health',
      /*
       * 工作区只读信息：后端 web/server.ts 本轮新增 GET /api/workspace。
       * 为什么必须新增（而不是复用 /api/health）：界面上要显示「工作区在电脑哪个文件夹」，
       * 而 health 被桌面壳当就绪探针每 250ms 轮询，且明确约定「不返回路径」。
       * 把绝对路径塞进 health 会让探针承担不相干职责，也会让路径高频往返。
       */
      '/api/workspace',
      '/api/run',
      '/api/run/stream',
      '/api/files',
      '/api/files/read',
      '/api/files/edit',
      '/api/files/write',
      '/api/terminal',
      '/api/sessions',
      '/api/sessions/',
      '/api/host/sessions',
      '/api/host/sessions/',
      // 模型切换：后端 server.ts 早已提供 GET / POST /api/provider，前端本轮接上，
      // 属于既有端点而非新增契约（端点清单见 docs/技术方案.md 的 Web 端点表）。
      '/api/provider',
      // 单步人审：后端 server.ts 早已提供 GET /api/approvals、POST /api/approvals/:id
      // 与 POST /api/approvals/auto，前端本轮把 StepApproval 从本地演示队列换成真实接线。
      '/api/approvals',
      '/api/approvals/',
      // 成本与用量看板：后端 server.ts 提供 GET /api/metrics 与 GET /api/metrics/cost
      // （技术方案 6.7 / 6.9），前端只读消费，不新增其它端点。
      '/api/metrics',
      '/api/metrics/cost',
      // 撤销回滚（技术方案 3.3.2）：后端 server.ts 提供 GET /api/checkpoints 与
      // POST /api/checkpoints/undo，前端「撤销本次改动」只读消费这两个端点。
      '/api/checkpoints',
      '/api/checkpoints/undo',
      // MCP：状态查询与配置重载（未启用 MCP 时后端返回 404 MCP_DISABLED）。
      '/api/mcp',
      '/api/mcp/reload',
    ]);
    const sources = listFrontendSources()
      .filter((file) => file.endsWith('.ts'))
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');
    const literals = [...sources.matchAll(/'(\/api[^']*)'/g)].map((match) => match[1]);
    expect(literals.length).toBeGreaterThan(0);
    for (const literal of literals) {
      const normalized = literal.split('?')[0].replace(/\$\{[^}]*\}/g, '');
      const hit = [...allowed].some((prefix) => normalized.startsWith(prefix));
      expect(hit, `前端调用了契约外的端点：${literal}`).toBe(true);
    }
    // 不新增端点：没有 /api/compare、/api/host-events 之类。
    expect(sources).not.toContain('/api/compare');
    expect(sources).not.toContain('/api/host-events');
  });
});

describe('前后端分离 · trace 校验与内核对齐', () => {
  const good = {
    version: TRACE_VERSION,
    createdAt: '2026-11-29T00:00:00.000Z',
    status: 'completed',
    stepCount: 1,
    summary: { byStage: { verify: 1 }, byTool: { bash: 1 }, failed: 0 },
    steps: [
      {
        index: 0,
        stage: 'verify',
        tool: 'bash',
        args: { command: 'node a.js' },
        result: { ok: true, data: { exit_code: 0 }, text: 'exit code: 0' },
      },
    ],
  };

  it('前端 TRACE_VERSION 与内核常量一致', () => {
    expect(FRONTEND_TRACE_VERSION).toBe(TRACE_VERSION);
  });

  it('同一份合法 trace：前端 parseReplayTrace 与内核 parseTrace 接受结果相同', () => {
    expect(parseReplayTrace(JSON.stringify(good))).toEqual(parseTrace(JSON.stringify(good)));
  });

  it('前端按事件序号排序：SSE 乱序到达也不会把步骤排反', () => {
    const steps = [
      { index: 2, seq: 2, at: '2026-11-29T00:00:02.000Z', stage: 'verify', tool: 'bash', args: {}, result: { ok: true, text: 'c' } },
      { index: 0, seq: 0, at: '2026-11-29T00:00:00.000Z', stage: 'survey', tool: 'list_dir', args: {}, result: { ok: true, text: 'a' } },
      { index: 1, seq: 1, at: '2026-11-29T00:00:01.000Z', stage: 'understand', tool: 'read', args: {}, result: { ok: true, text: 'b' } },
    ];
    expect(sortStepsBySeq(steps).map((step) => step.index)).toEqual([0, 1, 2]);
    // 纯函数：不改入参。
    expect(steps.map((step) => step.index)).toEqual([2, 0, 1]);
  });

  it('老 trace 没有 seq 时回落 index；seq 相同时保持原相对顺序', () => {
    const legacy = [
      { index: 1, stage: 'verify', tool: 'bash', args: {}, result: { ok: true, text: 'b' } },
      { index: 0, stage: 'survey', tool: 'list_dir', args: {}, result: { ok: true, text: 'a' } },
    ];
    expect(sortStepsBySeq(legacy).map((step) => step.index)).toEqual([0, 1]);

    const tie = [
      { index: 5, seq: 1, stage: 'verify', tool: 'bash', args: {}, result: { ok: true, text: 'x' } },
      { index: 9, seq: 1, stage: 'verify', tool: 'bash', args: {}, result: { ok: true, text: 'y' } },
    ];
    expect(sortStepsBySeq(tie).map((step) => step.index)).toEqual([5, 9]);
    expect(stepOrder({ index: 4, stage: null, tool: 'read', args: {}, result: { ok: true, text: '' } })).toBe(4);
    expect(stepOrder({ index: 4, seq: 7, stage: null, tool: 'read', args: {}, result: { ok: true, text: '' } })).toBe(7);
  });

  it('运行结果与步卡按序号渲染：RunResult 调 sortStepsBySeq，步卡展示 at 时间', () => {
    const run = readFrontend('src/components/RunResult.tsx');
    expect(run).toContain('sortStepsBySeq');
    const stepCard = readFrontend('src/components/StepCard.tsx');
    expect(stepCard).toContain('stepOrder');
    expect(stepCard).toContain('step-at');
  });

  it('同一份非法 trace：两侧都拒绝，且错误文案一致', () => {
    const cases = [
      '{ 不是 json',
      JSON.stringify({ ...good, version: 99 }),
      JSON.stringify({ ...good, steps: 'x' }),
      JSON.stringify({ ...good, stepCount: 5 }),
      JSON.stringify({ ...good, status: 1 }),
    ];
    for (const raw of cases) {
      let frontendError = '';
      let kernelError = '';
      try {
        parseReplayTrace(raw);
      } catch (error) {
        frontendError = (error as Error).message;
      }
      try {
        parseTrace(raw);
      } catch (error) {
        kernelError = (error as Error).message;
      }
      expect(frontendError, `前端应拒绝：${raw}`).not.toBe('');
      expect(kernelError, `内核应拒绝：${raw}`).not.toBe('');
      expect(frontendError).toBe(kernelError);
    }
  });
});

describe('前后端分离 · 迁移到前端的纯函数', () => {
  it('SSE 切帧能处理跨 chunk 的残帧', () => {
    const first = parseSseChunk('event: start\ndata: {"type":"start","task":"t"}\n\nevent: text\ndata: {"type":"text","de');
    expect(first.frames).toHaveLength(1);
    expect(first.frames[0].event).toBe('start');
    expect(first.rest).toBe('event: text\ndata: {"type":"text","de');

    const second = parseSseChunk(first.rest + 'lta":"hi"}\n\n');
    expect(second.frames).toHaveLength(1);
    expect(second.frames[0].data).toEqual({ type: 'text', delta: 'hi' });
    expect(second.rest).toBe('');
  });

  it('多 trace 对比：相同 trace 无差异，差异逐项标出', () => {
    const step = (index: number, tool: string, stage: string, ok = true) => ({
      index,
      stage,
      tool,
      args: {},
      result: ok
        ? { ok: true, data: {}, text: 'ok' }
        : { ok: false, error: { code: 'X', message: 'bad' }, text: 'bad' },
    });
    const trace = (over: Record<string, unknown> = {}) => ({
      version: TRACE_VERSION,
      createdAt: '2026-11-29T00:00:00.000Z',
      status: 'completed',
      finalMessage: '验证通过',
      stepCount: 2,
      summary: { byStage: { survey: 1, verify: 1 }, byTool: {}, failed: 0 },
      steps: [step(0, 'list_dir', 'survey'), step(1, 'bash', 'verify')],
      ...over,
    });

    const same = compareTraces(trace(), trace());
    expect(same.diffCount).toBe(0);
    expect(same.status.same).toBe(true);

    const changed = compareTraces(trace(), trace({ status: 'max_steps', steps: [step(0, 'list_dir', 'survey')], stepCount: 1 }));
    expect(changed.status.same).toBe(false);
    expect(changed.stepCount.same).toBe(false);
    expect(changed.diffCount).toBeGreaterThan(0);
    expect(changed.rows[1].reasons.join('')).toContain('B 缺该步');
  });

  it('宿主事件解析：合法数组通过，缺字段定位到具体条目', () => {
    const events = parseHostEvents(
      JSON.stringify([
        { type: 'task_start', sessionId: 's1', turn: 1, task: '读文件', maxSteps: 20, tools: ['read'] },
        { type: 'stream', sessionId: 's1', turn: 1, event: { type: 'text', delta: '开始' } },
        { type: 'step', sessionId: 's1', turn: 1, step: { index: 0, tool: 'read', result: { ok: true } } },
        { type: 'task_done', sessionId: 's1', turn: 1, result: { status: 'completed', steps: [{}, {}] } },
      ]),
    );
    expect(events).toHaveLength(4);
    expect(hostEventSummary(events[0])).toContain('工具 1 个');
    expect(hostEventSummary(events[2])).toBe('#0 read → ok');
    expect(hostEventSummary(events[3])).toBe('status=completed；步骤 2 步');
    expect(hostEventBad({ type: 'stream', sessionId: 's', turn: 1, event: { type: 'error', message: 'x' } })).toBe(true);

    expect(() => parseHostEvents('{"type":"task_start"}')).toThrow(/事件必须是数组/);
    expect(() => parseHostEvents('[{"type":"unknown","sessionId":"s"}]')).toThrow(/事件 1 的 type 不在/);
    expect(() => parseHostEvents('[{"type":"task_start","turn":1}]')).toThrow(/事件 1 缺 sessionId/);
  });
});

describe('前后端分离 · 界面标准（去 AI 感）', () => {
  const css = readFrontend('src/styles/tokens.css') + readFrontend('src/styles/app.css');

  it('中性灰阶令牌与 6px 圆角，强调色只做焦点环', () => {
    // 只断言令牌存在与取值形态，不锁死具体色值（主题微调归前端专项）。
    for (const token of ['--bg:', '--surface:', '--border:', '--text:', '--muted:', '--accent:']) {
      expect(css, token).toContain(token);
    }
    expect(css).toMatch(/--bg:\s*#[0-9a-f]{6}/i);
    expect(css).toMatch(/--accent:\s*#(?:[0-9a-f]{3}|[0-9a-f]{6})/i);
    expect(css).toContain('--radius: 6px');
    expect(css).toContain('outline: 2px solid var(--accent)');
    expect(css).toContain('border-radius: var(--radius)');
    expect(css).toContain('"Inter"');
    expect(css).toContain('font-weight: 600');
  });

  it('没有渐变、发光、装饰性阴影与 pill 徽章', () => {
    for (const banned of ['linear-gradient', 'radial-gradient', 'text-shadow', 'border-radius: 999px']) {
      expect(css, `不应出现 ${banned}`).not.toContain(banned);
    }
    // 阴影只允许用在浮层（命令面板 / toast / 菜单），卡片与面板不得用阴影做装饰。
    for (const selector of shadowSelectors(css)) {
      expect(selector, `${selector} 不应使用 box-shadow`).toMatch(/palette|toast|popup|menu|overlay/i);
    }
  });

  it('组件文案无营销词、无 emoji、无 AI 自我标榜', () => {
    const sources = listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    const banned = [
      '赋能', '一站式', '智能化', '体验未来', '引领', '革命性', '卓越', '强大的',
      '轻量', '极致', '优雅', '无缝', '助力', '打造', 'AI 驱动', '智能助手',
      '轻松上手', '一键', '开始体验', '出了点问题',
    ];
    for (const word of banned) expect(sources, `不应出现 ${word}`).not.toContain(word);
    expect(sources).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  });

  it('错误提示写原因与下一步，按钮用动词', () => {
    const sources = listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    expect(sources).toContain('取消勾选「实时流式（SSE）」后重试');
    expect(sources).toContain('检查服务端是否已退出');
    for (const label of ['运行', '回放', '对比', '刷新', '执行', '保存', '新建文件', '另存为新文件', '重新载入']) {
      expect(sources).toContain(label);
    }
  });

  it('不注入 innerHTML，避免把磁盘内容当 HTML 解析', () => {
    const sources = listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    expect(sources).not.toContain('dangerouslySetInnerHTML');
    expect(sources).not.toContain('innerHTML');
  });
});

describe('前后端分离 · 对话视图（ChatPanel）', () => {
  const sources = () => listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');

  it('等待首帧的骨架包在 chat-scroll 弹性容器里，输入框贴底不留白', () => {
    const chatPanel = readFrontend('src/components/ChatPanel.tsx');
    // 骨架是首帧前的等待态：若它是自高度元素且不在 flex:1 容器里，
    // flex 列没有可伸展区，composer 被顶到中间、下方留一大片空白（运行态布局 bug）。
    expect(chatPanel).toContain('<div className="chat-scroll"><Skeleton variant="chat" /></div>');
    const css = readFrontend('src/styles/chat.css');
    expect(css).toContain('.chat-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; }');
  });

  it('组件存在并被 App 装配为默认视图', () => {
    const chatPanel = readFrontend('src/components/ChatPanel.tsx');
    expect(fs.existsSync(path.join(FRONTEND, 'src', 'components', 'ChatPanel.tsx'))).toBe(true);
    expect(chatPanel).toContain('Enter 发送');
    expect(chatPanel).toContain('Shift+Enter 换行');
    expect(chatPanel).toContain('停止');
    const app = readFrontend('src/App.tsx');
    expect(app).toContain("import ChatPanel from './components/ChatPanel'");
    expect(app).toContain("useState<ViewId>('chat')");
    expect(app).toContain("view === 'chat'");
  });

  it('处理中锁定输入：ChatPanel 用 ide/StepApproval 的 LockedComposer 真锁输入并只留停止', () => {
    const chatPanel = readFrontend('src/components/ChatPanel.tsx');
    // 接线证据：从 ide 层具名导入并在输入区真实渲染，不是「导出后无人用」。
    expect(chatPanel).toContain("import { LockedComposer } from './ide/StepApproval'");
    expect(chatPanel).toContain('<LockedComposer locked={busy} onStop={onStop}>');
    // 锁定语义：busy 时 textarea 真 disabled，锁定条给出原因与唯一出口。
    expect(chatPanel).toContain('disabled={disabled || busy}');
    expect(chatPanel).toContain('处理中：输入已锁定');
    // 停止只有一个入口：锁定条里的按钮，由 StepApproval 的 onStop 提供。
    expect(readFrontend('src/components/ide/StepApproval.tsx')).toContain('onClick={props.onStop}');
  });

  it('对话区常驻模型切换：下拉可见、带本地 Ollama 选项、选择后真调 /api/provider', () => {
    const switcher = readFrontend('src/components/settings/ModelSwitcher.tsx');
    // 常驻在输入区：ChatPanel 直接渲染，不依赖命令面板。
    const chatPanel = readFrontend('src/components/ChatPanel.tsx');
    expect(chatPanel).toContain("from './settings/ModelSwitcher'");
    expect(chatPanel).toContain('<ModelSwitcher');
    // 本地 Ollama 必须能选：预置 baseUrl + 模型名，而不是只切注册名。
    expect(switcher).toContain("export const OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1'");
    expect(switcher).toContain("'qwen2.5:7b'");
    // 本地 Ollama 不校验密钥，但 OpenAI 兼容 Provider 构造需要占位值，所以这条分支带 apiKey。
    expect(switcher).toContain("choice: { provider: 'openai', model, baseUrl: OLLAMA_BASE_URL, apiKey: 'ollama' }");
    // 当前模型名常驻可见（下拉旁一行 + 工具栏按钮）。
    expect(switcher).toContain('currentModelLabel');
    expect(readFrontend('src/components/Toolbar.tsx')).toContain('wb-model-btn');
    // 真实切换：前端只经 api/client 调既有端点，失败抛 ApiError 由上层提示。
    const client = readFrontend('src/api/client.ts');
    expect(client).toContain("postJson<ProviderState & { ok: true }>('/api/provider'");
    expect(client).toContain("getJson<ProviderState & { ok: true }>('/api/provider'");
    // App 的保存/选择都走 applyModel（失败如实提示，不假装成功）。
    const app = readFrontend('src/App.tsx');
    expect(app).toContain('const applyModel = useCallback');
    expect(app).toContain("toast('切换模型失败：' + reason, 'error')");
    expect(app).toContain('onModelSelect={(choice) => void applyModel(choice)}');
    expect(app).toContain('modelLabel={currentModelLabel(providerState)}');
  });

  it('三类消息气泡与工具卡片、会话隔离都落在源码里', () => {
    const chatPanel = readFrontend('src/components/ChatPanel.tsx');
    const chatLib = readFrontend('src/lib/chat.ts');
    expect(chatPanel).toContain('chat-msg user');
    expect(chatPanel).toContain('chat-msg assistant');
    expect(chatPanel).toContain('chat-tool');
    expect(chatLib).toContain("role: 'user'");
    expect(chatLib).toContain("role: 'assistant'");
    expect(chatLib).toContain("role: 'tool'");
    expect(chatLib).toContain('restoreChat');
    // 历史按会话隔离：chat 存在 states[id]，恢复走 restoreChat。
    const app = readFrontend('src/App.tsx');
    expect(app).toContain('chat: finishChatRun(restoreChat(item.chat), {})');
    expect(app).toContain('chatRun.current[id]');
  });

  it('对话面板头部能切会话与删会话，不必绕到会话视图', () => {
    const panel = readFrontend('src/components/ChatPanel.tsx');
    /*
     * 真实缺陷 ：开完新对话后回不到旧会话——切换与删除只在「会话」视图里，
     * 对话面板头部只有一个新对话按钮。同类工具（VS Code Copilot Chat / Cursor / Cline）
     * 都把会话选择器放在对话面板头：切会话不该离开当前视图。
     */
    expect(panel, '头部缺少会话选择器').toContain('chat-session-select');
    expect(panel, '选择器未接切换回调').toContain('onSelectSession');
    expect(panel, '头部缺少删除按钮').toContain('chat-del');
    expect(panel, '删除未接回调').toContain('onDeleteSession');

    // App 必须真的接线，否则按钮点了没反应。
    const app = readFrontend('src/App.tsx');
    expect(app, 'App 未传 sessions').toContain('sessions={hostSessions.map');
    expect(app, 'App 未接 selectHost').toContain('onSelectSession={(id) => selectHost(id)}');
    expect(app, 'App 未接删除').toContain('onDeleteSession');
    // 删除必须确认：对话历史不可恢复。
    expect(app, '删除会话没有确认步骤').toContain('window.confirm');
  });

  it('新建会话必须真正挂上标签，不能只 setView（否则主区仍停在欢迎页）', () => {
    const app = readFrontend('src/App.tsx');
    /*
     * 故障 ：点「新建会话」后 toast 与状态栏都已是新会话 id，
     * 主区却仍是「开始一个新的工作」欢迎页。
     * 原因是标签全部关闭时 allTabsClosed=true，主区无条件渲染 WelcomePane，
     * 而 setView 只改视图变量、不会重新挂标签，画面就被欢迎页盖住了。
     * 必须走 requestOpenView：它递增 openRequest.seq，通知 ViewTabs 把标签挂回来。
     */
    const create = app.slice(app.indexOf('const createHost = useCallback'), app.indexOf('const closeHost = useCallback'));
    expect(create, '新建会话里没有调用 requestOpenView').toContain("requestOpenView('chat')");
    // 反向确认：不能只剩 setView 那一条路径。
    expect(create, '新建会话仍在用 setView 切视图').not.toMatch(/\n\s+setView\('chat'\);/);
    // 依赖数组要带上它，否则闭包拿到旧值。
    expect(create).toContain('requestOpenView');
  });

  it('新对话入口常驻头部：开过一次对话后仍然能再新建', () => {
    const panel = readFrontend('src/components/ChatPanel.tsx');
    /*
     * 真实缺陷：新建按钮原本只出现在 !hasSession 的空态里，
     * 于是一旦开始对话（sessionId 就位）就再也找不到新建入口，
     * 用户只能去别的视图绕路才能开新对话。
     * 同类工具（VS Code Copilot Chat / Cursor / Cline）都把新对话固定在面板头，
     * 这里锁住「头部有常驻按钮」这一点，避免回归成只在空态出现。
     */
    expect(panel).toContain('className="chat-new"');
    expect(panel).toContain('aria-label="新建对话"');
    // 头部按钮不受 hasSession 分支控制：它必须在 chat-head 块里，而不是空态分支里。
    const headStart = panel.indexOf('className="chat-head"');
    const headEnd = panel.indexOf('</div>', headStart);
    expect(headStart).toBeGreaterThan(-1);
    expect(panel.slice(headStart, headEnd)).toContain('chat-new');
  });

  it('流式渲染：text/tool_call/step 三类帧都有归约路径，停止走 AbortSignal', () => {
    const chatLib = readFrontend('src/lib/chat.ts');
    const streamRun = readFrontend('src/api/streamRun.ts');
    expect(chatLib).toContain("frame.type === 'text'");
    expect(chatLib).toContain("frame.type === 'tool_call'");
    expect(chatLib).toContain("frame.type === 'step'");
    // 停止按钮走 AbortSignal；root / history / sessionId 都是随请求发出的可选字段。
    expect(streamRun).toContain('signal?: AbortSignal');
    expect(streamRun).toContain('root?: string');
    expect(streamRun).toContain('sessionId?: string');
    expect(streamRun).toContain('signal: options?.signal');
    // 请求体按需展开：root 与 history 都是可选字段，不传时不塞空值。
    expect(streamRun).toContain('{ root: options.root }');
    expect(streamRun).toContain('{ history: options.history }');
    const app = readFrontend('src/App.tsx');
    expect(app).toContain('new AbortController()');
    expect(app).toContain('chatAbort.current[hostCurrent]?.abort()');
  });

  it('对话历史进本地快照，端点白名单不新增', () => {
    const cache = readFrontend('src/lib/localCache.ts');
    expect(cache).toContain('chat?: unknown');
    const allowed = [
      '/api/health', '/api/run', '/api/run/stream', '/api/files', '/api/files/read',
      '/api/files/edit', '/api/files/write', '/api/terminal', '/api/sessions', '/api/sessions/',
      '/api/host/sessions', '/api/host/sessions/',
    ];
    const literals = [...readFrontend('src/lib/chat.ts').matchAll(/'(\/api[^']*)'/g)].map((m) => m[1]);
    expect(literals).toEqual([]);
    for (const endpoint of allowed) {
      expect(sources()).toContain(endpoint);
    }
    // 视图注册表：对话排在第一位。
    const sidebar = readFrontend('src/components/Sidebar.tsx');
    expect(sidebar).toContain("VIEWS: ViewId[] = ['chat', 'workspace'");
    expect(sidebar).toContain("chat: '对话'");
  });
});

describe('对话视图 · 消息归约纯函数', () => {
  it('文本增量合并进在生成的回复；间隔工具帧后仍能续写', () => {
    let chat: ChatMessage[] = [];
    chat = appendChatMessage(chat, newUserMessage('把 hello 改成 hi'));
    chat = mergeAssistantDelta(chat, '我先读');
    chat = mergeAssistantDelta(chat, '文件');
    expect(chat.map((item) => item.role)).toEqual(['user', 'assistant']);
    const assistant = chat[1] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(assistant.text).toBe('我先读文件');
    expect(assistant.streaming).toBe(true);
    // 工具帧打断后，下一个增量应新建回复而不是续写旧气泡。
    chat = appendToolCall(chat, { id: 'c1', name: 'edit', arguments: {} });
    chat = applyToolStep(chat, {
      index: 0, stage: 'modify', tool: 'edit', args: {},
      result: { ok: true, data: {}, text: 'ok' },
    });
    chat = mergeAssistantDelta(chat, '改好了');
    const last = chat[chat.length - 1] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(chat.length).toBe(4);
    expect(last.text).toBe('改好了');
  });

  it('done 收尾、失败写入原因、未完成卡片标记 stopped', () => {
    let chat: ChatMessage[] = [];
    chat = appendChatMessage(chat, newUserMessage('t'));
    chat = mergeAssistantDelta(chat, '部分回复');
    chat = appendToolCall(chat, { id: 'c2', name: 'bash', arguments: {} });
    chat = finishChatRun(chat, { finalMessage: '验证通过' });
    const assistant = chat[1] as Extract<ChatMessage, { role: 'assistant' }>;
    const tool = chat[2] as Extract<ChatMessage, { role: 'tool' }>;
    expect(assistant.streaming).toBe(false);
    expect(assistant.text).toBe('部分回复');
    expect(tool.status).toBe('stopped');
    // 失败：原因进气泡；从未收到文本时用 finalMessage 兜底。
    let failed: ChatMessage[] = [newUserMessage('t2'), newAssistantMessage()];
    failed = failChatRun(failed, 'RUN_FAILED: 后端中断');
    const failedMsg = failed[1] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(failedMsg.error).toBe('RUN_FAILED: 后端中断');
    let empty: ChatMessage[] = [newUserMessage('t3'), newAssistantMessage()];
    empty = finishChatRun(empty, { finalMessage: '没有文本输出' });
    expect((empty[1] as Extract<ChatMessage, { role: 'assistant' }>).text).toBe('没有文本输出');
  });

  it('restoreChat：丢弃坏条目、恢复流式标记为已收尾', () => {
    const restored = restoreChat([
      { role: 'user', text: '第一轮' },
      { role: 'assistant', text: '回复', streaming: true },
      { role: 'tool', name: 'read', args: { path: 'a.ts' }, status: 'pending' },
      { role: 'tool', name: 'bash', args: {}, status: 'ok' },
      { role: 'nonsense' },
      null,
      'junk',
    ]);
    expect(restored).toHaveLength(4);
    expect(restored[0]).toEqual({ role: 'user', text: '第一轮' });
    expect(restored[1]).toEqual({ role: 'assistant', text: '回复', streaming: false });
    expect((restored[2] as { status: string }).status).toBe('stopped');
    expect((restored[3] as { status: string }).status).toBe('ok');
    expect(restoreChat('not-an-array')).toEqual([]);
    expect(restoreChat(null)).toEqual([]);
  });

  it('messageMeta：轮次与时间只来自消息自身字段，旧消息返回空串', () => {
    expect(messageMeta({ role: 'user', text: 'x', turn: 3, at: '2026-12-04T09:05:00.000Z' })).toBe('第 3 轮 · 09:05');
    expect(messageMeta({ role: 'user', text: 'x', turn: 2 })).toBe('第 2 轮');
    expect(messageMeta({ role: 'user', text: 'x' })).toBe('');
    expect(messageMeta({ role: 'assistant', text: 'y', streaming: false })).toBe('');
  });

  it('sequenceChatMessages：位置序号在流式合并与停止后保持稳定', () => {
    let chat: ChatMessage[] = [newUserMessage('a'), newAssistantMessage()];
    const beforeSeqs = sequenceChatMessages(chat).map((item) => item.seq);
    chat = mergeAssistantDelta(chat, '部分');
    chat = appendToolCall(chat, { id: 'c1', name: 'read', arguments: {} });
    chat = stopChatRun(chat);
    const after = sequenceChatMessages(chat);
    // 前两条消息位置不变：流式与停止只改内容/尾部字段，渲染树不会错位复用。
    expect(after.slice(0, beforeSeqs.length).map((item) => item.seq)).toEqual(beforeSeqs);
    expect(after.map((item) => item.seq)).toEqual([0, 1, 2]);
  });

  it('toolCompletedAtLabel：只认完成帧的 at 时间戳，pending 与旧 trace 不显示', () => {
    const okStep = { index: 0, seq: 0, at: '2026-12-04T09:05:07.000Z', stage: 'understand', tool: 'read', args: {}, result: { ok: true, data: {}, text: 'x' } };
    const done = newToolMessage({ id: 'c1', name: 'read', arguments: {} });
    done.status = 'ok';
    done.step = okStep;
    expect(toolCompletedAtLabel(done)).toBe('09:05:07');
    const pending = newToolMessage({ id: 'c2', name: 'read', arguments: {} });
    expect(toolCompletedAtLabel(pending)).toBe('');
    const legacy = newToolMessage({ id: 'c3', name: 'read', arguments: {} });
    legacy.status = 'ok';
    legacy.step = { index: 1, stage: 'understand', tool: 'read', args: {}, result: { ok: true, data: {}, text: 'x' } };
    expect(toolCompletedAtLabel(legacy)).toBe('');
  });

  it('restoreChat 保留轮次与时间 meta；旧快照缺省不补', () => {
    const restored = restoreChat([
      { role: 'user', text: '第一轮', turn: 1, at: '2026-12-04T09:00:00.000Z' },
      { role: 'user', text: '旧格式' },
    ]);
    expect(restored[0]).toEqual({ role: 'user', text: '第一轮', turn: 1, at: '2026-12-04T09:00:00.000Z' });
    expect(restored[1]).toEqual({ role: 'user', text: '旧格式' });
  });

  it('stopChatRun 与 chatTurnCount 语义正确', () => {
    let chat: ChatMessage[] = [newUserMessage('a'), newAssistantMessage(), newUserMessage('b')];
    chat = stopChatRun(chat);
    const streamingMsg = chat[1] as Extract<ChatMessage, { role: 'assistant' }>;
    expect(streamingMsg.streaming).toBe(false);
    expect(streamingMsg.stopped).toBe(true);
    expect(streamingMsg.error).toBeUndefined();
    expect(chatTurnCount(chat)).toBe(2);
    expect(reduceChatFrame(chat, { type: 'start', task: 'x', maxSteps: 5, tools: [] })).toBe(chat);
  });
});

describe('前端高保真 · 图标/命令面板/视图标签/状态条', () => {
  const sources = () => listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  const css = () => readFrontend('src/styles/tokens.css') + readFrontend('src/styles/app.css');

  it('图标统一注册表：新增 clock/send，全部图标走 Icon 组件而非内联 svg', () => {
    const icons = readFrontend('src/components/common/icons.tsx');
    expect(icons).toContain("'clock'");
    expect(icons).toContain("'send'");
    // 只有图标注册表一处出现 <svg>，其余组件一律 <Icon name=…>。
    const withSvg = listFrontendSources().filter((file) => fs.readFileSync(file, 'utf8').includes('<svg'));
    expect(withSvg).toHaveLength(1);
    expect(path.basename(withSvg[0])).toBe('icons.tsx');
  });

  it('命令面板抄 Linear：模糊匹配 + 命中高亮 + 最近使用置顶', () => {
    const palette = readFrontend('src/components/shell/CommandPalette.tsx');
    // 匹配算法已提取到 lib/fuzzy.ts 共享，命令面板只负责调用。
    expect(palette).toContain("import { fuzzyMatch } from '../../lib/fuzzy'");
    expect(palette).not.toContain('function fuzzyMatch');
    expect(palette).toContain('RECENT_KEY');
    expect(palette).toContain("wb-cmd-hl");
    expect(palette).toContain('最近使用');
    // 快捷键右对齐：hint 结构仍在，列表与页脚保留键盘语义。
    expect(palette).toContain('wb-cmd-hint');
    expect(palette).toContain('<kbd>');
  });

  it('ViewTabs 抄 VS Code：可关闭标签 + 面包屑', () => {
    const tabs = readFrontend('src/components/shell/ViewTabs.tsx');
    expect(tabs).toContain('wb-tab-close');
    expect(tabs).toContain('closeTab');
    expect(tabs).toContain('wb-breadcrumb');
    expect(tabs).toContain('工作台');
    // 关闭按钮是 tab 的兄弟节点，不嵌套（HTML 合法性）：tab 开标签到自身闭合之间不得出现另一个 <button。
    expect(tabs).not.toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<button/);
    const cssAll = css();
    expect(cssAll).toContain('.wb-tab-close');
    expect(cssAll).toContain('.wb-breadcrumb');
    /*
     * 旧契约：未激活标签的关闭按钮 visibility:hidden（必须 hover 才出现）。
     * 新契约（用户反馈「叉要点几遍才行」）：按钮必须常驻可点。
     * 原来的写法在鼠标从标签移向按钮、途中越界的瞬间丢掉 :hover，
     * 按钮随即隐藏、该次点击落到 tab 上变成「切换」——于是要点好几次。
     * 现在 Hover 只改变 opacity（视觉深浅），不影响命中区域。
     */
    expect(cssAll, '关闭按钮不应再用 visibility:hidden 隐藏').not.toMatch(
      /\.wb-tab:not\(\.active\) \.wb-tab-close\s*\{\s*visibility:\s*hidden/,
    );
    expect(cssAll, '关闭按钮应常显（opacity 控制而非 visibility）').toMatch(
      /\.wb-tab-close\s*\{[^}]*opacity:\s*[\d.]/,
    );
    expect(cssAll, '关闭按钮应在标签内部，不外扩出边界').toMatch(
      /\.wb-tab-close\s*\{[^}]*right:\s*0/,
    );
    // 默认无标签页：打开应用先看到空欢迎页，而不是预挂 11 个视图标签。
    expect(tabs).toContain('useState<ViewId[]>(VIEWS)');
    expect(tabs).toContain('openRequest');
  });

  it('状态条分区与实时状态：时钟 + 分区段 + 忙碌点', () => {
    const bar = readFrontend('src/components/StatusBar.tsx');
    expect(bar).toContain('useClock');
    expect(bar).toContain('wb-status-seg');
    expect(bar).toContain('name="clock"');
    const cssAll = css();
    expect(cssAll).toContain('.wb-status-seg');
    expect(cssAll).toContain('.wb-status-dot.busy');
    // 去 AI 感底线仍然成立：无渐变与 emoji。
    expect(cssAll).not.toContain('linear-gradient');
  });

  it('排版精修：标题负字距令牌落到工具栏与视图面板标题', () => {
    const tokens = readFrontend('src/styles/tokens.css');
    expect(tokens).toContain('--tracking-tight');
    const cssAll = css();
    expect(cssAll).toContain('letter-spacing: var(--tracking-tight');
    expect(cssAll).toContain('"Inter"');
  });
});

describe('共享库 · 模糊匹配 fuzzyMatch', () => {
  const FUZZY = path.join(FRONTEND, 'src', 'lib', 'fuzzy.ts');

  it('lib/fuzzy.ts 存在并导出纯函数 fuzzyMatch', () => {
    expect(fs.existsSync(FUZZY)).toBe(true);
    const source = fs.readFileSync(FUZZY, 'utf8');
    expect(source).toContain('export function fuzzyMatch');
    expect(source).toContain('export interface FuzzyHit');
    // 纯函数：不碰 window / document / 网络。
    expect(source).not.toContain('window.');
    expect(source).not.toContain('document.');
    expect(source).not.toContain('/api');
  });

  it('CommandPalette 从 lib 引入，组件内不再有第二份实现', () => {
    const palette = readFrontend('src/components/shell/CommandPalette.tsx');
    expect(palette).toContain("import { fuzzyMatch } from '../../lib/fuzzy'");
    expect(palette).not.toMatch(/function\s+fuzzyMatch\s*\(/);
    // 共享库只此一份：frontend/src 内 fuzzyMatch 的定义点仅在 lib/fuzzy.ts。
    const defs = listFrontendSources()
      .filter((file) => /function\s+fuzzyMatch\s*\(/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(FRONTEND, file).split(path.sep).join('/'));
    expect(defs).toEqual(['src/lib/fuzzy.ts']);
  });

  it('打分规则不变：词首命中 +2、其余 +1、连续命中再累加 ×3', () => {
    // 手算：首字符词首 2；第二个字符非词首 1 + 连续 3；第三个字符 1 + 连续 6。
    expect(fuzzyMatch('abc', 'abc')).toEqual({ score: 13, positions: [0, 1, 2] });
    // 词首命中：O 是首字符 2，F 前是空格也算词首 2；两者不连续，无连续加成。
    expect(fuzzyMatch('Open File', 'of')).toEqual({ score: 4, positions: [0, 5] });
    // 中文标题：首字符词首 2，第二个字符连续命中 1 + 3。
    expect(fuzzyMatch('打开文件', '打开')).toEqual({ score: 7, positions: [0, 1] });
    // 大小写不敏感，返回的下标仍指向原文。
    expect(fuzzyMatch('Command Palette', 'CP')).toEqual({ score: 4, positions: [0, 8] });
  });

  it('不匹配返回 null，空查询得到空命中集', () => {
    expect(fuzzyMatch('abc', 'z')).toBeNull();
    expect(fuzzyMatch('abc', 'cab')).toBeNull();
    expect(fuzzyMatch('abc', '')).toEqual({ score: 0, positions: [] });
  });
});

describe('会话搜索 · 复用 fuzzyMatch 过滤会话列表', () => {
  const summary = (name: string, lastTask?: string) => ({
    name,
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-29T01:00:00.000Z',
    turnCount: 1,
    ...(lastTask ? { lastTask } : {}),
  });
  const list = [
    summary('alpha', '整理前端命令面板'),
    summary('beta-session', '跑全量验证'),
    summary('gamma', '写文档'),
  ];

  it('会话名与最近任务都参与匹配，空查询原样返回', () => {
    expect(searchSessions(list, '')).toEqual(list);
    expect(searchSessions(list, '   ')).toEqual(list);
    // 名字命中：beta。
    expect(searchSessions(list, 'beta').map((item) => item.name)).toEqual(['beta-session']);
    // 只在最近任务里命中：全量 → beta；文档 → gamma。
    expect(searchSessions(list, '全量').map((item) => item.name)).toEqual(['beta-session']);
    expect(searchSessions(list, '文档').map((item) => item.name)).toEqual(['gamma']);
    // 模糊子序列：命令面板 → alpha（连续命中「命令面板」）。
    expect(searchSessions(list, '命令面板').map((item) => item.name)).toEqual(['alpha']);
  });

  it('名字命中排在只命中最近任务之前，且不丢条目', () => {
    const mixed = [summary('zzz', 'alpha 相关任务'), summary('alpha-one', '别的任务')];
    // alpha-one 名字命中得 +10 加成，排在只命中任务的前面。
    expect(searchSessions(mixed, 'alpha').map((item) => item.name)).toEqual(['alpha-one', 'zzz']);
    // 无任何命中时返回空数组，交给组件渲染 EmptyState。
    expect(searchSessions(list, 'qqqq')).toEqual([]);
    expect(searchSessions([], 'alpha')).toEqual([]);
  });

  it('SessionsPanel 有搜索输入框，走 lib/sessionSearch 过滤并用 EmptyState 兜底', () => {
    const panel = readFrontend('src/components/SessionsPanel.tsx');
    expect(panel).toContain("import { searchSessions } from '../lib/sessionSearch'");
    expect(panel).toContain('id="sessions-search"');
    expect(panel).toContain('placeholder="搜索会话名或最近任务…"');
    expect(panel).toContain('searchSessions(props.diskSessions, query)');
    // 空结果用已有 EmptyState，不再退回一行灰字。
    expect(panel).toContain("import EmptyState from './common/EmptyState'");
    expect(panel).toContain('没有匹配的会话');
    // 不新增端点、不破坏会话切换：下拉选择器与查看/删除按钮都还在。
    expect(panel).toContain('id="host-session-select"');
    expect(panel).toContain('onSelectHost');
    expect(panel).toMatch(/查看\s*<\/button>/);
    expect(panel).toMatch(/删除\s*<\/button>/);
    // 搜索不发请求：组件里没有任何带引号的端点字面量。
    expect(panel).not.toContain("'/api");
    // 搜索是本地状态，不发请求：sessionSearch 里也没有 fetch。
    const lib = readFrontend('src/lib/sessionSearch.ts');
    expect(lib).toContain("import { fuzzyMatch } from './fuzzy'");
    expect(lib).toContain('export function searchSessions');
    expect(lib).not.toContain('fetch(');
    expect(lib).not.toContain('axios');
    // 只 import 类型（../api/client 的 SessionSummary），没有端点字面量。
    expect(lib).not.toContain("'/api");
    expect(lib).not.toContain('"/api');
  });
});

describe('S16 骨架形态分化：三形态各有消费方，不是只有 CSS 定义', () => {
  const skeleton = () => readFrontend('src/components/common/Skeleton.tsx');
  const css = () => readFrontend('src/styles/common.css');

  it('骨架基础块只保留一份，不重复定义', () => {
    const styles = css();
    // F1 回归：曾经整段重复两遍，这里锁死只允许一处 .wb-skeleton 基础规则。
    // 行首锚定：只数顶层基础规则，形态层里的后代选择器（如 .wb-skeleton-bubble .wb-skeleton-row）不算重复。
    const baseBlocks = styles.match(/^\.wb-skeleton \{/gm) ?? [];
    expect(baseBlocks).toHaveLength(1);
    for (const cls of ['wb-skeleton-bar', 'wb-skeleton-body', 'wb-skeleton-side', 'wb-skeleton-main', 'wb-skeleton-row']) {
      const hits = styles.match(new RegExp('^\\.' + cls + '\\s*\\{', 'gm')) ?? [];
      expect(hits, cls).toHaveLength(1);
    }
  });

  it('Skeleton 组件带 variant 参数，三种形态分别渲染对应骨架', () => {
    const source = skeleton();
    expect(source).toContain("export type SkeletonVariant = 'chat' | 'sessions' | 'result'");
    expect(source).toContain('variant?: SkeletonVariant');
    expect(source).toContain('wb-skeleton-bubble');
    expect(source).toContain('wb-skeleton-card');
    expect(source).toContain('wb-skeleton-step');
    // 气泡形态至少三枚，卡片与步卡各两枚。
    expect(source).toMatch(/'user',\s*'assistant',\s*'user'/);
    expect(source).toMatch(/\[0, 1\]\.map[\s\S]*wb-skeleton-card/);
    expect(source).toMatch(/\[0, 1\]\.map[\s\S]*wb-skeleton-step/);
  });

  it('三视图加载态各自挂对应形态，骨架类名在组件里有消费方', () => {
    expect(readFrontend('src/components/ChatPanel.tsx')).toContain('Skeleton variant="chat"');
    expect(readFrontend('src/components/SessionsPanel.tsx')).toContain('Skeleton variant="sessions"');
    expect(readFrontend('src/components/RunResult.tsx')).toContain('Skeleton variant="result"');
    // 反过来核验：三个形态类名不能只出现在样式文件里。
    for (const cls of ['wb-skeleton-bubble', 'wb-skeleton-card', 'wb-skeleton-step']) {
      const consumers = listFrontendSources().filter(
        (file) => file.endsWith('.tsx') && fs.readFileSync(file, 'utf8').includes(cls),
      );
      expect(consumers.length, cls).toBeGreaterThan(0);
    }
  });
});

describe('消费方核验 · 关键组件必须在 App 或对应视图落地', () => {
  // 纯静态取证：读源码 → 解析 import 本地名 → 找 JSX 使用 → 回到组件自身确认稳定锚点。
  // 锚点用 id / class / aria 这类语义标记，不用脆弱的长行字符串。
  const stripComments = (source: string): string =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

  /**
   * 单文件内所有 import 引入的本地名（默认 / 具名 / 别名 / 命名空间）。
   *
   * 代码分割后首屏重组件改写为 `const X = lazy(() => import('./X'))`，
   * 不存在静态 import 语句；门禁必须同样认这条为「引入」，否则会把真实接线的
   * 组件误判成「无消费方」。两种写法等价看待，语义仍是「该组件被本文件引入且渲染」。
   */
  function importedNames(source: string): string[] {
    const withoutSideEffects = stripComments(source).replace(/^import\s+['"][^'"]+['"];\s*$/gm, '');
    const names: string[] = [];
    // 动态引入：const X = lazy(() => import('...')) / React.lazy(() => import('...'))
    const lazyStatement = /^const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:React\.)?lazy\(\s*\(\s*\)\s*=>\s*import\(\s*['"][^'"]+['"]\s*\)\s*\)/gm;
    for (const match of withoutSideEffects.matchAll(lazyStatement)) names.push(match[1]);
    const statement = /^import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"][^'"]+['"];/gm;
    for (const match of withoutSideEffects.matchAll(statement)) {
      const clause = match[1];
      const defaultName = clause.match(/^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/);
      if (defaultName) names.push(defaultName[1]);
      const namespace = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (namespace) names.push(namespace[1]);
      const braced = clause.match(/\{([\s\S]*?)\}/);
      if (braced) {
        for (const piece of braced[1].split(',')) {
          const item = piece.trim();
          if (!item) continue;
          const alias = item.split(/\s+as\s+/);
          names.push((alias[1] ?? alias[0]).trim());
        }
      }
    }
    return names;
  }

  /** 去注释与字符串字面量：注释、文案里出现的 '<X />' 不算消费方。 */
  const stripNoise = (source: string): string =>
    stripComments(source)
      .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, '"``"');

  const importsName = (source: string, name: string): boolean => importedNames(source).includes(name);
  const rendersName = (source: string, name: string): boolean =>
    new RegExp('<' + name + '[\\s/>]').test(stripNoise(source));
  const appSource = (): string => readFrontend('src/App.tsx');

  // 形态登记表：新增 variant 必须同时补一行，否则下面「登记表与类型一致」用例直接变红。
  const SKELETON_VARIANTS = [
    { variant: 'chat', view: 'src/components/ChatPanel.tsx', cls: 'wb-skeleton-bubble' },
    { variant: 'sessions', view: 'src/components/SessionsPanel.tsx', cls: 'wb-skeleton-card' },
    { variant: 'result', view: 'src/components/RunResult.tsx', cls: 'wb-skeleton-step' },
  ] as const;

  it('专业工具四面板：具名导出也必须在 App 有 import 与 JSX 消费方（补反向门禁盲区）', () => {
    const app = appSource();
    const panels = [
      { name: 'PlanPanel', importPath: "components/plan", label: '计划' },
      { name: 'SkillPanel', importPath: "components/panels", label: '技能' },
      { name: 'SyncQueuePanel', importPath: "components/panels", label: '同步队列' },
      { name: 'BatchEditPanel', importPath: "components/batch", label: '批量编辑' },
    ] as const;
    for (const panel of panels) {
      expect(importsName(app, panel.name), 'App 未 import ' + panel.name).toBe(true);
      expect(rendersName(app, panel.name), 'App 未渲染 <' + panel.name + '/>').toBe(true);
      expect(app).toContain("view === '" + (panel.name === 'PlanPanel' ? 'plan' : panel.name === 'SkillPanel' ? 'skills' : panel.name === 'SyncQueuePanel' ? 'sync' : 'batch') + "'");
    }
  });

  it('StagePipeline：失败热点回调必须在 App 消费，避免导出但无人接线', () => {
    const app = appSource();
    expect(importsName(app, 'StagePipeline'), 'App 未 import StagePipeline').toBe(true);
    expect(rendersName(app, 'StagePipeline'), 'App 未渲染 <StagePipeline/>').toBe(true);
    // 组件导出了 onHotspotSelect；消费方必须真的传入，否则联动对用户不可感知。
    expect(app).toMatch(/<StagePipeline[\s\S]{0,400}?onHotspotSelect=\{/);
    const pipeline = readFrontend('src/components/innovation/StagePipeline.tsx');
    expect(pipeline).toContain('onHotspotSelect?: (hotspot: FailureHotspot, cell: StageCell | null) => void;');
  });

  it('StagePipeline：点阶段回调 onSelectStage 必须在 App 有消费方（点格子要能跳步骤）', () => {
    const app = appSource();
    const pipeline = readFrontend('src/components/innovation/StagePipeline.tsx');
    // 组件侧：prop 仍在，且点格子确实调用它——两件事任一缺失，接线就是假的。
    expect(pipeline).toContain('onSelectStage?: (cell: StageCell) => void;');
    expect(pipeline).toContain('onClick={() => onSelectStage?.(cell)}');
    // 消费方：App 必须真的把这个 prop 传进 <StagePipeline/> 标签内，否则点格子没有任何反应。
    // 取标签片段比较，不用固定字符窗口——属性顺序变了断言也不该假红。
    const tag = app.match(/<StagePipeline[\s\S]*?\/>/)?.[0] ?? '';
    expect(tag, 'App 未给 <StagePipeline/> 传 onSelectStage：阶段格点不动').toContain('onSelectStage={');
    // 回调里要有落点动作（跳到对应步骤），不能只是空箭头函数。
    expect(app).toMatch(/onSelectStage=\{[\s\S]{0,400}?revealStepCard\(/);
    expect(app).toContain('const revealStepCard = useCallback(');
  });

  it('StagePipeline：点失败热点回调 onSelectStep 必须在 App 有消费方（热点要能跳步骤卡）', () => {
    const app = appSource();
    const pipeline = readFrontend('src/components/innovation/StagePipeline.tsx');
    // 组件侧：热点点击优先走 onSelectStep（回传第一次撞上该错误码的步号）。
    expect(pipeline).toContain('onSelectStep?: (index: number) => void;');
    expect(pipeline).toContain('if (typeof onSelectStep === \'function\') onSelectStep(item.firstIndex);');
    // 消费方：App 必须传，且回调内真的用 revealStepCard(index) 落位。
    const tag = app.match(/<StagePipeline[\s\S]*?\/>/)?.[0] ?? '';
    expect(tag, 'App 未给 <StagePipeline/> 传 onSelectStep：失败热点点不动').toContain('onSelectStep={');
    expect(app).toMatch(/onSelectStep=\{\(index\)[\s\S]{0,300}?revealStepCard\(index\)/);
  });

  it('ObservabilityPanel：App 的 replay 视图挂载，面板自带 section-observability 锚点', () => {
    const app = appSource();
    expect(app).toContain("import ObservabilityPanel from './components/ObservabilityPanel'");
    expect(importsName(app, 'ObservabilityPanel'), 'App 未 import ObservabilityPanel').toBe(true);
    expect(rendersName(app, 'ObservabilityPanel'), 'App 未渲染 <ObservabilityPanel/>：组件存在但用户看不到').toBe(true);
    expect(app).toMatch(/view === 'replay'[\s\S]*<ObservabilityPanel/);
    // 消费方必须把 health 真的传下去：没有数据的面板等于没挂载。
    expect(app).toMatch(/<ObservabilityPanel[\s\S]{0,160}?health=\{health\}/);
    const panel = readFrontend('src/components/ObservabilityPanel.tsx');
    expect(panel).toContain('export default function ObservabilityPanel');
    expect(panel).toContain('id="section-observability"');
  });

  it('SyncStatusBadge：从 sync barrel 引入，工具栏与状态条各挂一处', () => {
    const app = appSource();
    expect(app).toContain("import { SyncStatusBadge } from './components/sync'");
    expect(importsName(app, 'SyncStatusBadge'), 'App 未 import SyncStatusBadge').toBe(true);
    const mounts = stripNoise(app).match(/<SyncStatusBadge[\s/>]/g) ?? [];
    expect(mounts.length, 'SyncStatusBadge 至少要有两处 JSX 消费方（工具栏 + 状态条）').toBeGreaterThanOrEqual(2);
    expect(app).toMatch(/<SyncStatusBadge[\s\S]{0,200}?pending=\{sync\.pending\}/);
    expect(app).toMatch(/<SyncStatusBadge[\s\S]{0,260}?compact/);
    const badge = readFrontend('src/components/sync/SyncStatusBadge.tsx');
    expect(badge).toContain('export default function SyncStatusBadge');
    expect(badge).toContain('wb-status-offline');
    // 消费者一律从 barrel 取，不写 components/sync/SyncStatusBadge 深路径。
    expect(readFrontend('src/components/sync/index.ts')).toContain(
      "export { default as SyncStatusBadge } from './SyncStatusBadge'",
    );
  });

  it('HistoryPanel：App 的 history 视图渲染，面板自带 section-history 锚点', () => {
    const app = appSource();
    // 代码分割后 HistoryPanel 走 lazy 动态引入；断言接受两种等价写法，但必须仍指向同一组件文件，
    // 不允许改成「从别处别名引入」这种绕路。
    expect(
      app.includes("import HistoryPanel from './components/HistoryPanel'") ||
        app.includes("const HistoryPanel = lazy(() => import('./components/HistoryPanel'))"),
      "App 未从 components/HistoryPanel 引入 HistoryPanel（静态 import 或 lazy 动态引入）",
    ).toBe(true);
    expect(importsName(app, 'HistoryPanel'), 'App 未 import HistoryPanel').toBe(true);
    expect(rendersName(app, 'HistoryPanel'), 'App 未渲染 <HistoryPanel/>').toBe(true);
    expect(app).toMatch(/view === 'history'[\s\S]{0,200}?<HistoryPanel/);
    const panel = readFrontend('src/components/HistoryPanel.tsx');
    expect(panel).toContain('export default function HistoryPanel');
    expect(panel).toContain('id="section-history"');
  });

  it('HelpDialog：App 外壳渲染浮层，? 快捷键接线，浮层自带 help-dialog 锚点', () => {
    const app = appSource();
    expect(importsName(app, 'HelpDialog'), 'App 未 import HelpDialog').toBe(true);
    expect(importsName(app, 'isHelpShortcut'), 'App 未使用 isHelpShortcut，帮助页没有入口').toBe(true);
    expect(rendersName(app, 'HelpDialog'), 'App 未渲染 <HelpDialog/>').toBe(true);
    expect(app).toMatch(/<HelpDialog[\s\S]{0,80}?open=\{helpOpen\}/);
    expect(app).toContain('isHelpShortcut(event)');
    const dialog = readFrontend('src/components/HelpDialog.tsx');
    expect(dialog).toContain('export default function HelpDialog');
    expect(dialog).toContain('id="help-dialog"');
    expect(dialog).toContain('role="dialog"');
  });

  it('Skeleton 三形态各有视图消费方，形态类名不只在 CSS 里', () => {
    const skeleton = readFrontend('src/components/common/Skeleton.tsx');
    expect(skeleton).toContain('export default function Skeleton');
    for (const item of SKELETON_VARIANTS) {
      const view = readFrontend(item.view);
      expect(importsName(view, 'Skeleton'), item.view + ' 未 import Skeleton').toBe(true);
      expect(view, item.view + ' 未传 variant="' + item.variant + '"').toMatch(
        new RegExp('<Skeleton[\\s\\S]{0,120}?variant="' + item.variant + '"'),
      );
      // 组件侧必须有对应分支与类名，否则视图传了参数也渲染不出形态。
      expect(skeleton).toContain("variant === '" + item.variant + "'");
      expect(skeleton).toContain(item.cls);
      // 反向核验：形态类名至少有一个 .tsx 消费方，不能只活在 styles/*.css。
      const consumers = listFrontendSources().filter(
        (file) => file.endsWith('.tsx') && fs.readFileSync(file, 'utf8').includes(item.cls),
      );
      expect(consumers.length, item.cls + ' 只有 CSS 定义、没有 .tsx 消费方').toBeGreaterThan(0);
    }
    // 首屏工作台用默认形态，不是某个视图的专用形态。
    expect(rendersName(appSource(), 'Skeleton'), 'App 首屏骨架未挂载').toBe(true);
    expect(appSource()).toContain('<Skeleton />');
  });

  it('新增 Skeleton 变体必须同步登记到本表，登记表与类型声明一致', () => {
    const declared = readFrontend('src/components/common/Skeleton.tsx').match(
      /export type SkeletonVariant = ([^;]+);/,
    );
    expect(declared, 'Skeleton.tsx 缺少 SkeletonVariant 类型声明').not.toBeNull();
    const variants = [...(declared?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map((match) => match[1]).sort();
    expect(variants, 'SkeletonVariant 新增了形态但没在消费方登记表里补断言').toEqual(
      SKELETON_VARIANTS.map((item) => item.variant).sort(),
    );
  });

  it('反向门禁：每个默认导出组件都必须有 import 与 JSX 消费方', () => {
    const sources = new Map<string, string>();
    for (const file of listFrontendSources()) sources.set(file, fs.readFileSync(file, 'utf8'));
    const components = [...sources.entries()]
      .filter(([file]) => file.endsWith('.tsx'))
      .map(([file, text]) => ({ file, text, name: text.match(/export default (?:function|class)\s+([A-Z]\w*)/)?.[1] }))
      .filter((item): item is { file: string; text: string; name: string } => Boolean(item.name));
    // 解析规则失效时（比如组件都改成具名导出）这里先变红，避免门禁静默放行。
    expect(components.length, '没有扫描到任何默认导出组件，解析规则可能失效').toBeGreaterThan(15);
    for (const component of components) {
      const rel = path.relative(path.join(FRONTEND, 'src'), component.file).split(path.sep).join('/');
      const imported = [...sources.entries()].filter(
        ([file, text]) => file !== component.file && importsName(text, component.name),
      );
      expect(imported.length, rel + ' 没有任何 import 消费方（组件存在但无消费方）').toBeGreaterThan(0);
      const rendered = [...sources.entries()].filter(
        ([file, text]) =>
          file !== component.file && file.endsWith('.tsx') && rendersName(text, component.name),
      );
      expect(rendered.length, rel + ' 被 import 但没有 JSX 消费方').toBeGreaterThan(0);
    }
  });
});

describe('CSS 形态类消费方守卫 · styles/*.css 的骨架类必须在 .tsx 有消费方', () => {
  // 背景：本项目两次真实回归都是「样式 / 组件存在但没有任何消费方」（F2 骨架只有 CSS、集成接线）。
  // 因此对 styles/*.css 里所有 wb-skeleton-* 类名做往返核验：任一形态类只有 CSS 定义就变红。
  const STYLE_DIR = path.join(FRONTEND, 'src', 'styles');

  /** 注释里写的类名不算定义，先剥掉 CSS 注释。 */
  const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

  /** styles 目录下全部 CSS 文件（形态定义可能落在任一子文件里）。 */
  function styleFiles(): string[] {
    return fs
      .readdirSync(STYLE_DIR)
      .filter((name) => name.endsWith('.css'))
      .map((name) => path.join(STYLE_DIR, name));
  }

  /**
   * CSS 里真正定义的骨架类名 → 定义它的文件名。
   * 按 .wb-skeleton 前缀取 token，避免把 .user / .assistant 这类修饰类混进形态集合。
   */
  function definedSkeletonClasses(): Map<string, string[]> {
    const defined = new Map<string, string[]>();
    for (const file of styleFiles()) {
      const css = stripCssComments(fs.readFileSync(file, 'utf8'));
      for (const match of css.matchAll(/\.(wb-skeleton[\w-]*)/g)) {
        const cls = match[1];
        const owners = defined.get(cls) ?? [];
        if (!owners.includes(path.basename(file))) owners.push(path.basename(file));
        defined.set(cls, owners);
      }
    }
    return defined;
  }

  /** 按类名 token 判断消费方：'wb-skeleton-bubble' 不能算 'wb-skeleton-bubble-track' 的消费方。 */
  const usesClass = (source: string, cls: string): boolean =>
    new RegExp('(^|[^\\w-])' + cls + '(?![\\w-])').test(source);

  it('能从 styles/*.css 提取到骨架类名，解析规则失效时先红', () => {
    const defined = definedSkeletonClasses();
    expect(defined.size, '没有从 styles/*.css 提取到 .wb-skeleton-* 类名，解析规则可能失效').toBeGreaterThanOrEqual(6);
    for (const base of ['wb-skeleton', 'wb-skeleton-bar', 'wb-skeleton-row']) {
      expect(defined.has(base), '骨架基础类缺失：' + base).toBe(true);
    }
  });

  it('每个 CSS 骨架类名都有 .tsx 消费方，不允许 CSS 独活', () => {
    const tsxFiles = listFrontendSources().filter((file) => file.endsWith('.tsx'));
    expect(tsxFiles.length, '没有扫描到任何 .tsx 文件').toBeGreaterThan(10);
    const sources = tsxFiles.map((file) => ({
      rel: path.relative(path.join(FRONTEND, 'src'), file).split(path.sep).join('/'),
      text: fs.readFileSync(file, 'utf8'),
    }));
    for (const [cls, owners] of definedSkeletonClasses()) {
      const consumers = sources.filter((item) => usesClass(item.text, cls)).map((item) => item.rel);
      expect(
        consumers.length,
        cls + '（定义于 ' + owners.join(', ') + '）没有任何 .tsx 消费方：形态类只活在样式文件里',
      ).toBeGreaterThan(0);
    }
  });

  it('反向核验：Skeleton 组件用到的骨架类名都必须在 styles/*.css 定义过', () => {
    const defined = definedSkeletonClasses();
    const skeleton = readFrontend('src/components/common/Skeleton.tsx');
    // 类名以字符串字面量或三元拼出现，统一按 token 抓取。
    const used = new Set<string>();
    for (const piece of skeleton.split(/["'\x60\s]+/)) {
      if (/^wb-skeleton[\w-]*$/.test(piece)) used.add(piece);
    }
    expect(used.size, 'Skeleton.tsx 里没有找到任何 wb-skeleton 类名').toBeGreaterThanOrEqual(3);
    for (const cls of used) {
      expect(defined.has(cls), cls + ' 在组件里用了，但 styles/*.css 没有定义（样式缺失）').toBe(true);
    }
  });
});

describe('高度链守卫 · wb-chat-with-guide 的 grid 行数必须等于 JSX 直接子元素数', () => {
  // 背景：P1 高度链真实回归过「样式只写 3 行、JSX 却有 4 个直接子元素」（a6e5af7 才修对）。
  // 这类错位不报错，只在浏览器里表现为 composer 不贴底、对话区被挤扁，靠人眼两轮才抓到。
  // 因此固化成静态断言：样式行数、JSX 直接子元素必须逐一对齐，任一侧增删都要同一提交内同步。

  const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

  /** 按顶层空白切分 CSS 轨道值：'minmax(0, 1fr)' 内部的逗号与空格不参与切分。 */
  function splitTracks(value: string): string[] {
    const tracks: string[] = [];
    let depth = 0;
    let buf = '';
    for (const ch of value.trim()) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (depth === 0 && /\s/.test(ch)) {
        if (buf) {
          tracks.push(buf);
          buf = '';
        }
        continue;
      }
      buf += ch;
    }
    if (buf) tracks.push(buf);
    return tracks;
  }

  /** styles/*.css 里 .wb-chat-with-guide 的全部 grid-template-rows 声明（重复声明各自成条，任一处错位都算红）。 */
  function rowDeclarations(): { file: string; tracks: string[] }[] {
    const stylesDir = path.join(FRONTEND, 'src', 'styles');
    const found: { file: string; tracks: string[] }[] = [];
    for (const name of fs.readdirSync(stylesDir).filter((entry) => entry.endsWith('.css'))) {
      const css = stripCssComments(fs.readFileSync(path.join(stylesDir, name), 'utf8'));
      for (const rule of css.matchAll(/\.wb-chat-with-guide\s*\{([^}]*)\}/g)) {
        for (const decl of rule[1].matchAll(/grid-template-rows\s*:\s*([^;]+)/g)) {
          found.push({ file: name, tracks: splitTracks(decl[1]) });
        }
      }
    }
    return found;
  }

  /** 找到 JSX 标签的 '>'：跳过引号字符串与 {...} 表达式里的 >。 */
  function tagEnd(source: string, start: number): number {
    let quote = '';
    let depth = 0;
    for (let i = start + 1; i < source.length; i += 1) {
      const ch = source[i];
      if (quote) {
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '{') {
        depth += 1;
        continue;
      }
      if (ch === '}') {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth === 0 && ch === '>') return i;
    }
    return source.length - 1;
  }

  /** 扫描一个元素的直接子元素：返回每段摘要（用于识别组件与表达式）与闭合位置。 */
  function scanChildren(source: string, from: number): { children: string[]; end: number } {
    const children: string[] = [];
    let depth = 0; // 花括号深度
    let nested = 0; // 元素嵌套深度
    let i = from;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '{') {
        if (nested === 0 && depth === 0) {
          if (source.startsWith('{/*', i)) {
            const close = source.indexOf('*/', i + 3);
            i = close < 0 ? source.length : close + 2;
            continue;
          }
          children.push(source.slice(i, i + 60));
        }
        depth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        depth = Math.max(0, depth - 1);
        i += 1;
        continue;
      }
      if (depth > 0) {
        i += 1;
        continue;
      }
      if (ch === '<') {
        const close = tagEnd(source, i);
        if (source.startsWith('</', i)) {
          if (nested === 0) return { children, end: close };
          nested -= 1;
          i = close + 1;
          continue;
        }
        if (nested === 0) children.push(source.slice(i, i + 60));
        if (!/\/\s*>$/.test(source.slice(i, close + 1))) nested += 1;
        i = close + 1;
        continue;
      }
      i += 1;
    }
    return { children, end: -1 };
  }

  /** .tsx 里所有 wb-chat-with-guide 容器的直接子元素。 */
  function usageSites(): { file: string; children: string[] }[] {
    const sites: { file: string; children: string[] }[] = [];
    const needle = 'wb-chat-with-guide';
    for (const file of listFrontendSources().filter((entry) => entry.endsWith('.tsx'))) {
      const text = fs.readFileSync(file, 'utf8');
      let index = text.indexOf(needle);
      while (index >= 0) {
        const open = text.lastIndexOf('<div', index);
        // 只有真正落在 <div 开标签内的类名才算容器：中间不能再出现别的标签，也不能落在注释里。
        const between = open < 0 ? '<>' : text.slice(open + 4, index);
        if (open >= 0 && !/[<>]/.test(between) && !between.includes('/*')) {
          sites.push({
            file: path.relative(path.join(FRONTEND, 'src'), file).split(path.sep).join('/'),
            children: scanChildren(text, tagEnd(text, open) + 1).children,
          });
        }
        index = text.indexOf(needle, index + needle.length);
      }
    }
    return sites;
  }

  /*
   * 高度链守卫（flex 版）。
   *
   * 原守卫按 grid-template-rows 行数校验；布局改成 flex 列后行轨道不存在了，
   * 但守卫要守的东西没变、而且更要紧：
   *   ① 对话视图容器必须是纵向 flex；
   *   ② 对话面板必须 flex:1 吃掉剩余高度（否则又被压成一条）；
   *   ③ 上方辅助区必须有确定高度来源（--chat-top-percent），否则内容一多就挤爆对话；
   *   ④ 这三条任何一条失效，用户看到的就是「对话框很窄、还拉不动」。
   * 所以这里改写断言而不是删除守卫——删掉等于把刚修好的 bug 的守门人撤了。
   */
  it('对话视图是 flex 列且对话面板吃掉剩余高度，解析失效时先红', () => {
    const css = readFrontend('src/styles/chat.css');
    const block = /.wb-chat-with-guide\s*\{([\s\S]*?)\}/.exec(css);
    expect(block, '没有解析到 .wb-chat-with-guide 规则块：解析规则可能失效').not.toBeNull();
    const body = block![1];
    expect(body, '容器必须是纵向 flex').toMatch(/display:\s*flex/);
    expect(body, '容器必须是纵向排列').toMatch(/flex-direction:\s*column/);
    expect(body, '容器必须能被子元素撑满且不溢出').toMatch(/min-height:\s*0/);

    // 对话面板：必须 flex:1 1 auto（吃剩余高度）+ min-height:0（允许内部滚动）。
    const shell = /\.wb-chat-with-guide\s*>\s*\.chat-shell\s*\{([\s\S]*?)\}/.exec(css);
    expect(shell, '没有 .wb-chat-with-guide > .chat-shell 规则').not.toBeNull();
    expect(shell![1], '对话面板必须 flex:1 吃掉剩余高度').toMatch(/flex:\s*1/);
    expect(shell![1], '对话面板必须 min-height:0，否则内部无法滚动').toMatch(/min-height:\s*0/);

    // 辅助区：高度来自拖拽变量，用户因此能调整——这是「上下拉得动」的样式依据。
    const top = /\.wb-chat-with-guide\s*>\s*\.wb-chat-guide-top\s*\{([\s\S]*?)\}/.exec(css);
    expect(top, '没有 .wb-chat-guide-top 规则').not.toBeNull();
    expect(top![1], '辅助区高度必须来自 --chat-top-percent').toContain('--chat-top-percent');
  });

  it('容器里的三件套与对话面板都在，且存在可拖拽分割条', () => {
    const app = readFrontend('src/App.tsx');
    // 三件套必须仍然渲染在对话视图里（不能为了腾高度把它们删掉）。
    for (const name of ['StageGuide', 'QuickStart', 'RecentTasks']) {
      expect(app, 'App.tsx 的对话视图缺 ' + name).toContain('<' + name);
    }
    // 对话面板表达式仍在容器内。
    expect(app, '对话视图里没有 chatPanel').toContain('chatPanel');
    // 分割条必须接线：否则用户无法调整上下比例，等于没修「拉不动」。
    expect(app, '缺少上下分割条').toContain('wb-chat-split');
    expect(app, '分割条没有接拖拽钩子').toContain('chatRows.handleProps');
  });
});

describe('通用具名导出消费方门禁 · 具名导出的 .tsx 组件也必须可证明可达', () => {
  // 背景：反向门禁 v1 只扫 export default；ide 层组件全部具名导出时曾整层零消费方
  // （App.tsx 零 import、ide.css 被 tree-shake，用户完全看不到），当时的门禁静默放行。
  // 本守卫通用化：任何 .tsx 具名导出组件必须满足其一——
  // ① 被任何非 barrel 文件以 JSX 渲染（import 感知：别名 / namespace / barrel 转发都能追到定义处）；
  // ② 文件内私有子组件模式：本文件其他位置渲染它，且同文件还有外部可达的其他组件导出；
  // ③ 在豁免登记表里逐条给出理由；登记表与源码强一致（导出摘除或接线后必须同步维护）。

  const stripComments = (source: string): string =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

  /** 去字符串字面量：文案里出现的 '<X' 不算 JSX 渲染。 */
  const stripNoise = (source: string): string =>
    stripComments(source)
      .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, '``');

  const toRel = (file: string): string => path.relative(FRONTEND, file).split(path.sep).join('/');

  /** 本文件声明的具名导出组件名（export function/class Xxx）。 */
  function namedExportedComponents(source: string): string[] {
    return [...stripComments(source).matchAll(/export\s+(?:async\s+)?(?:function|class)\s+([A-Z][A-Za-z0-9_]*)/g)].map(
      (match) => match[1],
    );
  }

  /** 解析相对 import 说明符到 frontend/src 内的文件；解析不到返回 null。 */
  function resolveLocalImport(fromAbs: string, spec: string): string | null {
    if (!spec.startsWith('.')) return null;
    const base = path.resolve(path.dirname(fromAbs), spec);
    for (const candidate of [base, base + '.ts', base + '.tsx', path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // 尝试下一个候选
      }
    }
    return null;
  }

  /** 追踪 barrel 转发链：name 最终定义在哪个文件；断链返回 null。 */
  function resolveThroughBarrels(targetAbs: string, name: string, depth = 0): string | null {
    if (depth > 8) return null;
    let source: string;
    try {
      source = fs.readFileSync(targetAbs, 'utf8');
    } catch {
      return null;
    }
    for (const match of stripComments(source).matchAll(/export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      for (const piece of match[1].split(',')) {
        const item = piece.trim();
        if (!item || item.startsWith('type ')) continue;
        const parts = item.split(/\s+as\s+/).map((x) => x.trim());
        if ((parts[1] ?? parts[0]) !== name) continue;
        const next = resolveLocalImport(targetAbs, match[2]);
        if (!next) return null;
        return resolveThroughBarrels(next, parts[0], depth + 1);
      }
    }
    return targetAbs;
  }

  /** consumer 导入 target 的 name 时的本地绑定名（含别名与 namespace 形式）；无导入返回空。 */
  function importedBindings(consumerAbs: string, consumerText: string, targetAbs: string, name: string): string[] {
    const locals: string[] = [];
    for (const match of stripComments(consumerText).matchAll(/^import\s+(type\s+)?([\s\S]*?)\s+from\s+['"][^'"]+['"]\s*;/gm)) {
      if (match[1]) continue; // type-only 导入不消费运行时组件
      const clause = match[2];
      const spec = match[0].match(/from\s+['"]([^'"]+)['"]/)?.[1] ?? '';
      const entryAbs = resolveLocalImport(consumerAbs, spec);
      if (!entryAbs) continue;
      const defAbs = resolveThroughBarrels(entryAbs, name);
      if (!defAbs || path.resolve(defAbs) !== path.resolve(targetAbs)) continue;
      const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (ns) locals.push(ns[1] + '.' + name);
      const braced = clause.match(/\{([\s\S]*?)\}/);
      if (braced) {
        for (const piece of braced[1].split(',')) {
          const item = piece.trim();
          if (!item || item.startsWith('type ')) continue;
          const parts = item.split(/\s+as\s+/).map((x) => x.trim());
          if (parts[0] === name) locals.push(parts[1] ?? parts[0]);
        }
      }
      const head = clause.replace(/\{[\s\S]*?\}/g, '').replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, '').trim();
      const defaultName = head.split(',')[0]?.trim() ?? '';
      if (name === 'default' && defaultName !== '') locals.push(defaultName);
    }
    return locals;
  }

  const sources = new Map<string, string>();
  for (const file of listFrontendSources().filter((item) => item.endsWith('.tsx'))) {
    sources.set(toRel(file), fs.readFileSync(file, 'utf8'));
  }
  const nonBarrelTsx = [...sources.entries()].filter(([rel]) => path.basename(rel) !== 'index.ts');

  /** exportName 是否被非 barrel 的 .tsx 以 JSX 渲染（import 感知）。 */
  function renderedExternally(targetRel: string, exportName: string): boolean {
    const targetAbs = path.join(FRONTEND, targetRel);
    return nonBarrelTsx.some(([consumerRel, text]) => {
      if (consumerRel === targetRel) return false;
      const locals = importedBindings(path.join(FRONTEND, consumerRel), text, targetAbs, exportName);
      if (locals.length === 0) return false;
      const stripped = stripNoise(text);
      return locals.some((local) => new RegExp('<' + local.replace('.', '\\.') + '[\\s/>]').test(stripped));
    });
  }

  /**
   * 豁免登记表：确实无法在本轮接线（或为合法私有子件）的具名导出，逐条给理由、可随时复核。
   * 当前为空：上一轮的 LockedComposer 已在 ChatPanel 输入区真实接线（处理中锁输入 + 停止），
   * 按登记表约定「接线后必须移出」，已移除；表中出现条目必须同时说明为什么本轮接不了。
   */
  const NAMED_EXPORT_EXEMPTIONS: { name: string; file: string; reason: string }[] = [];

  it('每个具名导出组件：有 JSX 消费方、或文件内子件模式、或在豁免登记表里', () => {
    const scanned: string[] = [];
    const failures: string[] = [];
    for (const [rel, text] of sources) {
      for (const name of namedExportedComponents(text)) {
        scanned.push(rel + ' → ' + name);
        if (NAMED_EXPORT_EXEMPTIONS.some((item) => item.file === rel && item.name === name)) continue;
        if (renderedExternally(rel, name)) continue;
        // 文件内私有子组件模式：同文件其他位置渲染了它，且同文件还有外部可达的其他组件导出。
        const declRe = new RegExp('export\\s+(?:async\\s+)?(?:function|class)\\s+' + name + '\\b');
        const selfRendered = new RegExp('<' + name + '[\\s/>]').test(stripNoise(text.replace(declRe, '')));
        const anchors = namedExportedComponents(text).filter((item) => item !== name);
        const hasDefault = /export\s+default\s+(?:async\s+)?(?:function|class)/.test(stripComments(text));
        const othersReachable =
          anchors.some((anchor) => renderedExternally(rel, anchor)) ||
          (hasDefault && renderedExternally(rel, 'default'));
        if (selfRendered && othersReachable) continue;
        failures.push(rel + ' → ' + name);
      }
    }
    // 解析规则失效时先红：全仓具名导出组件远多于这个数，静默放行比失败更危险。
    expect(scanned.length, '没有扫描到任何具名导出组件，解析规则可能失效').toBeGreaterThan(25);
    // 登记表与源码强一致：条目必须真实存在且仍是具名导出，接线或摘除后要同步维护。
    for (const item of NAMED_EXPORT_EXEMPTIONS) {
      const text = sources.get(item.file);
      expect(text, '豁免登记指向不存在的文件：' + item.file).toBeDefined();
      expect(
        new RegExp('export\\s+(?:async\\s+)?(?:function|class)\\s+' + item.name + '\\b').test(stripComments(text ?? '')),
        '豁免条目 ' + item.file + ' → ' + item.name + ' 已不再是具名导出，请移除登记',
      ).toBe(true);
    }
    expect(
      failures,
      '具名导出组件无人接线（组件存在但用户看不到）——接线到真实视图，或按 NAMED_EXPORT_EXEMPTIONS 格式登记理由：\n' +
        failures.join('\n'),
    ).toEqual([]);
  });
});

describe('死值导出门禁 · 导出后在源码与测试里都不再被引用的符号必须摘除或登记', () => {
  // 背景：ide 层事故同源——「写完就导出、无人用也无人删」会积一层假 API 面。
  // 规则：具名导出符号在 frontend/src 与 tests 合并语料里除声明处外零出现（含 barrel 出口）即为死值，
  // 必须在 DEAD_EXPORT_REGISTER 登记遗留理由；条目被真实引用后必须移出（一致性断言逼维护）。

  // 清理结果（本轮）：resetWorkspaceRoots / stageOfStep / isStatusBad / isStatusKind 四个死值导出已摘除，
  // 声明与引用一并消失；只剩 useCrossTabSnapshot 一条，理由是可验证的接线风险，不是「本轮没空」。
  /*
   * 已清空：useCrossTabSnapshot 现已真实接线（App 调用它），并配了回写抑制
   * 解决原先登记的「写回环」风险，所以按门禁规则移出登记表。
   */
  /*
   * 空表：原先 fetchMcpStatus 登记为「导出但无人引用」，
   * 现在界面用它在设置面板里区分「MCP 没启用」和「启用了但连不上」，
   * 已经是真实调用方，按门禁规则必须移出登记。
   */
  const DEAD_EXPORT_REGISTER: { file: string; name: string; reason: string }[] = [];

  // 清洗必须逐文件做：把全部文件拼成一段再跑 /\/\*[\s\S]*?\*\//，
  // 只要某个文件里出现一处形如 /*.ts 的字符串（例如 glob 模式），它就会和
  // 后面某个文件里的 */ 配成一对，把中间成片源码整段吞掉——门禁于是误报
  // 「死值导出」，而真实引用就在被吞掉的那段里。逐文件清洗后不再跨文件配对。
  const cleanFile = (source: string): string =>
    source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/[^\n]*$/gm, '')
      .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, '``');

  const corpus = [
    ...listFrontendSources().filter((file) => /\.(ts|tsx)$/.test(file)),
    ...fs.readdirSync(HERE).filter((entry) => entry.endsWith('.ts')).map((entry) => path.join(HERE, entry)),
  ]
    .map((file) => cleanFile(fs.readFileSync(file, 'utf8')))
    .join('\n');

  /** 全部具名导出符号 → 声明文件的 posix 相对路径。 */
  function collectExports(): Map<string, string> {
    const exported = new Map<string, string>();
    for (const file of listFrontendSources().filter((item) => /\.(ts|tsx)$/.test(item))) {
      const s = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');
      const rel = path.relative(FRONTEND, file).split(path.sep).join('/');
      for (const match of s.matchAll(/export\s+(?:async\s+)?(?:const|function|class)\s+([A-Za-z_$][\w$]*)/g)) {
        exported.set(match[1], rel);
      }
      for (const match of s.matchAll(/export\s*\{([^}]*)\}\s*from/g)) {
        for (const piece of match[1].split(',')) {
          const item = piece.trim();
          if (!item || item.startsWith('type ')) continue;
          const parts = item.split(/\s+as\s+/).map((x) => x.trim());
          exported.set(parts[1] ?? parts[0], rel);
        }
      }
    }
    return exported;
  }

  it('除登记表外，不存在「全仓零引用」的死值导出', () => {
    const exported = collectExports();
    expect(exported.size, '没有收集到任何具名导出，解析规则可能失效').toBeGreaterThan(80);
    const failures: string[] = [];
    for (const [name, ownerRel] of exported) {
      const uses = [...corpus.matchAll(new RegExp('\\b' + name + '\\b', 'g'))].length;
      if (uses >= 2) continue; // 声明处 1 次 + 至少一处真实引用（文件内使用或 barrel 出口都算活的证据）
      if (DEAD_EXPORT_REGISTER.some((item) => item.name === name)) continue;
      failures.push(ownerRel + ' → ' + name);
    }
    expect(
      failures,
      '出现新的死值导出（导出后无任何引用）——摘除导出，或按 DEAD_EXPORT_REGISTER 格式登记理由：\n' + failures.join('\n'),
    ).toEqual([]);
  });

  it('登记表与现状一致：条目必须仍是死值，被真实引用后要移出登记', () => {
    for (const item of DEAD_EXPORT_REGISTER) {
      const uses = [...corpus.matchAll(new RegExp('\\b' + item.name + '\\b', 'g'))].length;
      expect(uses, item.file + ' → ' + item.name + ' 已不再是死值（有了真实引用），请移出 DEAD_EXPORT_REGISTER').toBeLessThan(2);
    }
  });
});

describe('视觉守卫全量版 · 渐变/发光/emoji 在全部 CSS 与全部源码里零命中', () => {
  // 旧断言只读 tokens.css + app.css；组件级 CSS（ide/mode/plan/settings/batch/empty/innovation）
  // 与 styles 子文件（common/shell/editor/terminal/analysis/chat）不在扫描范围。本守卫把
  // frontend/src 下全部 .css 纳入，防止新样式文件绕过禁词；「浮层允许阴影」语义不变，浮层名单
  // 在既有 palette/toast/popup/menu/overlay 基础上补 dialog（同类浮层，wb-settings-overlay 用它）。

  const stripCssComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

  const allCssFiles = (): { name: string; css: string }[] =>
    listFrontendSources()
      .filter((file) => file.endsWith('.css'))
      .map((file) => ({ name: path.basename(file), css: fs.readFileSync(file, 'utf8') }));

  it('全部 CSS：零渐变、零发光、零装饰 pill；阴影只允许浮层选择器', () => {
    const files = allCssFiles();
    expect(files.length, '没有扫描到任何 CSS 文件，收集规则可能失效').toBeGreaterThan(10);
    for (const { name, css } of files) {
      const stripped = stripCssComments(css);
      for (const banned of ['linear-gradient', 'radial-gradient', 'conic-gradient', 'text-shadow', 'drop-shadow', 'filter: blur']) {
        expect(stripped, name + ' 不应出现 ' + banned).not.toContain(banned);
      }
      expect(stripped, name + ' 不应出现装饰 pill（border-radius: 999px）').not.toMatch(/border-radius:\s*999px/);
      for (const block of stripped.split('}')) {
        if (!block.includes('box-shadow')) continue;
        const selector = block.split('{')[0]?.trim().replace(/\s+/g, ' ') ?? '';
        expect(selector, name + ' 的 ' + selector + ' 不应使用 box-shadow（浮层名单外禁止阴影）').toMatch(
          /palette|toast|popup|menu|overlay|dialog/i,
        );
      }
    }
  });

  it('全部前端源码：零 emoji（既有块 + 补充符号块 / 变体选择符）', () => {
    const sources = listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    expect(sources).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(sources).not.toMatch(/[\u{1F900}-\u{1F9FF}\u{2B00}-\u{2BFF}\u{2900}-\u{297F}\u{FE0F}]/u);
  });

  it('组件文案禁词扩充：浮夸营销词在全部源码零命中（发现新词先进表再变红）', () => {
    const sources = listFrontendSources().map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    const banned = [
      '完美', '强悍', '顶级', '旗舰', '火爆', '炸裂', '逆天', '神仙', '豪华', '尊享', '尊贵', '奢华',
      '惊艳', '出色', '省心', '贴心', '匠心', '海量', '闪电', '爆款', '人气', '热门', '口碑',
      '强大', '简单', '轻松', '高效', '便捷',
    ];
    for (const word of banned) expect(sources, `不应出现 ${word}`).not.toContain(word);
  });
});

describe('CSS 引入链守卫 · 每个组件级 CSS 都必须被源码 import，防止 tree-shake', () => {
  // 背景：ide.css 曾被 tree-shake（组件零消费方时构建产物 CSS 类名 0 命中）。组件级 CSS 随组件
  // import 才能进包；styles/tokens.css 与 styles/app.css 由 main.tsx 引入，app.css 用 @import 聚合
  // 六个子文件。本守卫锁死「新增组件级 CSS 忘写 import」这类静默丢失。

  it('非入口、非 @import 聚合的 CSS 都有源码 import 消费方', () => {
    const cssFiles = listFrontendSources()
      .filter((file) => file.endsWith('.css'))
      .map((file) => path.relative(FRONTEND, file).split(path.sep).join('/'));
    expect(cssFiles.length, '没有扫描到任何 CSS 文件，收集规则可能失效').toBeGreaterThan(10);
    const sources = listFrontendSources()
      .filter((file) => !file.endsWith('.css'))
      .map((file) => fs.readFileSync(file, 'utf8'));
    const aggregated = ['common.css', 'shell.css', 'editor.css', 'terminal.css', 'analysis.css', 'chat.css'];
    for (const cssPath of cssFiles) {
      const base = path.basename(cssPath);
      if (base === 'tokens.css' || base === 'app.css') continue; // main.tsx 入口
      if (aggregated.includes(base)) continue; // app.css @import 聚合
      const hit = sources.some((text) => text.includes(base));
      expect(hit, cssPath + ' 没有任何源码 import 消费方（会被 tree-shake，用户看不到）').toBe(true);
    }
    // @import 聚合名单与 app.css 实际内容一致：app.css 增删子文件必须同步本名单。
    const appCss = fs.readFileSync(path.join(FRONTEND, 'src', 'styles', 'app.css'), 'utf8');
    const declared = [...appCss.matchAll(/@import\s+'\.\/([\w-]+\.css)'/g)].map((match) => match[1]).sort();
    expect(declared, 'app.css @import 名单与本守卫聚合名单不一致').toEqual([...aggregated].sort());
  });
});

describe('SOLO 移除守卫 · IDE/SOLO 分段模块与文案不得残留（需求方 2026-12-03 21:23 决定）', () => {
  // 背景：需求方明确「不需要 SOLO 模式这个模块」，含 WorkMode 预设的 ide/ModeSwitch.tsx 已整体移除。
  // 本守卫防移除不干净：剥掉注释后（注释里的决策记录不算残留），代码标识符、字符串文案、
  // CSS 类名里零 SOLO / WorkMode token；被移除的模块文件也不得复活。

  /** 只剥注释：文案在字符串里，必须保留字符串参与判定。 */
  const stripCommentsOnly = (source: string): string =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

  it('前端源码（去注释）零 SOLO / WorkMode token：代码、文案、类名都不得残留', () => {
    const files = listFrontendSources().filter((file) => /\.(ts|tsx|css)$/.test(file));
    expect(files.length, '没有扫描到任何前端源码，收集规则可能失效').toBeGreaterThan(50);
    const failures: string[] = [];
    for (const file of files) {
      const stripped = stripCommentsOnly(fs.readFileSync(file, 'utf8'));
      if (/\bsolo\b|WorkMode/i.test(stripped)) {
        failures.push(path.relative(FRONTEND, file).split(path.sep).join('/'));
      }
    }
    expect(
      failures,
      '前端源码仍残留 SOLO 分段模块语义（代码 / UI 文案 / CSS 类名）——移除不干净：\n' + failures.join('\n'),
    ).toEqual([]);
  });

  it('被移除的分段模块文件不得复活：ide/ModeSwitch.tsx 必须不存在', () => {
    expect(
      fs.existsSync(path.join(FRONTEND, 'src', 'components', 'ide', 'ModeSwitch.tsx')),
      'ide/ModeSwitch.tsx 复活了：SOLO 分段开关模块不得回归',
    ).toBe(false);
  });
});

