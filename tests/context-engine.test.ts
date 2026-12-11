import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { chunkSource, detectLanguage, isIndexableSource } from '../backend/src/context/syntax';
import {
  collectSourceFiles,
  scoreLine,
  searchKeywords,
  tokenizeQuery,
} from '../backend/src/context/keyword';
import {
  HashingEmbedder,
  charNgrams,
  cosine,
  defaultEmbedder,
  embeddingTokens,
  normalize,
} from '../backend/src/context/embedding';
import {
  buildContextIndex,
  formatHybridHits,
  hybridSearch,
  rrfScore,
  chunkEmbeddingText,
} from '../backend/src/context/indexer';
import { clearContextCache, ensureContextIndex, searchContext } from '../backend/src/context/index';

const roots: string[] = [];

async function ws(files: Record<string, string>): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

afterEach(async () => {
  clearContextCache();
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

const TS_SOURCE = [
  'export interface User {',
  '  id: string;',
  '  name: string;',
  '}',
  '',
  'export class UserRepository {',
  '  private cache = new Map<string, User>();',
  '',
  '  async findById(id: string): Promise<User | null> {',
  '    return this.cache.get(id) ?? null;',
  '  }',
  '',
  '  save(user: User): void {',
  '    this.cache.set(user.id, user);',
  '  }',
  '}',
  '',
  'export function formatUserName(user: User): string {',
  '  return user.name.trim();',
  '}',
  '',
  'export const DEFAULT_TIMEOUT_MS = 3000;',
  '',
].join('\n');

describe('语法级切分 · tree-sitter', () => {
  it('把 TS 切成 interface / class / method / function 四类块，并给出真实行号', async () => {
    const result = await chunkSource(TS_SOURCE, { path: 'src/user.ts' });
    expect(result.engine).toBe('tree-sitter');
    expect(result.parseErrors).toBe(0);
    const kinds = result.chunks.map((chunk) => chunk.kind);
    expect(kinds).toContain('interface');
    expect(kinds).toContain('class');
    expect(kinds).toContain('method');
    expect(kinds).toContain('function');

    const findById = result.chunks.find((chunk) => chunk.name === 'findById');
    expect(findById).toBeDefined();
    expect(findById?.kind).toBe('method');
    expect(findById?.startLine).toBe(9);
    expect(findById?.endLine).toBe(11);
    expect(findById?.signature).toContain('findById');
    expect(findById?.text).toContain('this.cache.get(id)');
  });

  it('容器块只保留声明头，成员单独成块，避免重复计入检索', async () => {
    const result = await chunkSource(TS_SOURCE, { path: 'src/user.ts' });
    const repo = result.chunks.find((chunk) => chunk.name === 'UserRepository');
    expect(repo?.kind).toBe('class');
    expect(repo?.members).toBeGreaterThanOrEqual(2);
    expect(repo?.text).toContain('已分别切块');
    expect(repo?.text).not.toContain('this.cache.get(id)');
  });

  it('Python / Go / JavaScript 也能走 AST（多语言不是摆设）', async () => {
    const python = await chunkSource('def add(a, b):\n    return a + b\n\nclass Calc:\n    def mul(self, a, b):\n        return a * b\n', { path: 'a.py' });
    expect(python.engine).toBe('tree-sitter');
    expect(python.chunks.map((chunk) => chunk.name)).toContain('add');

    const go = await chunkSource('package main\n\nfunc Add(a int, b int) int {\n\treturn a + b\n}\n', { path: 'a.go' });
    expect(go.engine).toBe('tree-sitter');
    expect(go.chunks.map((chunk) => chunk.name)).toContain('Add');

    const js = await chunkSource('function greet(name) {\n  return name;\n}\nconst twice = (n) => n * 2;\n', { path: 'a.js' });
    expect(js.engine).toBe('tree-sitter');
    expect(js.chunks.map((chunk) => chunk.name)).toContain('greet');
  });

  it('未知扩展名如实回落为 fallback，不冒充语法级切分', async () => {
    const result = await chunkSource('alpha beta gamma\ndelta epsilon\n', { path: 'query.unknownlang' });
    expect(result.engine).toBe('fallback');
    expect(result.chunks.length).toBeGreaterThan(0);
  });

  it('扩展名推断与可索引判定', () => {
    expect(detectLanguage('a/b/c.ts')).toBe('typescript');
    expect(detectLanguage('a/b/c.tsx')).toBe('tsx');
    expect(detectLanguage('a/b/c.py')).toBe('python');
    expect(detectLanguage('a/b/c.md')).toBeNull();
    expect(isIndexableSource('x.go')).toBe(true);
    expect(isIndexableSource('x.txt')).toBe(false);
  });

  it('超长块被截断但保留真实起止行', async () => {
    const body = Array.from({ length: 40 }, (_, index) => '  const v' + index + ' = ' + index + ';').join('\n');
    const source = 'export function big() {\n' + body + '\n}\n';
    const result = await chunkSource(source, { path: 'big.ts', maxChunkLines: 10 });
    const big = result.chunks.find((chunk) => chunk.name === 'big');
    expect(big?.truncated).toBe(true);
    expect(big?.endLine).toBe(42);
    expect((big?.text ?? '').split('\n').length).toBeLessThanOrEqual(10);
  });
});

describe('关键词层 · ripgrep + 内置兜底', () => {
  it('tokenizeQuery 切出英文词、驼峰子词与中文二元组', () => {
    const terms = tokenizeQuery('formatDate 用户名称');
    expect(terms).toContain('formatDate');
    expect(terms).toContain('format');
    expect(terms).toContain('Date');
    expect(terms).toContain('用户');
    expect(terms).toContain('户名');
  });

  it('scoreLine 对声明行给出更高分', () => {
    const terms = ['parseConfig'];
    const declaration = scoreLine('export function parseConfig(path: string) {', terms);
    const comment = scoreLine('// parseConfig 的说明文本', terms);
    expect(declaration.score).toBeGreaterThan(0);
    expect(declaration.score).toBeGreaterThan(comment.score);
  });

  it('内置扫描（rg 关闭）能按内容命中并给出 path:line', async () => {
    const root = await ws({
      'src/a.ts': 'export function parseConfig() {\n  return 1;\n}\n',
      'src/b.ts': 'export const x = 1;\n',
    });
    const result = await searchKeywords({ root, query: 'parseConfig', useRipgrep: false });
    expect(result.engine).toBe('builtin');
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0].path).toBe('src/a.ts');
    expect(result.hits[0].line).toBe(1);
    expect(result.hits[0].score).toBeGreaterThan(0);
  });

  it('默认优先 ripgrep，失败时如实回落并给出原因', async () => {
    const root = await ws({ 'src/a.ts': 'export function parseConfig() {}\n' });
    const result = await searchKeywords({ root, query: 'parseConfig' });
    expect(['ripgrep', 'builtin']).toContain(result.engine);
    expect(result.hits.length).toBeGreaterThan(0);
    if (result.engine === 'builtin') expect(result.fallbackReason).toBeTruthy();
  });

  it('collectSourceFiles 跳过 node_modules', async () => {
    const root = await ws({
      'src/a.ts': 'export const a = 1;\n',
      'node_modules/dep/index.js': 'module.exports = 1;\n',
    });
    const files = await collectSourceFiles(root, { extensions: ['.ts', '.js'] });
    expect(files.some((file) => file.includes('node_modules'))).toBe(false);
    expect(files.some((file) => file.endsWith('a.ts'))).toBe(true);
  });
});
describe('向量层 · 本地确定性 embedding', () => {
  it('同文本同向量、归一化长度为 1（可复现，不是随机）', () => {
    const a = defaultEmbedder.embed('parseConfig 解析配置');
    const b = defaultEmbedder.embed('parseConfig 解析配置');
    expect(Array.from(a)).toEqual(Array.from(b));
    const norm = Math.sqrt(Array.from(a).reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 6);
  });

  it('余弦相似度能区分相关与不相关', () => {
    const query = defaultEmbedder.embed('parseConfig config parser');
    const related = defaultEmbedder.embed('export function parseConfig(path) { return read(path); }');
    const unrelated = defaultEmbedder.embed('export function renderButton(style) { return html; }');
    expect(cosine(query, related)).toBeGreaterThan(cosine(query, unrelated));
  });

  it('驼峰/下划线变体共享子词，从而被召回', () => {
    const camel = defaultEmbedder.embed('formatDate');
    const snake = defaultEmbedder.embed('format_date');
    const other = defaultEmbedder.embed('renderWidget');
    expect(cosine(camel, snake)).toBeGreaterThan(cosine(camel, other));
  });

  it('字符 n-gram 与 normalize 的边界行为', () => {
    expect(charNgrams('ab')).toEqual([]);
    expect(charNgrams('abcd')).toEqual(['abc', 'bcd']);
    const zero = normalize(new Float64Array([0, 0, 0]));
    expect(Array.from(zero)).toEqual([0, 0, 0]);
    expect(embeddingTokens('const fooBar')).toContain('foobar');
    expect(new HashingEmbedder().dimension).toBeGreaterThan(0);
  });
});

