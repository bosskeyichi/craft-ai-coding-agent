import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpManager, normalizeConfig, readConfigFile, MCP_CONFIG_RELATIVE } from '../backend/src/mcp/manager';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'fixtures', 'mcp-echo-server.cjs');

const tmpDirs: string[] = [];
function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-mcp-'));
  tmpDirs.push(dir);
  return dir;
}

const managers: McpManager[] = [];
afterEach(async () => {
  while (managers.length > 0) await managers.pop()!.stopAll();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('MCP 配置校验 · 坏配置要能说清哪里错', () => {
  it('缺少 servers 数组直接拒绝', () => {
    expect(normalizeConfig({}).errors[0]).toContain('servers');
    expect(normalizeConfig(null).errors.length).toBe(1);
  });

  it('缺 name/command 逐条报错，但不影响其它条目', () => {
    const { servers, errors } = normalizeConfig({
      servers: [
        { command: 'node' },
        { name: 'b' },
        { name: 'ok', command: 'node', args: ['x'] },
      ],
    });
    expect(servers.map((s) => s.name)).toEqual(['ok']);
    expect(errors.length).toBe(2);
    expect(errors.join(' ')).toContain('name');
    expect(errors.join(' ')).toContain('command');
  });

  it('重名只保留第一个并报错', () => {
    const { servers, errors } = normalizeConfig({
      servers: [{ name: 'dup', command: 'node' }, { name: 'dup', command: 'node' }],
    });
    expect(servers.length).toBe(1);
    expect(errors.join(' ')).toContain('重复');
  });

  it('非法 stage 被忽略（回落默认），不是报错', () => {
    const { servers } = normalizeConfig({ servers: [{ name: 'a', command: 'node', stage: 'hack' }] });
    expect(servers[0].stage).toBeUndefined();
  });

  it('enabled:false 被保留，便于临时关闭', () => {
    const { servers } = normalizeConfig({ servers: [{ name: 'a', command: 'node', enabled: false }] });
    expect(servers[0].enabled).toBe(false);
  });

  it('配置文件不存在不算错误', async () => {
    const root = makeRoot();
    const result = await readConfigFile(root);
    expect(result.found).toBe(false);
    expect(result.errors).toEqual([]);
  });

  it('配置文件 JSON 坏了要报错并指出原因', async () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, '.craft'), { recursive: true });
    fs.writeFileSync(path.join(root, MCP_CONFIG_RELATIVE), '{ bad json');
    const result = await readConfigFile(root);
    expect(result.found).toBe(true);
    expect(result.errors[0]).toContain('不是合法 JSON');
  });
});

describe('MCP 服务管理器 · 真实子进程生命周期', () => {
  it('启动后状态 connected，工具名带前缀，且能取到定义', async () => {
    const root = makeRoot();
    const manager = new McpManager(root);
    managers.push(manager);
    const statuses = await manager.startAll([{ name: 'demo', command: process.execPath, args: [SERVER] }]);
    expect(statuses[0].state).toBe('connected');
    expect(statuses[0].protocolVersion).toBeTruthy();
    expect(statuses[0].tools.length).toBe(3);
    expect(statuses[0].tools[0]).toMatch(/^mcp__demo__/);
    expect(manager.tools().length).toBe(3);
    expect(manager.toolsOf('demo').length).toBe(3);
  });

  it('一个服务启动失败不影响其它服务，失败原因可读', async () => {
    const root = makeRoot();
    const manager = new McpManager(root);
    managers.push(manager);
    const statuses = await manager.startAll([
      { name: 'good', command: process.execPath, args: [SERVER] },
      { name: 'bad', command: path.join(root, 'no-such-bin'), args: [] },
    ]);
    const good = statuses.find((s) => s.name === 'good')!;
    const bad = statuses.find((s) => s.name === 'bad')!;
    expect(good.state).toBe('connected');
    expect(bad.state).toBe('failed');
    expect(bad.error).toBeTruthy();
    // 坏服务不注册任何工具，但好服务的工具仍在。
    expect(manager.toolsOf('bad').length).toBe(0);
    expect(manager.tools().length).toBe(3);
  });

  it('enabled:false 的服务状态为 disabled 且不启动进程', async () => {
    const root = makeRoot();
    const manager = new McpManager(root);
    managers.push(manager);
    const statuses = await manager.startAll([{ name: 'off', command: process.execPath, args: [SERVER], enabled: false }]);
    expect(statuses[0].state).toBe('disabled');
    expect(statuses[0].tools).toEqual([]);
    expect(manager.tools().length).toBe(0);
  });

  it('stage 可覆盖：配置成 modify 时工具归 modify', async () => {
    const root = makeRoot();
    const manager = new McpManager(root);
    managers.push(manager);
    await manager.startAll([{ name: 'demo', command: process.execPath, args: [SERVER], stage: 'modify' }]);
    for (const tool of manager.tools()) expect(tool.stage).toBe('modify');
  });

  it('stopAll 后工具清空，可再次启动（不残留）', async () => {
    const root = makeRoot();
    const manager = new McpManager(root);
    managers.push(manager);
    await manager.startAll([{ name: 'demo', command: process.execPath, args: [SERVER] }]);
    expect(manager.tools().length).toBe(3);
    await manager.stopAll();
    expect(manager.tools().length).toBe(0);
    expect(manager.statuses()).toEqual([]);
    await manager.startAll([{ name: 'demo', command: process.execPath, args: [SERVER] }]);
    expect(manager.tools().length).toBe(3);
  });

  it('reload 能换成另一套配置，旧工具不残留', async () => {
    const root = makeRoot();
    const manager = new McpManager(root);
    managers.push(manager);
    await manager.startAll([{ name: 'a', command: process.execPath, args: [SERVER] }]);
    const statuses = await manager.reload([{ name: 'b', command: process.execPath, args: [SERVER], stage: 'verify' }]);
    expect(statuses.map((s) => s.name)).toEqual(['b']);
    const names = manager.tools().map((t) => t.name);
    expect(names.every((n) => n.startsWith('mcp__b__'))).toBe(true);
  });

  it('真实调用：manager 注册的工具能打到子进程', async () => {
    const root = makeRoot();
    const manager = new McpManager(root);
    managers.push(manager);
    await manager.startAll([{ name: 'demo', command: process.execPath, args: [SERVER] }]);
    const echo = manager.tools().find((t) => t.name === 'mcp__demo__echo')!;
    const result = await echo.run({ message: 'hello' }, {} as never);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toBe('echo:hello');
  });
});
