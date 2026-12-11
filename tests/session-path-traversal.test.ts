import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { DemoProvider } from '../backend/src/llm/demo-provider';

/**
 * sessionId 路径穿越回归测试。
 *
 * 真实缺陷（实测可复现）：sessionId 既用于成本分解、也用于拼会话文件路径，
 * 但此前只截断长度不校验内容。传 "../etc/passwd" 会写出 .sessions/etc/passwd.json，
 * 会话文件跑到预期目录之外——路径被 .. 穿透一层。
 * 这里锁住「非法 id 一律 400」，并验证合法 id 仍然工作。
 */

const roots: string[] = [];
let server: WebServer | undefined;

async function workspaceWith(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

const createProvider = () => new DemoProvider({ target: 'a.txt', find: 'x', replace: 'y' });

async function boot(root: string): Promise<string> {
  server = await createWebServer({ root, port: 0, createProvider });
  // port=0 时由系统分配端口，WebServer.url 已带真实地址。
  return server.url;
}

async function postRun(base: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + '/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

afterEach(async () => {
  if (server) await server.close();
  server = undefined;
  while (roots.length > 0) await cleanup(roots.pop()!);
});

describe('sessionId · 不能用于路径穿越', () => {
  it('../etc/passwd 被拒绝为 400 INVALID_SESSION_ID', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const base = await boot(root);

    const { status, json } = await postRun(base, { task: '随便问问', sessionId: '../etc/passwd' });

    expect(status).toBe(400);
    expect(json.error.code).toBe('INVALID_SESSION_ID');
  });

  it('含分隔符或 .. 的各种形态都被拒绝', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const base = await boot(root);

    // 带分隔符或路径语义的一律拒绝；注意 "a..b" 只是含两个点，仍是合法 id，不在本列表。
    for (const bad of ['..', '../a', 'a/b', 'a\\b', '/abs', 'C:\\x', 'a/../b']) {
      const { status } = await postRun(base, { task: 't', sessionId: bad });
      expect(status, '非法 sessionId 应被拒绝：' + bad).toBe(400);
    }
  });

  it('合法 id 正常工作，且会话文件写在 host 目录下', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const base = await boot(root);

    const ok = await postRun(base, { task: '把 x 改成 y', sessionId: 'host-session-9' });
    expect(ok.status).toBe(200);

    const dir = path.join(root, '.sessions', 'host');
    const files = await fs.readdir(dir).catch(() => [] as string[]);
    expect(files).toContain('host-session-9.json');
  });

  it('不传 sessionId 时不落盘，也不报错（旧客户端兼容）', async () => {
    const root = await workspaceWith({ 'a.txt': 'x\n' });
    const base = await boot(root);

    const { status } = await postRun(base, { task: '把 x 改成 y' });
    expect(status).toBe(200);

    const entries = await fs.readdir(root).catch(() => [] as string[]);
    expect(entries).not.toContain('.sessions');
  });
});
