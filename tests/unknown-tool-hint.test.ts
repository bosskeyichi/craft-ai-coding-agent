import { describe, expect, it } from 'vitest';
import { looksLikeCommand, unknownToolResult } from '../backend/src/agent/loop';
import { buildConvergenceHint } from '../backend/src/agent/repair';

/**
 * 模型把一条命令当成工具名时，必须告诉它下一步该怎么写。
 *
 * 问题记录：模型调用工具 "/usr/bin/rm"，旧提示只有一句
 * 「未注册的工具」，它不知道该换成什么，于是反复试 bash 且每次都 exit 1，
 * 最后收敛停住，用户什么也没得到。收敛消息还把「未注册的工具」
 * 和「文件还没创建」硬拼在一起，前后矛盾。
 */
describe('命令被当成工具名 · 必须给出可操作指引', () => {
  it('识别「像命令」的名字', () => {
    expect(looksLikeCommand('/usr/bin/rm')).toBe(true);
    expect(looksLikeCommand('rm')).toBe(true);
    expect(looksLikeCommand('C:\\Windows\\System32\\rm.exe')).toBe(true);
    expect(looksLikeCommand('./rm')).toBe(true);
  });

  it('不把工具名或文件动词误判成命令', () => {
    expect(looksLikeCommand('bash')).toBe(false);
    expect(looksLikeCommand('read')).toBe(false);
    expect(looksLikeCommand('list_dir')).toBe(false);
    // rename/delete 由 translateFileVerb 负责翻译成 bash，不该在这里被当命令。
    expect(looksLikeCommand('rename')).toBe(false);
    expect(looksLikeCommand('delete')).toBe(false);
  });

  it('命令形态：明确说「用 bash」，并提醒不要写 Linux 绝对路径', () => {
    const r = unknownToolResult('/usr/bin/rm', 'verify');
    expect(r.ok).toBe(false);
    const text = (r as { text: string }).text;
    expect(text).toContain('这是一条命令，不是工具名');
    expect(text).toContain('{"tool":"bash"');
    expect(text).toContain('rm <文件>');
    expect(text).toContain('cmd.exe');
  });

  it('普通未知工具：列出全部可用工具', () => {
    const text = (unknownToolResult('frobnicate', 'survey') as { text: string }).text;
    expect(text).toContain('没有这个工具');
    for (const tool of ['list_dir', 'glob', 'grep', 'read', 'write', 'edit', 'bash']) {
      expect(text).toContain(tool);
    }
  });
});

describe('收敛消息不能把不相关的建议硬拼上去', () => {
  it('UNKNOWN_TOOL 场景不得出现「文件还没创建」', () => {
    const msg = buildConvergenceHint(
      { converged: true, reason: 'repeat', count: 3, fingerprint: 'bash|rm x' } as never,
      [{ code: 'UNKNOWN_TOOL', message: '未注册的工具：/usr/bin/rm' }],
    );
    expect(msg).not.toContain('还没创建');
    expect(msg).toContain('未注册的工具');
  });

  it('确实找不到文件时才出现那句话', () => {
    const msg = buildConvergenceHint(
      { converged: true, reason: 'repeat', count: 3, fingerprint: 'bash|cat x' } as never,
      [{ code: 'BASH_EXIT_NONZERO', message: 'ENOENT: no such file or directory' }],
    );
    expect(msg).toContain('还没创建');
  });

  it('不出现「已停止：…。已停止：…」的重复前缀', () => {
    const msg = buildConvergenceHint(
      { converged: true, reason: 'repeat', count: 3, fingerprint: 'bash|x' } as never,
      [{ code: 'UNKNOWN_TOOL', message: '未注册的工具：x' }],
    );
    expect(msg.match(/已停止：/g)?.length ?? 0).toBe(1);
  });
});