describe('混合检索 · RRF 融合', () => {
  it('rrfScore 随名次单调递减', () => {
    expect(rrfScore(0)).toBeGreaterThan(rrfScore(1));
    expect(rrfScore(1)).toBeGreaterThan(rrfScore(5));
    expect(rrfScore(-1)).toBe(0);
  });

  it('建索引后能按关键词命中正确函数，并给出多路来源', async () => {
    const root = await ws({
      'src/user.ts': TS_SOURCE,
      'src/other.ts': 'export function renderButton(label: string) {\n  return label;\n}\n',
    });
    const index = await buildContextIndex({ root });
    expect(index.stats.files).toBe(2);
    expect(index.stats.chunks).toBeGreaterThan(3);
    expect(['tree-sitter', 'mixed']).toContain(index.stats.engine);

    const hits = await hybridSearch(index, { query: 'findById', limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].name).toBe('findById');
    expect(hits[0].sources.syntax ?? hits[0].sources.keyword).toBeDefined();
    expect(hits[0].path).toBe('src/user.ts');
  });

  it('中文查询也能命中（关键词 + 向量双路）', async () => {
    const root = await ws({
      'src/user.ts': TS_SOURCE,
      'src/db.ts': '// 数据库连接池\nexport function createPool(size: number) {\n  return size;\n}\n',
    });
    const index = await buildContextIndex({ root });
    const hits = await hybridSearch(index, { query: '数据库连接池', limit: 5 });
    expect(hits.some((hit) => hit.path === 'src/db.ts')).toBe(true);
  });

  it('单开向量层与单开关键词层都能各自召回（证明每路都真在工作）', async () => {
    const root = await ws({ 'src/user.ts': TS_SOURCE });
    const index = await buildContextIndex({ root });
    const vectorOnly = await hybridSearch(index, { query: 'UserRepository', useKeyword: false, useVector: true, limit: 5 });
    const keywordOnly = await hybridSearch(index, { query: 'UserRepository', useKeyword: true, useVector: false, limit: 5 });
    expect(vectorOnly.map((hit) => hit.name)).toContain('UserRepository');
    expect(keywordOnly.map((hit) => hit.name)).toContain('UserRepository');
  });

  it('formatHybridHits 输出可直接喂给模型的 path:line 文本', async () => {
    const root = await ws({ 'src/user.ts': TS_SOURCE });
    const index = await buildContextIndex({ root });
    const hits = await hybridSearch(index, { query: 'findById', limit: 3 });
    const text = formatHybridHits(hits);
    expect(text).toContain('src/user.ts');
    expect(text).toContain('融合分');
    expect(formatHybridHits([])).toContain('没有命中');
  });

  it('chunkEmbeddingText 把名字与签名放在最前面', async () => {
    const result = await chunkSource(TS_SOURCE, { path: 'src/user.ts' });
    const chunk = result.chunks.find((item) => item.name === 'findById');
    expect(chunk).toBeDefined();
    const text = chunkEmbeddingText(chunk!);
    expect(text.startsWith('method findById')).toBe(true);
  });
});

