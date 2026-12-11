/**
 * 补丁行的纯逻辑：把后端统一 diff 文本切成可着色的行，并给出统计文案。
 *
 * 单独的 .ts 文件（不含 JSX）是为了让测试能直接按值断言：
 * 组件只负责渲染，行分类规则在这里可以被逐条验证。
 */

/** 与后端 WritePreview 同构的预览形状：前端只渲染，不推导。 */
export interface WriteDiffPreview {
  tool: 'write' | 'edit';
  kind: 'create' | 'update';
  path: string;
  before: string;
  beforeTruncated: boolean;
  after: string;
  afterTruncated: boolean;
  patch: string;
  patchTruncated: boolean;
  patchLines: number;
  additions: number;
  deletions: number;
  hunks: number;
  linesBefore: number;
  linesAfter: number;
  eol: 'lf' | 'crlf';
  summary: string;
}

export type DiffRowKind = 'file' | 'hunk' | 'add' | 'del' | 'context';

export interface DiffRow {
  kind: DiffRowKind;
  /** 原始行文本（含 + / - / 空格前缀），保证展示与补丁逐字一致。 */
  text: string;
  /** 行号标签：新增行是补丁里的新行号，删除行是旧行号，hunk 头显示 @@。 */
  label: string;
}

/** 把统一 diff 文本切成可着色的行；空 patch 返回空数组（新建空文件时是合法情况）。 */
export function parsePatchRows(patch: string): DiffRow[] {
  if (patch === '') return [];
  return patch.split('\n').map((text) => {
    if (text.startsWith('--- ') || text.startsWith('+++ ')) {
      return { kind: 'file' as const, text, label: '文件' };
    }
    if (text.startsWith('@@')) {
      return { kind: 'hunk' as const, text, label: '@@' };
    }
    if (text.startsWith('+')) return { kind: 'add' as const, text, label: '+' };
    if (text.startsWith('-')) return { kind: 'del' as const, text, label: '-' };
    return { kind: 'context' as const, text, label: ' ' };
  });
}

/** 一句话统计：+N / -M，再补行数与 hunk 数，便于卡片标题直接展示。 */
export function diffStat(preview: WriteDiffPreview): string {
  const changed = '+' + preview.additions + ' / -' + preview.deletions;
  const lines = preview.linesBefore + ' → ' + preview.linesAfter + ' 行';
  return changed + '；' + lines + '；' + preview.hunks + ' 处改动';
}
