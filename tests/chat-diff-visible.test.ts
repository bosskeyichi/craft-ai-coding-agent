import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrastRatio, readToken } from '../frontend/src/lib/contrast';
import {
  changeSummaryLabel,
  collectRunDiff,
  fileChangeOf,
  runDiffLabel,
  runDiffTotals,
  shortenPath,
} from '../frontend/src/lib/diffSummary';
import type { ChatMessage } from '../frontend/src/lib/chat';
import type { TraceStepResult } from '../frontend/src/lib/trace';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, '..', 'frontend');

function read(relative: string): string {
  return fs.readFileSync(path.join(FRONTEND, relative), 'utf8');
}

/** 后端 edit 成功时的 result.data 形状（backend/src/tools/edit.ts:80-95）。 */
function editData(overrides: Record<string, unknown> = {}): TraceStepResult {
  return {
    ok: true,
    data: {
      path: 'src/a.txt',
      replacements: 1,
      eol: 'lf',
      lines_before: 3,
      lines_after: 3,
      additions: 1,
      deletions: 1,
      hunks: 1,
      patch: ['--- a/src/a.txt', '+++ b/src/a.txt', '@@ -1,3 +1,3 @@', ' keep', '-old', '+new', ' tail'].join('\n'),
      patch_truncated: false,
      ...overrides,
    },
    text: '[edit] src/a.txt 替换 1 处',
  };
}

/** 后端 write 成功时的 result.data 形状（backend/src/tools/write.ts:73-86）。 */
function writeData(overrides: Record<string, unknown> = {}): TraceStepResult {
  return {
    ok: true,
    data: {
      path: 'src/new.ts',
      bytes: 12,
      lines: 2,
      created: true,
      additions: 2,
      deletions: 0,
      hunks: 1,
      patch: ['--- /dev/null', '+++ b/src/new.ts', '@@ -0,0 +1,2 @@', '+x', '+y'].join('\n'),
      patch_truncated: false,
      ...overrides,
    },
    text: '[write] 已创建 src/new.ts',
  };
}

function toolMessage(name: string, result: TraceStepResult, at = '2026-12-04T09:05:07.000Z'): ChatMessage {
  return {
    role: 'tool',
    id: name + '-' + at,
    name,
    args: {},
    status: result.ok ? 'ok' : 'failed',
    step: { index: 0, seq: 0, at, stage: 'modify', tool: name, args: {}, result },
  };
}

describe('工具卡改动摘要 · 纯函数', () => {
  it('edit 成功：折叠态摘要就是「文件名 +N -M」', () => {
    const change = fileChangeOf('edit', editData());
    expect(change).not.toBeNull();
    expect(change?.path).toBe('src/a.txt');
    expect(change?.additions).toBe(1);
    expect(change?.deletions).toBe(1);
    expect(changeSummaryLabel(change as NonNullable<typeof change>)).toBe('src/a.txt +1 -1');
  });

  it('write 成功：deletions 为 0 也照实显示，不省略减号', () => {
    const change = fileChangeOf('write', writeData());
    expect(changeSummaryLabel(change as NonNullable<typeof change>)).toBe('src/new.ts +2 -0');
  });

  it('其它工具一律不产出摘要：read / bash / grep / edit 失败都不行', () => {
    expect(fileChangeOf('read', editData())).toBeNull();
    expect(fileChangeOf('bash', editData())).toBeNull();
    expect(fileChangeOf('grep', editData())).toBeNull();
    const failed: TraceStepResult = { ok: false, error: { code: 'APPROVAL_REJECTED', message: '人审未通过' } };
    expect(fileChangeOf('edit', failed)).toBeNull();
    expect(fileChangeOf('edit', undefined)).toBeNull();
  });

  it('形状不对时不伪造摘要：缺 path、行数非数字、负数都返回 null', () => {
    expect(fileChangeOf('edit', editData({ path: '' }))).toBeNull();
    expect(fileChangeOf('edit', editData({ additions: '3' }))).toBeNull();
    expect(fileChangeOf('edit', editData({ deletions: -1 }))).toBeNull();
    expect(fileChangeOf('edit', { ok: true, data: null })).toBeNull();
  });

  it('路径过长按尾部截断，行数前缀保持可见', () => {
    const long = 'deeply/nested/directory/that/keeps/going/until/it/overflows/a.txt';
    expect(shortenPath(long, 12)).toBe('…' + long.slice(-11));
    expect(shortenPath('a.txt', 12)).toBe('a.txt');
    const label = changeSummaryLabel({ path: long, additions: 3, deletions: 2, patch: '', tool: 'edit' }, 12);
    expect(label.endsWith(' +3 -2')).toBe(true);
    expect(label.startsWith('…')).toBe(true);
  });
});

