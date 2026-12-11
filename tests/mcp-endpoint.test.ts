import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, makeWorkspace } from './helpers';
import { createWebServer } from '../backend/src/web/server';
import type { WebServer } from '../backend/src/web/server';
import { McpManager } from '../backend/src/mcp/manager';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';

/**
 * MCP 端点的端到端证据：真的起一个 HTTP 服务 + 真的拉起 MCP 子进程，
 * 用 fetch 打 /api/mcp 与 /api/mcp/reload，验证状态、工具清单与配置错误如实回报。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** fetch().json() 在严格模式下是 unknown；这里显式收窄，避免每个断言都写 as any。 */
async function jsonOf(res: Response): Promise<any> {
  return (await res.json()) as any;
}
const SERVER = path.join(HERE, 'fixtures', 'mcp-echo-server.cjs');

const roots: string[] = [];
const servers: WebServer[] = [];
const managers: McpManager[] = [];

afterEach(async () => {
  while (managers.length > 0) await managers.pop()!.stopAll();
  while (servers.length > 0) await servers.pop()!.close();
  while (roots.length > 0) await cleanup(roots.pop()!);
});

async function start(root: string, withMcp: boolean): Promise<{ server: WebServer; manager: McpManager | null }> {
  const manager = withMcp ? new McpManager(root) : null;
  if (manager) managers.push(manager);
  const server = await createWebServer({
    root,
    createProvider: () => new ScriptedProvider([]),
    ...(manager === null ? {} : { mcp: manager }),
  });
  servers.push(server);
  return { server, manager };
}

describe('MCP HTTP 端点 · 未启用时的口径', () => {
  /*
   * 行为变更（界面开关需求驱动）：
   * 以前 GET /api/mcp 在未启用时返回 404，前端只知道「出错了」，
   * 分不清「没开」和「开了但连不上」，也就没法给出「怎么开」的引导。
   * 现在统一返回 200 + enabled:false，servers/tools 为空数组。
   */
  it('未注入 mcp 时 GET 返回 200 且 enabled=false（不再是 404）', async () => {
    const root = await makeWorkspace({});
    roots.push(root);
    const { server } = await start(root, false);
    const get = await fetch(server.url + '/api/mcp');
    expect(get.status).toBe(200);
    const body = await jsonOf(get);
    expect(body.enabled).toBe(false);
    expect(body.servers).toEqual([]);
    expect(body.tools).toEqual([]);
  });

  it('未启用时重连返回 409 并说明先开开关', async () => {
    const root = await makeWorkspace({});
    roots.push(root);
    const { server } = await start(root, false);
    const post = await fetch(server.url + '/api/mcp/reload', { method: 'POST' });
    expect(post.status).toBe(409);
    const body = await jsonOf(post);
    expect(body.error.code).toBe('MCP_DISABLED');
  });

  it('开关端点能打开再关掉，并把状态写进 .craft/settings.json', async () => {
    const root = await makeWorkspace({});
    roots.push(root);
    const { server } = await start(root, false);
    // 打开（没有配置文件也能开启，只是连不上任何服务）。
    const on = await fetch(server.url + '/api/mcp/enable', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(on.status).toBe(200);
    expect((await jsonOf(on)).enabled).toBe(true);
    // 落盘：重启后还能读到。
    const { readMcpEnabled } = await import('../backend/src/mcp/enable-store');
    expect(await readMcpEnabled(root)).toBe(true);
    // 关闭。
    const off = await fetch(server.url + '/api/mcp/enable', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(off.status).toBe(200);
    expect((await jsonOf(off)).enabled).toBe(false);
    expect(await readMcpEnabled(root)).toBe(false);
  });
});

describe('MCP HTTP 端点 · 启用后真实联调', () => {
  it('GET /api/mcp 返回每个服务的状态与已注册工具', async () => {
    const root = await makeWorkspace({});
    roots.push(root);
    const { server, manager } = await start(root, true);
    await manager!.startAll([{ name: 'demo', command: process.execPath, args: [SERVER] }]);

    const res = await fetch(server.url + '/api/mcp');
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.ok).toBe(true);
    expect(body.servers.length).toBe(1);
    expect(body.servers[0].state).toBe('connected');
    expect(body.tools.length).toBe(3);
    expect(body.tools[0]).toMatch(/^mcp__demo__/);
  });

  it('health 的工具清单包含 MCP 外部工具，界面能显示真实来源', async () => {
    const root = await makeWorkspace({});
    roots.push(root);
    const { server, manager } = await start(root, true);
    await manager!.startAll([{ name: 'demo', command: process.execPath, args: [SERVER] }]);
    const res = await fetch(server.url + '/api/health');
    const body = await jsonOf(res);
    expect(body.tools).toContain('list_dir');
    expect(body.tools.some((t: string) => t.startsWith('mcp__demo__'))).toBe(true);
  });

  it('POST /api/mcp/reload 会读 .craft/mcp.json 并重启连接', async () => {
    const root = await makeWorkspace({
      '.craft/mcp.json': JSON.stringify({
        servers: [{ name: 'cfg', command: process.execPath, args: [SERVER], stage: 'locate' }],
      }),
    });
    roots.push(root);
    const { server } = await start(root, true);
    const res = await fetch(server.url + '/api/mcp/reload', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.configFound).toBe(true);
    expect(body.configErrors).toEqual([]);
    expect(body.servers[0].name).toBe('cfg');
    expect(body.servers[0].state).toBe('connected');
    expect(body.tools.every((t: string) => t.startsWith('mcp__cfg__'))).toBe(true);
  });

  it('配置文件坏了：reload 如实回报错误，不假装成功', async () => {
    const root = await makeWorkspace({ '.craft/mcp.json': '{ broken' });
    roots.push(root);
    const { server } = await start(root, true);
    const res = await fetch(server.url + '/api/mcp/reload', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.configFound).toBe(true);
    expect(body.configErrors[0]).toContain('不是合法 JSON');
    // 配置坏了就没有服务，但整个端点仍正常响应（不 500）。
    expect(body.servers).toEqual([]);
    expect(body.tools).toEqual([]);
  });

  it('没有配置文件时 reload 正常返回空清单（不是错误）', async () => {
    const root = await makeWorkspace({});
    roots.push(root);
    const { server } = await start(root, true);
    const res = await fetch(server.url + '/api/mcp/reload', { method: 'POST' });
    const body = await jsonOf(res);
    expect(body.configFound).toBe(false);
    expect(body.configErrors).toEqual([]);
    expect(body.servers).toEqual([]);
  });
});
