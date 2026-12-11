import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PtyError, PtyManager, detectShell } from '../backend/src/web/pty';

/**
 * PTY 会话管理器测试。
 *
 * 这些用例真的会拉起 powershell.exe —— 不是 mock。理由：PTY 的价值全在
 * 「真实终端语义」，用假对象测只能证明代码会调用方法，证明不了它能跑。
 */

const created: PtyManager[] = [];
function track(manager: PtyManager): PtyManager {
  created.push(manager);
  return manager;
}

afterEach(() => {
  for (const manager of created.splice(0)) manager.closeAll();
});

describe('PTY · shell 探测', () => {
  it('Windows 上返回 powershell 或 pwsh，且路径真实存在', () => {
    const shell = detectShell();
    if (process.platform !== 'win32') {
      expect(shell).toBeNull();
      return;
    }
    expect(shell, 'Windows 上应当能找到 PowerShell').not.toBeNull();
    expect(['pwsh', 'powershell']).toContain(shell!.kind);
    expect(fs.existsSync(shell!.path), '探测出的路径必须真实存在').toBe(true);
  });

  it('非 Windows 明确返回 null，而不是悄悄换成 /bin/sh', () => {
    if (process.platform === 'win32') {
      expect(detectShell()).not.toBeNull();
      return;
    }
    expect(detectShell()).toBeNull();
  });
});

describe('PTY · 会话生命周期', () => {
  it('创建会话返回 id 与 shell 信息', () => {
    const manager = track(new PtyManager());
    if (!manager.shell()) return; // 非 Windows 跳过
    const created1 = manager.create(os.tmpdir());
    expect(created1.id).toMatch(/^pty-/);
    expect(['pwsh', 'powershell']).toContain(created1.shell.kind);
    expect(manager.size).toBe(1);
    manager.close(created1.id);
    expect(manager.size).toBe(0);
  });

  it('cwd 不存在时报 PTY_CWD_NOT_FOUND，不拉起半死的 shell', () => {
    const manager = track(new PtyManager());
    if (!manager.shell()) return;
    let caught: unknown;
    try {
      manager.create(path.join(os.tmpdir(), 'definitely-not-exist-' + Date.now()));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PtyError);
    expect((caught as PtyError).code).toBe('PTY_CWD_NOT_FOUND');
    expect(manager.size).toBe(0);
  });

  it('会话数达到上限时报 PTY_TOO_MANY_SESSIONS，防止开满终端把机器拖死', () => {
    const manager = track(new PtyManager({ maxSessions: 1 }));
    if (!manager.shell()) return;
    const first = manager.create(os.tmpdir());
    let caught: unknown;
    try {
      manager.create(os.tmpdir());
    } catch (error) {
      caught = error;
    }
    expect((caught as PtyError).code).toBe('PTY_TOO_MANY_SESSIONS');
    expect(manager.size).toBe(1);
    manager.close(first.id);
  });

  it('写入已关闭的会话返回 false，而不是抛异常或静默丢弃', () => {
    const manager = track(new PtyManager());
    if (!manager.shell()) return;
    const session = manager.create(os.tmpdir());
    manager.close(session.id);
    expect(manager.write(session.id, 'echo hi\r')).toBe(false);
  });

  it('非法尺寸被拒绝：错尺寸会让终端花屏，比不改更糟', () => {
    const manager = track(new PtyManager());
    if (!manager.shell()) return;
    const session = manager.create(os.tmpdir());
    expect(manager.resize(session.id, 0, 0)).toBe(false);
    expect(manager.resize(session.id, -5, 10)).toBe(false);
    expect(manager.resize(session.id, 2000, 10)).toBe(false);
    expect(manager.resize(session.id, 100, 30)).toBe(true);
    manager.close(session.id);
  });

  it('closeAll 之后 size 归零，不留孤儿进程', () => {
    const manager = track(new PtyManager());
    if (!manager.shell()) return;
    manager.create(os.tmpdir());
    manager.create(os.tmpdir());
    expect(manager.size).toBe(2);
    manager.closeAll();
    expect(manager.size).toBe(0);
  });
});

describe('PTY · WebSocket 接线', () => {
  it('error 与 close 都挂了监听：缺 error 监听会让整个服务进程崩', async () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'backend', 'src', 'web', 'pty-ws.ts'),
      'utf8',
    );
    /*
     * Node 的 EventEmitter 在 'error' 没有监听器时会把事件抛成未捕获异常。
     * WebSocket 断线/对端被杀都会触发它 —— 没有这条监听，一次网络抖动
     * 就能让整个后端进程退出，而不是只断掉一个终端。
     */
    expect(src, "ws.on('error') 必须存在").toContain("ws.on('error'");
    expect(src, "ws.on('close') 必须存在").toContain("ws.on('close'");
    // 两条路径都要走到清理，不能只清一半。
    expect(src).toMatch(/ws\.on\('error', cleanup\)/);
    expect(src).toMatch(/ws\.on\('close', cleanup\)/);
  });

  it('upgrade 只接管 /api/pty，其余路径 404 而不是被抢走', async () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'backend', 'src', 'web', 'pty-ws.ts'),
      'utf8',
    );
    expect(src).toContain("'/api/pty'");
    expect(src).toContain('404 Not Found');
  });
});

describe('PTY · 真实输出（真的跑 PowerShell）', () => {
  it('能执行命令并拿到输出', async () => {
    const manager = track(new PtyManager());
    if (!manager.shell()) return;
    const session = manager.create(os.tmpdir(), { cols: 100, rows: 30 });
    const chunks: string[] = [];
    manager.subscribe(session.id, (data) => chunks.push(data));

    // 等提示符出来再发命令：PTY 启动有先后，抢跑会丢掉第一行。
    await new Promise((r) => setTimeout(r, 900));
    manager.write(session.id, 'Write-Output "PTY_TEST_OK"\r');

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !chunks.join('').includes('PTY_TEST_OK')) {
      await new Promise((r) => setTimeout(r, 120));
    }
    const output = chunks.join('');
    expect(output, '必须真的收到 PowerShell 的输出').toContain('PTY_TEST_OK');
    manager.close(session.id);
  }, 15000);
});
