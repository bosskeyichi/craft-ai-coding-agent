import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { bashTool } from '../backend/src/tools/bash';
import { cleanup, makeWorkspace } from './helpers';

const unixOnly = process.platform === 'win32' ? describe.skip : describe;

unixOnly('bash · Unix 进程组超时终止', () => {
  it('超时会终止 shell 及其孙进程，返回 124', async () => {
    const root = await makeWorkspace({
      'spawn-child.sh': '#!/bin/sh\nsleep 60 &\necho $! > child.pid\nwait\n',
    });
    try {
      await fs.chmod(path.join(root, 'spawn-child.sh'), 0o755);
      const res = await bashTool.run(
        { command: 'sh spawn-child.sh', timeout_ms: 1000 },
        { root },
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const data = res.data as { exit_code: number; timed_out: boolean };
      expect(data.exit_code).toBe(124);
      expect(data.timed_out).toBe(true);

      // 给进程组终止留一点时间，再确认 sleep 的 PID 已不存在。
      await new Promise((resolve) => setTimeout(resolve, 200));
      const pid = Number((await fs.readFile(path.join(root, 'child.pid'), 'utf8')).trim());
      expect(pid).toBeGreaterThan(0);
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await cleanup(root);
    }
  });
});