describe('本轮改动汇总 · 多文件聚合', () => {
  it('只聚合本轮（最后一次提问之后）的改动，历史任务的改动不串进来', () => {
    const messages: ChatMessage[] = [
      { role: 'user', text: '上一轮任务' },
      toolMessage('edit', editData({ path: 'old.txt' }), '2026-12-04T09:00:00.000Z'),
      { role: 'user', text: '这一轮任务' },
      toolMessage('write', writeData(), '2026-12-04T09:05:07.000Z'),
      toolMessage('edit', editData({ path: 'src/b.ts', additions: 2, deletions: 0 }), '2026-12-04T09:05:08.000Z'),
    ];
    const files = collectRunDiff(messages);
    expect(files.map((file) => file.path)).toEqual(['src/new.ts', 'src/b.ts']);
    expect(files.map((file) => file.tool)).toEqual(['write', 'edit']);
  });

  it('同一文件改多次合并成一行，行数累加、补丁取最近一次、顺序按首次出现', () => {
    const first = editData({ path: 'src/a.txt', additions: 1, deletions: 1, patch: '--- a\n+++ b\n-a\n+b' });
    const second = editData({ path: 'src/a.txt', additions: 4, deletions: 2, patch: '--- a\n+++ b\n-cc\n+dd' });
    const other = editData({ path: 'src/z.ts', additions: 1, deletions: 0, patch: '' });
    const files = collectRunDiff([
      { role: 'user', text: '改两个文件' },
      toolMessage('edit', first, '2026-12-04T09:05:07.000Z'),
      toolMessage('edit', other, '2026-12-04T09:05:08.000Z'),
      toolMessage('edit', second, '2026-12-04T09:05:09.000Z'),
    ]);
    expect(files.map((file) => file.path)).toEqual(['src/a.txt', 'src/z.ts']);
    expect(files[0].additions).toBe(5);
    expect(files[0].deletions).toBe(3);
    expect(files[0].edits).toBe(2);
    expect(files[0].patch).toBe('--- a\n+++ b\n-cc\n+dd');
    expect(runDiffLabel(files[0])).toBe('src/a.txt +5 -3 ×2');
    expect(runDiffTotals(files)).toBe('2 个文件，+6 / -3 行');
  });

  it('没有落盘改动时返回空数组：空列表、纯只读工具、失败步骤都不产出汇总', () => {
    expect(collectRunDiff([])).toEqual([]);
    expect(
      collectRunDiff([
        { role: 'user', text: '只读任务' },
        toolMessage('read', { ok: true, data: { path: 'a.txt' }, text: 'a' }),
        toolMessage('bash', { ok: true, data: { exit_code: 0 }, text: 'ok' }),
      ]),
    ).toEqual([]);
    expect(
      collectRunDiff([
        { role: 'user', text: '被拒绝的改动' },
        toolMessage('edit', { ok: false, error: { code: 'APPROVAL_REJECTED', message: '人选拒绝' } }),
      ]),
    ).toEqual([]);
  });
});