describe('上下文引擎门面 · 索引缓存', () => {
  it('首次调用 cached=false，二次调用命中缓存', async () => {
    const root = await ws({ 'src/user.ts': TS_SOURCE });
    const first = await ensureContextIndex({ root });
    expect(first.cached).toBe(false);
    expect(first.index.stats.chunks).toBeGreaterThan(0);
    const second = await ensureContextIndex({ root });
    expect(second.cached).toBe(true);
  });

  it('文件改动后缓存失效并重建', async () => {
    const root = await ws({ 'src/a.ts': 'export function one() { return 1; }\n' });
    const first = await ensureContextIndex({ root });
    expect(first.index.chunks.some((chunk) => chunk.name === 'one')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await fs.writeFile(path.join(root, 'src/a.ts'), 'export function two() { return 2; }\n', 'utf8');
    const second = await ensureContextIndex({ root });
    expect(second.cached).toBe(false);
    expect(second.index.chunks.some((chunk) => chunk.name === 'two')).toBe(true);
  });

  it('searchContext 返回命中、文本、索引统计与查询词', async () => {
    const root = await ws({ 'src/user.ts': TS_SOURCE });
    const report = await searchContext(root, { query: 'formatUserName', limit: 5 });
    expect(report.hits.length).toBeGreaterThan(0);
    expect(report.hits[0].name).toBe('formatUserName');
    expect(report.text).toContain('src/user.ts');
    expect(report.indexStats.files).toBe(1);
    expect(report.queryTerms).toContain('formatUserName');
  });

  it('空查询返回空结果而不是抛错', async () => {
    const root = await ws({ 'src/user.ts': TS_SOURCE });
    const report = await searchContext(root, { query: '   ', limit: 5 });
    expect(report.hits).toEqual([]);
  });

  it('回归：rg 输出的 "./x" 前缀必须归一化，否则关键词层映射不回块', async () => {
    const root = await ws({ 'src/normalize-case.ts': 'export function normalizeCaseProbe() {\n  return 1;\n}\n' });
    const index = await buildContextIndex({ root });
    // 直接检查关键词层给出的路径形态：必须与索引里的 key 完全一致（无 ./ 前缀）。
    const keyword = await searchKeywords({ root, query: 'normalizeCaseProbe', limit: 5 });
    for (const hit of keyword.hits) {
      expect(hit.path.startsWith('./')).toBe(false);
      expect(hit.path).toBe('src/normalize-case.ts');
    }
    const hits = await hybridSearch(index, { query: 'normalizeCaseProbe', limit: 5 });
    expect(hits[0].name).toBe('normalizeCaseProbe');
    // 这条断言是本次修复的直接证据：关键词路必须真的贡献了来源。
    expect(hits[0].sources.keyword).toBeDefined();
  });

  it('回归：无声明文件的 block 兜底块降权，不压过真正的声明块', async () => {
    const root = await ws({
      'src/config.ini': 'alpha beta gammaProbe delta\nepsilonProbe zeta\n',
      'src/probe.ts': 'export function gammaProbe() {\n  return epsilonProbe();\n}\nfunction epsilonProbe() {\n  return 1;\n}\n',
    });
    const index = await buildContextIndex({ root, extensions: ['.ts', '.ini'] });
    const hits = await hybridSearch(index, { query: 'gammaProbe epsilonProbe', limit: 5 });
    const firstBlock = hits.findIndex((hit) => hit.kind === 'block');
    const firstFunction = hits.findIndex((hit) => hit.kind === 'function');
    expect(firstFunction).toBeGreaterThanOrEqual(0);
    if (firstBlock >= 0) expect(firstFunction).toBeLessThan(firstBlock);
  });
});

