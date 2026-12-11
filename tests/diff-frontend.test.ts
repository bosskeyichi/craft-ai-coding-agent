import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffStat, parsePatchRows } from '../frontend/src/components/ide/diffRows';
import type { WriteDiffPreview } from '../frontend/src/components/ide/diffRows';
import { approvalPreviewHint, toApprovalQueue, toPendingApproval } from '../frontend/src/components/ide/approvalQueue';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, '..', 'frontend');

function readFrontend(relative: string): string {
  return fs.readFileSync(path.join(FRONTEND, relative), 'utf8');
}

function preview(patch: string, overrides: Partial<WriteDiffPreview> = {}): WriteDiffPreview {
  return {
    tool: 'edit',
    kind: 'update',
    path: 'src/a.ts',
    before: 'a\n',
    beforeTruncated: false,
    after: 'b\n',
    afterTruncated: false,
    patch,
    patchTruncated: false,
    patchLines: patch === '' ? 0 : patch.split('\n').length,
    additions: 1,
    deletions: 1,
    hunks: 1,
    linesBefore: 1,
    linesAfter: 1,
    eol: 'lf',
    summary: '修改 src/a.ts：+1 / -1 行',
    ...overrides,
  };
}

describe('补丁行分类 · DiffPanel 的纯逻辑', () => {
  it('文件头 / hunk 头 / 新增 / 删除 / 上下文各归各的类，文本逐字保留', () => {
    const rows = parsePatchRows(
      ['--- a/a.ts', '+++ b/a.ts', '@@ -1,3 +1,3 @@', ' keep', '-old', '+new', ' tail'].join('\n'),
    );
    expect(rows.map((row) => row.kind)).toEqual(['file', 'file', 'hunk', 'context', 'del', 'add', 'context']);
    expect(rows[0].text).toBe('--- a/a.ts');
    expect(rows[4].text).toBe('-old');
    expect(rows[5].text).toBe('+new');
  });

  it('新建文件：旧侧 /dev/null 与全新增行都归对类', () => {
    const rows = parsePatchRows(['--- /dev/null', '+++ b/new.ts', '@@ -0,0 +1,2 @@', '+x', '+y'].join('\n'));
    expect(rows[0].text).toBe('--- /dev/null');
    expect(rows.filter((row) => row.kind === 'add')).toHaveLength(2);
  });

  it('空补丁返回空数组（内容没变化时不是错误）', () => {
    expect(parsePatchRows('')).toEqual([]);
  });

  it('统计文案带 +/- 与行数变化、hunk 数', () => {
    expect(diffStat(preview('--- a/a.ts\n+++ b/a.ts'))).toBe('+1 / -1；1 → 1 行；1 处改动');
    expect(diffStat(preview('', { additions: 3, deletions: 0, hunks: 1, linesBefore: 0, linesAfter: 3, kind: 'create' }))).toBe(
      '+3 / -0；0 → 3 行；1 处改动',
    );
  });
});

describe('DiffPanel · 落盘前预览的组件契约', () => {
  it('组件渲染补丁行并按类型着色，带路径、摘要与确认/拒绝按钮', () => {
    const source = readFrontend('src/components/ide/DiffPanel.tsx');
    expect(source).toContain('parsePatchRows');
    expect(source).toContain('ide-diff-row');
    expect(source).toContain('确认落盘');
    expect(source).toContain('拒绝');
    expect(source).toContain("import './diff.css'");
    expect(source).toContain('onConfirm');
    expect(source).toContain('onReject');
  });

  it('补丁过长时提示还有多少行未展开，后端截断时也不假装完整', () => {
    const source = readFrontend('src/components/ide/DiffPanel.tsx');
    expect(source).toContain('还有 {hidden} 行未展开');
    expect(source).toContain('patchTruncated');
    expect(source).toContain('maxRows');
  });

  it('样式文件被组件 import，且不使用渐变/发光/阴影（守卫同源）', () => {
    const css = readFrontend('src/components/ide/diff.css');
    expect(css).toContain('.ide-diff-row.add');
    expect(css).toContain('.ide-diff-row.del');
    expect(css).not.toContain('box-shadow');
    expect(css).not.toContain('gradient');
  });
});

describe('后端审批记录 → 审批卡 · 适配层', () => {
  it('预览原样带到卡片里，kind 按 tool 归一', () => {
    const card = toPendingApproval({
      id: 'approval-1',
      tool: 'edit',
      kind: 'edit',
      title: '修改 a.ts',
      target: 'a.ts',
      impact: '修改 a.ts：+1 / -1 行',
      preview: preview(['--- a/a.ts', '+++ b/a.ts'].join(String.fromCharCode(10))),
    });
    expect(card.id).toBe('approval-1');
    expect(card.kind).toBe('edit');
    expect(card.target).toBe('a.ts');
    expect(card.preview?.additions).toBe(1);
    expect(card.title).toContain('a.ts');
  });

  it('bash 没有补丁：卡片 preview 缺省，提示语说明不是文件改动', () => {
    const record = { id: 'approval-2', tool: 'bash', kind: 'bash', title: '执行命令', target: 'npm run verify' };
    const card = toPendingApproval(record);
    expect(card.kind).toBe('bash');
    expect(card.preview).toBeUndefined();
    expect(approvalPreviewHint(record)).toContain('不是文件改动');
  });

  it('整条队列顺序原样保留，队首仍是卡住 agent 的那条', () => {
    const queue = toApprovalQueue([
      { id: 'a', tool: 'write', kind: 'write', title: '新建 a.txt' },
      { id: 'b', tool: 'bash', kind: 'bash', title: '执行命令' },
    ]);
    expect(queue.map((item) => item.id)).toEqual(['a', 'b']);
    expect(queue[0].kind).toBe('write');
  });

  it('有补丁时提示语带文件与增删行数', () => {
    expect(
      approvalPreviewHint({
        id: 'a',
        tool: 'edit',
        kind: 'edit',
        title: '修改',
        preview: preview(['--- a/a.ts', '+++ b/a.ts'].join(String.fromCharCode(10))),
      }),
    ).toBe('src/a.ts：+1 / -1 行');
  });
});

describe('审批卡 · 补丁预览已接线到 StepApproval', () => {
  it('PendingApproval 带 preview，卡片内嵌 DiffPanel 展示补丁', () => {
    const source = readFrontend('src/components/ide/StepApproval.tsx');
    expect(source).toContain("import { DiffPanel } from './DiffPanel'");
    expect(source).toContain("from './approvalQueue'");
    expect(source).toContain('<DiffPanel preview={head.preview}');
    // 队列里也给出 +/- 行数，不必逐条点开才知道改了多少。
    expect(source).toContain('item.preview.additions');
  });

  it('ide 层统一出口导出 DiffPanel 与补丁行工具，App 侧只从 barrel 取', () => {
    const barrel = readFrontend('src/components/ide/index.ts');
    expect(barrel).toContain("export { DiffPanel } from './DiffPanel'");
    expect(barrel).toContain("export { diffStat, parsePatchRows } from './diffRows'");
    expect(barrel).toContain("export { approvalPreviewHint, toApprovalQueue, toPendingApproval } from './approvalQueue'");
    expect(barrel).toContain('WriteDiffPreview');
    // 卡片模型定义在纯 .ts 层：preview 字段与后端 WritePreview 同构。
    const model = readFrontend('src/components/ide/approvalQueue.ts');
    expect(model).toContain('preview?: WriteDiffPreview');
    expect(model).toContain('export interface PendingApproval');
  });
});