describe('工具卡改动可见性 · 组件接线', () => {
  const panel = read('src/components/ChatPanel.tsx');

  it('折叠态 summary 行渲染摘要：文件名与 +N -M 在 details 外就可见', () => {
    expect(panel).toContain("import { changeSummaryLabel, collectRunDiff, fileChangeOf, runDiffLabel, runDiffTotals } from '../lib/diffSummary'");
    expect(panel).toContain('const change = fileChangeOf(message.name, message.step?.result);');
    expect(panel).toContain('{changeSummaryLabel(change)}');
    // 摘要落在 <summary> 里（不展开也看得到），完整路径放 title 属性。
    const summaryBlock = panel.slice(panel.indexOf('<summary>'), panel.indexOf('</summary>'));
    expect(summaryBlock).toContain('chat-tool-change');
    expect(summaryBlock).toContain("title={change.path + '  +' + change.additions + ' -' + change.deletions}");
  });

  it('展开后按 unified diff 渲染补丁，行分类复用 ide/diffRows', () => {
    expect(panel).toContain("import { parsePatchRows } from './ide/diffRows';");
    expect(panel).toContain('<ChatPatchRows patch={change.patch} maxRows={CHAT_PATCH_ROWS} />');
    expect(panel).toContain('rows.slice(0, maxRows)');
    expect(panel).toContain('还有 {rows.length - shown.length} 行未展开');
  });

  it('本轮改动汇总挂在消息列表里，无改动时不渲染不占位', () => {
    expect(panel).toContain('<RunDiffSummary messages={messages} />');
    const runDiff = panel.slice(panel.indexOf('function RunDiffSummary'), panel.indexOf('/** 消息列表'));
    // 提前返回 null 就是「无改动不渲染」，不是渲染一个空壳。
    expect(runDiff).toContain('if (files.length === 0) return null;');
    expect(runDiff).toContain('className="chat-run-diff"');
    expect(runDiff).toContain('{runDiffTotals(files)}');
    expect(runDiff).toContain('{runDiffLabel(file)}');
    expect(runDiff).toContain('<ChatPatchRows patch={file.patch} maxRows={CHAT_PATCH_ROWS} />');
  });
});

describe('改动可见性 · 样式复用既有令牌与样式族', () => {
  const css = read('src/styles/chat.css');
  const TOKENS = read('src/styles/tokens.css');

  it('摘要 / 补丁 / 汇总用的都是既有类名族与既有令牌，不新造视觉语言', () => {
    for (const cls of ['.chat-tool-change', '.chat-tool-diff', '.chat-run-diff', '.chat-run-diff-path']) {
      expect(css, cls).toContain(cls);
    }
    // 只用既有令牌：代码底、语义色、间距、圆角，没有字面色值与新字号。
    expect(css).toContain('background: var(--surface-code)');
    expect(css).toContain('.chat-tool-diff-row.add .chat-tool-diff-text { color: var(--ok); }');
    expect(css).toContain('.chat-tool-diff-row.del .chat-tool-diff-text { color: var(--danger); }');
    const block = css.slice(css.indexOf('.chat-tool-change {'), css.indexOf('.chat-run-diff {'));
    expect(block).not.toMatch(/#[0-9a-f]{3,6}/i);
    expect(block).not.toMatch(/font-size:\s*\d+px/);
  });

  it('窄屏摘要可截断不换行：路径 ellipsis + nowrap，行数前缀不掉行', () => {
    const block = css.slice(css.indexOf('.chat-tool-change {'), css.indexOf('.chat-tool-diff {'));
    expect(block).toContain('text-overflow: ellipsis');
    expect(block).toContain('white-space: nowrap');
    expect(block).toContain('min-width: 0');
    const narrow = css.slice(css.indexOf('@media (max-width: 900px)'));
    expect(narrow).toContain('.chat-tool-change { max-width: 12ch; }');
  });

  it('增删行配色在代码底上仍达 AA：--ok / --danger 对比度 ≥ 4.5（深色与浅色两档）', () => {
    for (const theme of ['dark', 'light'] as const) {
      const bg = readToken(TOKENS, '--surface-code', theme);
      for (const token of ['--ok', '--danger'] as const) {
        const ratio = contrastRatio(readToken(TOKENS, token, theme), bg);
        expect(ratio, theme + ' ' + token + ' / --surface-code = ' + ratio).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
