import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const APP = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'App.tsx'), 'utf8');
const CLIENT = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'api', 'client.ts'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'web', 'server.ts'), 'utf8');

/**
 * MCP 前端接线：界面必须如实反映「外部工具是否接上」。
 *
 * 这里锁的不是实现细节，而是三条曾经出过真实问题的契约：
 * 1. 数据源唯一 —— 状态条与顶部「N 个工具」都取 health.tools，不能各说各话；
 * 2. 位置正确 —— 指示器挂在「全局」状态条上，而不是只在工作区视图渲染的那个；
 * 3. 重连可行动 —— 点一下真的重新读配置，并把失败原因说出来。
 */
describe('MCP 前端接线 · 状态如实呈现', () => {
  it('client 暴露 MCP 端点，且路径与后端注册的一致', () => {
    expect(CLIENT).toContain("getJson<McpStatusResponse>('/api/mcp')");
    expect(CLIENT).toContain("postJson<McpReloadResponse>('/api/mcp/reload'");
    // 拼错路径会让 404 被误当成「未启用」，因此和后端逐字对齐。
    expect(SERVER).toContain("'/api/mcp/reload'");
    expect(SERVER).toContain("'/api/mcp'");
  });

  it('「已接入」仍以 health.tools 判定，两处同源不许各说各话', () => {
    // 曾经取不到 /api/mcp 就整项消失，而顶部明明已列出 mcp__ 工具。
    const mcpChecks = APP.match(/tools\.some\(\(t\) => t\.startsWith\('mcp__'\)\)/g) ?? [];
    expect(mcpChecks.length, '应以 tools 前缀判定 MCP 是否接入').toBeGreaterThan(0);
  });

  it('未启用时状态条给入口，而不是整项消失', () => {
    /*
     * 缺口：以前 MCP 只能靠启动参数 --mcp 打开，
     * 桌面端双击启动不带参数，界面上完全找不到入口，等于不可用。
     * 现在会问后端「开关是开还是关」，未启用时显示可点的引导。
     */
    expect(APP, '缺少 MCP 开关状态').toContain('mcpEnabled');
    expect(APP, '状态条缺少未启用引导文案').toContain('MCP 未启用');
    expect(APP, '引导应指向设置面板').toContain('setSettingsOpen(true)');
    expect(APP, '开关必须真的落到后端').toContain('setMcpEnabled(next)');
    /*
     * 位置很关键：必须挂在「全局」StatusBar 的 children 里。
     * 曾经插到只在工作区视图渲染的 StatusBarEx，对话视图根本看不到 ——
     * 这是这个仓库里出过一次的真实缺陷，所以用位置断言锁住。
     */
    const globalBar = APP.indexOf('<StatusBar sessionId={hostCurrent}');
    expect(globalBar, '找不到全局状态条').toBeGreaterThan(-1);
    const globalBlock = APP.slice(globalBar, globalBar + 1800);
    expect(globalBlock, '未启用引导必须在全局状态条里').toContain('MCP 未启用');
    // 设置面板要能渲染这个开关。
    const panel = fs.readFileSync(
      path.join(ROOT, 'frontend', 'src', 'components', 'settings', 'SettingsPanel.tsx'),
      'utf8',
    );
    expect(panel, '设置面板缺少 MCP 开关').toContain('onMcpEnabledChange');
    expect(panel, '开关要说明外部服务是第三方代码').toContain('.craft/mcp.json');
  });

  it('指示器挂在全局状态条（对话视图也可见），不是只在工作区视图的 StatusBarEx', () => {
    // 定位全局 StatusBar 的 children 区域：它无条件渲染，用户在任何视图都能看到。
    const globalBar = APP.indexOf('<StatusBar sessionId={hostCurrent}');
    expect(globalBar, '找不到全局状态条').toBeGreaterThan(-1);
    const block = APP.slice(globalBar, globalBar + 2600);
    expect(block).toContain("t.startsWith('mcp__')");
    expect(block).toContain('MCP ');
    // 计数口径：只数 mcp__ 前缀的工具，不把 7 个内置工具算进来。
    expect(block).toContain("tools.filter((t) => t.startsWith('mcp__')).length");
  });

  it('点击重连真的重载配置，并刷新 health 让两处同源', () => {
    const start = APP.indexOf('void reloadMcp()');
    expect(start, '找不到重连调用').toBeGreaterThan(-1);
    const block = APP.slice(start, start + 1200);
    // 配置有问题必须如实提示，而不是静默当成成功。
    expect(block).toContain('info.configErrors');
    // 重连后重新取 health：状态条与顶部工具清单必须同源。
    expect(block).toContain('fetchHealth()');
    expect(block).toContain('setTools(data.tools)');
    // 防重复点击：守卫写在调用之前，因此对全文断言而不是截取块。
    expect(APP).toContain('if (mcpBusy) return;');
  });
});
