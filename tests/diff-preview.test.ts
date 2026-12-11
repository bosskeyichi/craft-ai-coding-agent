import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { diffLines, formatPatch, limitPatchLines, DEFAULT_CONTEXT_LINES } from '../backend/src/tools/diff';
import type { ToolContext, ToolSuccess, WritePreview } from '../backend/src/tools/types';
import { defaultTools } from '../backend/src/tools/registry';
import { editTool } from '../backend/src/tools/edit';
import { writeTool } from '../backend/src/tools/write';
import { buildModifyPreview, planEdit, previewOfEdit } from '../backend/src/tools/preview';
import { createApprovalGate, wrapToolWithApproval } from '../backend/src/agent/approval';
import { createAgentSession, closeSession, listApprovals, resolveApproval, runTask } from '../backend/src/host/api';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';

const roots: string[] = [];
const sessions: string[] = [];

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

afterEach(async () => {
  while (sessions.length > 0) {
    const id = sessions.pop();
    if (id) closeSession(id);
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

function ok<T>(res: { ok: boolean }): ToolSuccess<T> {
  if (!res.ok) throw new Error('期望成功，实际失败');
  return res as ToolSuccess<T>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await sleep(5);
  }
}

describe('轻量 unified diff · 行级 LCS', () => {
  it('相同内容为空 diff：hunks 与 patch 都为空', () => {
    const diff = diffLines('a\nb\n', 'a\nb\n');
    expect(diff.empty).toBe(true);
    expect(diff.hunks).toHaveLength(0);
    expect(diff.additions).toBe(0);
    expect(diff.deletions).toBe(0);
    expect(formatPatch('a.txt', diff)).toBe('--- a/a.txt\n+++ b/a.txt');
  });

  it('单行替换：一条删除 + 一条新增，hunk 头带正确行号范围', () => {
    const diff = diffLines('one\ntwo\nthree\n', 'one\nTWO\nthree\n', { context: 1 });
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
    expect(diff.hunks).toHaveLength(1);
    const hunk = diff.hunks[0];
    expect(hunk.header).toBe('@@ -1,3 +1,3 @@');
    expect(hunk.lines.map((line) => line.type)).toEqual(['context', 'del', 'add', 'context']);
    expect(hunk.lines[1].oldLine).toBe(2);
    expect(hunk.lines[1].newLine).toBeNull();
    expect(hunk.lines[2].oldLine).toBeNull();
    expect(hunk.lines[2].newLine).toBe(2);
  });

  it('新增文件（旧侧为空）：全部是 + 行，hunk 头旧侧从 0 起', () => {
    const diff = diffLines('', 'x\ny\n');
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(0);
    expect(diff.hunks[0].header).toBe('@@ -0,0 +1,2 @@');
    const patch = formatPatch('new.txt', diff, { create: true });
    expect(patch.split('\n')[0]).toBe('--- /dev/null');
    expect(patch).toContain('+x');
    expect(patch).toContain('+y');
  });

  it('两处相距很远的改动按 context 合并成两个 hunk', () => {
    const before = Array.from({ length: 40 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
    const after = before.replace('line 2\n', 'line two\n').replace('line 39\n', 'line thirty-nine\n');
    const diff = diffLines(before, after, { context: 2 });
    expect(diff.hunks).toHaveLength(2);
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(2);
    expect(diff.hunks[0].header.startsWith('@@ -1,4 +1,4 @@')).toBe(true);
  });

  it('默认上下文行数是 3；limitPatchLines 截断时给出总行数', () => {
    expect(DEFAULT_CONTEXT_LINES).toBe(3);
    const limited = limitPatchLines('a\nb\nc\nd', 2);
    expect(limited.truncated).toBe(true);
    expect(limited.text).toBe('a\nb');
    expect(limited.totalLines).toBe(4);
    const kept = limitPatchLines('a\nb', 2);
    expect(kept.truncated).toBe(false);
  });

  it('超大文件走前后缀退化分支也不会崩：仍然只报中间的真实改动', () => {
    const before = Array.from({ length: 2100 }, (_, i) => 'row-' + i).join('\n');
    const after = before.replace('row-1500', 'ROW-1500');
    const diff = diffLines(before, after, { context: 1 });
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
  });
});

describe('写盘预览 · edit / write 在 apply 前产出补丁', () => {
  it('edit 工具结果里带 patch / additions / deletions，text 里有补丁摘要', async () => {
    const root = await ws({ 'a.txt': 'line1\nline2\nline3\n' });
    const res = ok<{ patch: string; additions: number; deletions: number; replacements: number }>(
      await editTool.run({ path: 'a.txt', old_content: 'line2', new_content: 'LINE2' }, { root }),
    );
    expect(res.data.replacements).toBe(1);
    expect(res.data.additions).toBe(1);
    expect(res.data.deletions).toBe(1);
    expect(res.data.patch).toContain('--- a/a.txt');
    expect(res.data.patch).toContain('-line2');
    expect(res.data.patch).toContain('+LINE2');
    expect(res.text).toContain('[edit] a.txt');
    expect(res.text).toContain('+LINE2');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('line1\nLINE2\nline3\n');
  });

  it('write 工具结果里补丁旧侧是 /dev/null，全是新增行', async () => {
    const root = await ws({});
    const res = ok<{ patch: string; additions: number; created: boolean }>(
      await writeTool.run({ path: 'src/new.ts', content: 'export const x = 1;\n' }, { root }),
    );
    expect(res.data.created).toBe(true);
    expect(res.data.additions).toBe(1);
    expect(res.data.patch.split('\n')[0]).toBe('--- /dev/null');
    expect(res.data.patch).toContain('+export const x = 1;');
  });

  it('buildModifyPreview：预览看到的内容与落盘内容逐字一致', async () => {
    const root = await ws({ 'a.txt': 'x\r\ny\r\n' });
    const outcome = await buildModifyPreview(root, 'edit', {
      path: 'a.txt',
      old_content: 'x\ny',
      new_content: 'x\nz',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('unreachable');
    expect(outcome.preview.kind).toBe('update');
    expect(outcome.preview.eol).toBe('crlf');
    expect(outcome.preview.after).toBe('x\r\nz\r\n');

    await editTool.run({ path: 'a.txt', old_content: 'x\ny', new_content: 'x\nz' }, { root });
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe(outcome.preview.after);
  });

  it('预览失败不写盘：old_content 未命中 / 已存在 / 参数非法都返回稳定错误码', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });

    const missed = await buildModifyPreview(root, 'edit', { path: 'a.txt', old_content: 'nope', new_content: 'x' });
    expect(missed.ok).toBe(false);
    if (missed.ok) throw new Error('unreachable');
    expect(missed.code).toBe('EDIT_NO_MATCH');

    const exists = await buildModifyPreview(root, 'write', { path: 'a.txt', content: 'overwrite\n' });
    expect(exists.ok).toBe(false);
    if (exists.ok) throw new Error('unreachable');
    expect(exists.code).toBe('WRITE_EXISTS');

    const invalid = await buildModifyPreview(root, 'edit', { path: 'a.txt', old_content: '', new_content: 'x' });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error('unreachable');
    expect(invalid.code).toBe('INVALID_ARGS');

    const outside = await buildModifyPreview(root, 'write', { path: '../evil.txt', content: 'x' });
    expect(outside.ok).toBe(false);
    if (outside.ok) throw new Error('unreachable');
    expect(outside.code).toBe('PATH_OUTSIDE_WORKSPACE');

    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('hello\n');
  });

  it('planEdit / previewOfEdit 是纯计算：不改磁盘，超长内容会标记截断', async () => {
    const big = Array.from({ length: 900 }, (_, i) => 'row ' + i + ' padding padding').join('\n') + '\n';
    const root = await ws({ 'big.txt': big });
    const plan = await planEdit(root, {
      path: 'big.txt',
      old_content: 'row 1 padding padding\n',
      new_content: 'ROW 1 padding padding\n',
    });
    const preview: WritePreview = previewOfEdit(plan);
    expect(preview.linesBefore).toBe(900);
    expect(preview.additions).toBe(1);
    expect(preview.beforeTruncated).toBe(true);
    expect(preview.patchTruncated).toBe(false);
    // 纯计算：读完就结束，文件仍是原文。
    expect(await fs.readFile(path.join(root, 'big.txt'), 'utf8')).toBe(big);
  });
});

describe('落盘闸门 · 没有批准就不写盘', () => {
  it('edit 带 writeGate 且被拒绝：返回 APPROVAL_REJECTED，磁盘零改动，补丁照旧产出', async () => {
    const root = await ws({ 'a.txt': 'keep\n' });
    let seen: WritePreview | undefined;
    const ctx: ToolContext = {
      root,
      writeGate: {
        confirm: async ({ preview }) => {
          seen = preview;
          return { approved: false, note: '先别改' };
        },
      },
    };
    const res = await editTool.run({ path: 'a.txt', old_content: 'keep', new_content: 'KEEP' }, ctx);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('APPROVAL_REJECTED');
    expect(res.error.message).toContain('先别改');
    expect(seen?.additions).toBe(1);
    expect(seen?.path).toBe('a.txt');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('keep\n');
  });

  it('write 带 writeGate 且被拒绝：不留下任何文件（也不再 mkdir 空目录）', async () => {
    const root = await ws({});
    const res = await writeTool.run(
      { path: 'dir/new.txt', content: 'x\n' },
      { root, writeGate: { confirm: () => Promise.resolve({ approved: false }) } },
    );
    expect(res.ok).toBe(false);
    await expect(fs.access(path.join(root, 'dir'))).rejects.toThrow();
  });

  it('批准后才落盘：闸门里能拿到完整补丁，落盘内容等于预览的 after', async () => {
    const root = await ws({ 'a.txt': 'a\nb\nc\n' });
    let approved: WritePreview | undefined;
    const res = ok<{ patch: string }>(
      await editTool.run(
        { path: 'a.txt', old_content: 'b', new_content: 'B' },
        {
          root,
          writeGate: {
            confirm: ({ preview }) => {
              approved = preview;
              return Promise.resolve({ approved: true });
            },
          },
        },
      ),
    );
    expect(approved?.after).toBe('a\nB\nc\n');
    expect(res.data.patch).toBe(approved?.patch);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('a\nB\nc\n');
  });

  it('审批闸门包装：write 的待批记录带统一 diff 预览，拒绝后磁盘零改动', async () => {
    const root = await ws({});
    const gate = createApprovalGate();
    const tool = defaultTools.find((item) => item.name === 'write');
    if (!tool) throw new Error('缺少 write 工具');
    const wrapped = wrapToolWithApproval(tool, gate, { sessionId: 's1', turn: () => 1 });

    const running = wrapped.run({ path: 'a.txt', content: 'hi\n' }, { root });
    await waitFor(() => gate.listPending().length === 1);
    const record = gate.listPending()[0];
    expect(record.preview?.path).toBe('a.txt');
    expect(record.preview?.kind).toBe('create');
    expect(record.preview?.patch).toContain('+hi');
    expect(record.impact).toContain('新建 a.txt');
    expect(record.title).toContain('a.txt');

    gate.resolve(record.id, 'reject', '不要这个文件');
    const res = await running;
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('APPROVAL_REJECTED');
    await expect(fs.access(path.join(root, 'a.txt'))).rejects.toThrow();
  });

  it('预览都成立不了（old_content 未命中）时不挂审批，直接返回 EDIT_NO_MATCH', async () => {
    const root = await ws({ 'a.txt': 'hello\n' });
    const gate = createApprovalGate();
    const tool = defaultTools.find((item) => item.name === 'edit');
    if (!tool) throw new Error('缺少 edit 工具');
    const wrapped = wrapToolWithApproval(tool, gate, { sessionId: 's1', turn: () => 1 });

    const res = await wrapped.run({ path: 'a.txt', old_content: 'nope', new_content: 'x' }, { root });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('unreachable');
    expect(res.error.code).toBe('EDIT_NO_MATCH');
    expect(gate.listPending()).toHaveLength(0);
    expect(gate.listHistory()).toHaveLength(0);
  });

  it('bash 不产出补丁：审批记录里没有 preview（不伪造 diff）', async () => {
    const root = await ws({});
    const gate = createApprovalGate();
    const tool = defaultTools.find((item) => item.name === 'bash');
    if (!tool) throw new Error('缺少 bash 工具');
    const wrapped = wrapToolWithApproval(tool, gate, { sessionId: 's1', turn: () => 1 });

    const running = wrapped.run({ command: 'echo hi' }, { root });
    await waitFor(() => gate.listPending().length === 1);
    const record = gate.listPending()[0];
    expect(record.preview).toBeUndefined();
    gate.resolve(record.id, 'approve');
    await running;
  });

  it('宿主链路：批准后写盘、拒绝后不写盘，审批记录里能读到补丁', async () => {
    const root = await ws({ 'a.txt': 'old\n' });
    const gate = createApprovalGate();
    const id = createAgentSession({
      root,
      approval: gate,
      createProvider: () =>
        new ScriptedProvider([
          { toolCalls: [callTool('edit', { path: 'a.txt', old_content: 'old', new_content: 'new' })] },
          { toolCalls: [], done: true, content: '完成' },
        ]),
    });
    sessions.push(id);

    const running = runTask(id, '把 old 改成 new');
    await waitFor(() => listApprovals(id).pending.length === 1);
    const pending = listApprovals(id).pending[0];
    expect(pending.preview?.additions).toBe(1);
    expect(pending.preview?.path).toBe('a.txt');
    resolveApproval(id, pending.id, 'approve');
    const result = await running;

    expect(result.status).toBe('completed');
    expect(result.steps[0].result.ok).toBe(true);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('new\n');
  });
});
