import { describe, expect, it } from 'vitest';
import {
  SemanticClient,
  TreeSitterSemanticProvider,
  crossFileDefinition,
  defaultSemanticProvider,
  fromFileUri,
  identifierAt,
  toFileUri,
  workspaceDefinitions,
} from '../backend/src/lsp/index';
import { buildContextIndex } from '../backend/src/context/indexer';
import { makeWorkspace, cleanup } from './helpers';

const SOURCE = [
  'export interface User {',
  '  id: string;',
  '}',
  '',
  'export class UserRepository {',
  '  private cache = new Map<string, User>();',
  '',
  '  async findById(id: string): Promise<User | null> {',
  '    return this.cache.get(id) ?? null;',
  '  }',
  '}',
  '',
  'export function formatUserName(user: User): string {',
  '  return user.name.trim();',
  '}',
  '',
  'const repo = new UserRepository();',
  'repo.findById("a");',
  '',
].join('\n');

describe('LSP 语义 · 文件内', () => {
  it('documentSymbols 给出 LSP 形状的符号（range / selectionRange / kind）', async () => {
    const result = await defaultSemanticProvider.documentSymbols('file:///w/src/user.ts', SOURCE);
    expect(result.level).toBe('syntax');
    expect(result.provider).toBe('tree-sitter');
    const names = result.symbols.map((symbol) => symbol.name);
    expect(names).toContain('User');
    expect(names).toContain('UserRepository');
    expect(names).toContain('findById');
    expect(names).toContain('formatUserName');

    const findById = result.symbols.find((symbol) => symbol.name === 'findById')!;
    expect(findById.kind).toBe(6);
    expect(findById.kindLabel).toBe('Method');
    expect(findById.range.start.line).toBe(7);
    expect(findById.selectionRange.start.line).toBe(7);
    expect(findById.detail).toContain('findById');
  });

  it('definition 按位置找到声明，坐标是 0-based LSP 口径', async () => {
    const uri = 'file:///w/src/user.ts';
    const lines0 = SOURCE.split('\n');
    const targetLine = lines0.findIndex((line) => line.includes('repo.findById'));
    const character = lines0[targetLine].indexOf('findById');
    const result = await defaultSemanticProvider.definition(uri, SOURCE, { line: targetLine, character });
    expect(result.symbol).toBe('findById');
    expect(result.locations).toHaveLength(1);
    expect(result.locations[0].range.start.line).toBe(7);
    expect(result.locations[0].uri).toContain('user.ts');
  });

  it('references 找出全部出现位置，并可排除声明行', async () => {
    const uri = 'file:///w/src/user.ts';
    const position = { line: 7, character: 9 };
    const all = await defaultSemanticProvider.references(uri, SOURCE, position);
    expect(all.symbol).toBe('findById');
    expect(all.locations.length).toBeGreaterThanOrEqual(2);
    expect(all.truncated).toBe(false);

    const withoutDeclaration = await defaultSemanticProvider.references(uri, SOURCE, position, { includeDeclaration: false });
    expect(withoutDeclaration.locations.length).toBeLessThan(all.locations.length);
  });

  it('references 的 limit 生效并置 truncated', async () => {
    const uri = 'file:///w/src/user.ts';
    const result = await defaultSemanticProvider.references(uri, SOURCE, { line: 7, character: 9 }, { limit: 1 });
    expect(result.locations).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it('hover 给出签名与定义位置，并标注语法级语义', async () => {
    const hover = await defaultSemanticProvider.hover('file:///w/src/user.ts', SOURCE, { line: 7, character: 9 });
    expect(hover).not.toBeNull();
    expect(hover?.symbol).toBe('findById');
    expect(hover?.contents).toContain('findById');
    expect(hover?.contents).toContain('语法级语义');
    expect(hover?.level).toBe('syntax');
  });

  it('位置落在空白处时返回 null / 空结果，而不是瞎猜', async () => {
    const hover = await defaultSemanticProvider.hover('file:///w/src/user.ts', SOURCE, { line: 3, character: 0 });
    expect(hover).toBeNull();
    const def = await defaultSemanticProvider.definition('file:///w/src/user.ts', SOURCE, { line: 99, character: 0 });
    expect(def.locations).toEqual([]);
    expect(identifierAt('const a = 1;', 0, 2)).toBe('const');
    // 光标正好落在词尾（紧跟其后）时归属左侧词，与编辑器 hover 行为一致。
    expect(identifierAt('const a = 1;', 0, 5)).toBe('const');
    expect(identifierAt('const a = 1;', 0, 6)).toBe('a');
    expect(identifierAt('', 0, 0)).toBeNull();
  });

  it('不支持的语言返回空符号表（不报错）', async () => {
    const result = await defaultSemanticProvider.documentSymbols('file:///w/notes.md', '# hi\n');
    expect(result.symbols).toEqual([]);
  });
});

describe('LSP 语义 · 工作区级', () => {
  it('workspaceDefinitions 跨文件找到同名声明', async () => {
    const root = await makeWorkspace({
      'src/user.ts': SOURCE,
      'src/other.ts': 'export function formatUserName(x: string) {\n  return x;\n}\n',
    });
    try {
      const index = await buildContextIndex({ root });
      const hits = workspaceDefinitions(index, 'formatUserName');
      expect(hits.length).toBe(2);
      expect(hits.map((hit) => hit.path).sort()).toEqual(['src/other.ts', 'src/user.ts']);
      const def = crossFileDefinition(index, 'formatUserName');
      expect(def.locations.length).toBe(2);
      expect(def.provider).toBe('workspace-index');
      expect(def.locations.every((location) => location.uri.startsWith('file://'))).toBe(true);
      expect(workspaceDefinitions(index, '   ')).toEqual([]);
    } finally {
      await cleanup(root);
    }
  });

  it('SemanticClient 可替换 provider（真 LSP 接入点）', async () => {
    const stub = {
      name: 'stub-lsp',
      level: 'type-aware' as const,
      documentSymbols: async () => ({ symbols: [], level: 'type-aware' as const, provider: 'stub-lsp' }),
      definition: async (uri: string) => ({
        locations: [{ uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }],
        symbol: 'x',
        level: 'type-aware' as const,
        provider: 'stub-lsp',
      }),
      references: async () => ({ locations: [], symbol: '', level: 'type-aware' as const, provider: 'stub-lsp', truncated: false }),
      hover: async () => null,
    };
    const client = new SemanticClient(stub);
    expect(client.providerName).toBe('stub-lsp');
    expect(client.level).toBe('type-aware');
    const def = await client.definition('file:///a.ts', 'const x = 1;', { line: 0, character: 6 });
    expect(def.locations).toHaveLength(1);
    expect(new SemanticClient().level).toBe('syntax');
  });

  it('file URI 双向转换在 Windows 盘符下也成立', () => {
    const uri = toFileUri('D:/repo/src/a b.ts');
    expect(uri.startsWith('file:///')).toBe(true);
    expect(uri).toContain('a%20b.ts');
    expect(fromFileUri('file:///D:/repo/src/a.ts')).toBe('D:/repo/src/a.ts');
    expect(fromFileUri('file:///usr/local/a.ts')).toBe('/usr/local/a.ts');
    expect(new TreeSitterSemanticProvider().name).toBe('tree-sitter');
  });
});
