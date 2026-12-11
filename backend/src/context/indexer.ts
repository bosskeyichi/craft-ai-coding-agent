/**
 * 混合检索（上下文引擎的融合层）：语法块 + 关键词 + 向量，三路结果按 RRF 融合。
 *
 * 借鉴说明（完整引用见 docs/技术方案.md 第 12 节）：
 * - aider 的 repo map（github.com/Aider-AI/aider/blob/main/aider/repomap.py）：
 *   用 tree-sitter 抽出 tags（定义/引用），再按引用关系给文件排序取 top-k。
 *   本项目没做全库引用图（那是另一个数量级的工程），但沿用它的两个要点：
 *   ① 以符号为单位而非以行为单位排序；② 给签名与定义行更高权重。
 * - claude-context / code-context-engine 一类项目用「向量库 + 关键词双路召回」；
 *   本项目用 RRF（reciprocal rank fusion）做无量纲融合，避免两路分数量纲不可比。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { toPosixRel, WorkspacePathError } from '../workspace/safe-path';
import { chunkSource, isIndexableSource, type CodeChunk } from './syntax';
import { collectSourceFiles, searchKeywords, tokenizeQuery, type KeywordHit } from './keyword';
import { cosine, defaultEmbedder, normalize, type EmbeddingProvider } from './embedding';

/** 索引里的一个块：切分结果 + 预计算向量。 */
export interface IndexedChunk extends CodeChunk {
  /** 归一化向量，建索引时算一次。 */
  vector: Float64Array;
}

/** 索引统计：让调用方与测试能验证「真的索引了东西」。 */
export interface IndexStats {
  files: number;
  chunks: number;
  /** tree-sitter = 全部文件都走了 AST；mixed = 部分回落；fallback = 全部回落。 */
  engine: 'tree-sitter' | 'mixed' | 'fallback';
  /** 各文件的切分引擎，用于诊断哪类语言没走到 AST。 */
  fileEngines: Record<string, 'tree-sitter' | 'fallback'>;
  /** 读取失败/超大/二进制而跳过的文件数。 */
  skipped: number;
  durationMs: number;
}

export interface ContextIndex {
  root: string;
  chunks: IndexedChunk[];
  stats: IndexStats;
}

export interface BuildIndexOptions {
  /** 工作区根目录（绝对路径）。 */
  root: string;
  /** 只索引这些扩展名（含点），默认 DEFAULT_CONTEXT_EXTENSIONS。 */
  extensions?: string[];
  /** 单文件最大字节，默认 1 MB。 */
  maxFileBytes?: number;
  /** 最多索引多少文件，默认 2000。 */
  maxFiles?: number;
  /** 向量化提供方，默认 HashingEmbedder。 */
  embedder?: EmbeddingProvider;
}

/** 默认索引扩展名：只取代码类，避免把 md/json 全塞进代码检索。 */
export const DEFAULT_CONTEXT_EXTENSIONS: readonly string[] = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs',
  '.rb', '.php', '.kt', '.swift', '.vue',
];

/** 块用于向量化的文本：签名和名字权重最高，正文截断到 1200 字符控制成本。 */
export function chunkEmbeddingText(chunk: CodeChunk): string {
  const head = chunk.kind + ' ' + chunk.name + ' ' + chunk.signature;
  return head + '\n' + chunk.text.slice(0, 1200);
}

function engineRatio(astCount: number, total: number): IndexStats['engine'] {
  if (total === 0) return 'fallback';
  if (astCount === total) return 'tree-sitter';
  if (astCount === 0) return 'fallback';
  return 'mixed';
}

/**
 * 建索引：扫描 → 语法切分 → 向量化。
 *
 * 单文件失败不影响整体（跳过并计数）；统计里如实给出 files / chunks / engine。
 */
export async function buildContextIndex(options: BuildIndexOptions): Promise<ContextIndex> {
  const started = Date.now();
  const embedder = options.embedder ?? defaultEmbedder;
  const extensions = options.extensions ?? [...DEFAULT_CONTEXT_EXTENSIONS];
  const maxFileBytes = options.maxFileBytes ?? 1_000_000;
  const maxFiles = options.maxFiles ?? 2000;

  const files = (await collectSourceFiles(options.root, { extensions, maxFiles })).slice(0, maxFiles);
  const chunks: IndexedChunk[] = [];
  const fileEngines: Record<string, 'tree-sitter' | 'fallback'> = {};
  let skipped = 0;

  for (const abs of files) {
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      skipped += 1;
      continue;
    }
    if (!stat.isFile() || stat.size > maxFileBytes) {
      skipped += 1;
      continue;
    }
    let source: string;
    try {
      source = await fs.readFile(abs, 'utf8');
    } catch {
      skipped += 1;
      continue;
    }
    if (source.includes('\u0000')) {
      skipped += 1;
      continue;
    }
    const rel = toPosixRel(options.root, abs);
    if (!isIndexableSource(rel)) {
      skipped += 1;
      continue;
    }
    const result = await chunkSource(source, { path: rel });
    fileEngines[rel] = result.engine;
    for (const chunk of result.chunks) {
      chunks.push({ ...chunk, vector: embedder.embed(chunkEmbeddingText(chunk)) });
    }
  }

  const engines = Object.values(fileEngines);
  const astCount = engines.filter((engine) => engine === 'tree-sitter').length;

  return {
    root: options.root,
    chunks,
    stats: {
      files: files.length,
      chunks: chunks.length,
      engine: engineRatio(astCount, engines.length),
      fileEngines,
      skipped,
      durationMs: Date.now() - started,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 混合检索                                                            */
/* ------------------------------------------------------------------ */

export interface HybridHit {
  path: string;
  kind: CodeChunk['kind'];
  name: string;
  signature: string;
  startLine: number;
  endLine: number;
  /** 融合后的最终分数（无量纲，越大越相关）。 */
  score: number;
  /** 三路各自的名次与原始分，便于解释「为什么这条排前面」。 */
  sources: {
    keyword?: { score: number; rank: number };
    vector?: { score: number; rank: number };
    syntax?: { score: number; rank: number };
  };
  /** 命中的查询词（来自关键词层）。 */
  matchedTerms: string[];
  /** 预览正文（默认截断 400 字符）。 */
  preview: string;
}

export interface HybridSearchOptions {
  /** 查询串。 */
  query: string;
  /** 最多返回多少条，默认 10。 */
  limit?: number;
  /** 只在这些扩展名里检索（含点）。 */
  extensions?: string[];
  /** RRF 平滑常数，默认 60。 */
  rrfK?: number;
  /** 向量层是否启用，默认 true。 */
  useVector?: boolean;
  /** 关键词层是否启用，默认 true。 */
  useKeyword?: boolean;
  /** 索引里没有块时，是否只靠关键词层兜底（默认 true）。 */
  allowKeywordOnly?: boolean;
}

/** RRF 单路贡献：1 / (k + rank)，rank 从 0 开始。 */
export function rrfScore(rank: number, k = 60): number {
  if (rank < 0) return 0;
  return 1 / (k + rank + 1);
}

function chunkKey(chunk: { path: string; startLine: number; endLine: number; name: string }): string {
  return chunk.path + ':' + chunk.startLine + ':' + chunk.endLine + ':' + chunk.name;
}

/**
 * 在索引上做混合检索。
 *
 * 三路召回：
 * 1. 语法层：名字/签名/正文的精确词命中，定义处权重更高；
 * 2. 关键词层：ripgrep 或内置扫描，得到行级命中后映射到包含它的最小块；
 * 3. 向量层：查询向量与块向量的余弦相似度。
 *
 * 三路各自排名后用 RRF 融合，因此不需要把余弦（0..1）与关键词分（0..1）
 * 硬凑到同一量纲；每路的原始分仍保留在 sources 里供解释。
 */
export async function hybridSearch(
  index: ContextIndex,
  options: HybridSearchOptions,
): Promise<HybridHit[]> {
  const limit = Math.max(1, options.limit ?? 10);
  const k = options.rrfK ?? 60;
  const terms = tokenizeQuery(options.query);
  if (terms.length === 0) return [];

  const lowerTerms = terms.map((term) => term.toLowerCase());
  const scores = new Map<string, HybridHit>();

  const ensure = (chunk: IndexedChunk): HybridHit => {
    const key = chunkKey(chunk);
    const existing = scores.get(key);
    if (existing) return existing;
    const preview = chunk.text.length > 400 ? chunk.text.slice(0, 400) + '…' : chunk.text;
    const created: HybridHit = {
      path: chunk.path,
      kind: chunk.kind,
      name: chunk.name,
      signature: chunk.signature,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      score: 0,
      sources: {},
      matchedTerms: [],
      preview,
    };
    scores.set(key, created);
    return created;
  };

  // 1. 语法层：块级词命中
  const syntaxRanked = index.chunks
    .map((chunk) => {
      const haystack = (chunk.name + ' ' + chunk.signature + ' ' + chunk.text).toLowerCase();
      let matched = 0;
      let weighted = 0;
      for (const term of lowerTerms) {
        if (!haystack.includes(term)) continue;
        matched += 1;
        const inName = chunk.name.toLowerCase().includes(term);
        const inSignature = chunk.signature.toLowerCase().includes(term);
        weighted += inName ? 3 : inSignature ? 2 : 1;
      }
      if (matched === 0) return null;
      const coverage = matched / lowerTerms.length;
      const raw = Math.min(1, coverage * 0.6 + Math.min(1, weighted / 8) * 0.4);
      // block 是「整个文件没有一个可识别声明」时的兜底块（配置/脚本/数据）。
      // 它容易把无关整体命中顶上第一位，实测会盖过真正的函数块，因此降权一半。
      const score = chunk.kind === 'block' ? raw * 0.5 : raw;
      return { chunk, score };
    })
    .filter((item): item is { chunk: IndexedChunk; score: number } => item !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit * 4);

  syntaxRanked.forEach((item, rank) => {
    const hit = ensure(item.chunk);
    hit.sources.syntax = { score: item.score, rank };
    hit.score += rrfScore(rank, k);
  });

  // 2. 关键词层：行命中 → 所属最小块
  if (options.useKeyword !== false) {
    let keywordHits: KeywordHit[] = [];
    try {
      const keyword = await searchKeywords({
        root: index.root,
        query: options.query,
        limit: limit * 6,
        ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
      });
      keywordHits = keyword.hits;
    } catch (error) {
      if (error instanceof WorkspacePathError) throw error;
      keywordHits = [];
    }

    const bestByChunk = new Map<string, { chunk: IndexedChunk; score: number }>();
    for (const hit of keywordHits) {
      const owner = index.chunks
        .filter((chunk) => chunk.path === hit.path && hit.line >= chunk.startLine && hit.line <= chunk.endLine)
        .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
      if (!owner) continue;
      const key = chunkKey(owner);
      const previous = bestByChunk.get(key);
      if (!previous || previous.score < hit.score) bestByChunk.set(key, { chunk: owner, score: hit.score });
    }
    const ranked = [...bestByChunk.values()].sort((a, b) => b.score - a.score).slice(0, limit * 4);
    ranked.forEach((item, rank) => {
      const hit = ensure(item.chunk);
      hit.sources.keyword = { score: item.score, rank };
      hit.score += rrfScore(rank, k);
      for (const candidate of keywordHits) {
        const inside = candidate.path === item.chunk.path
          && candidate.line >= item.chunk.startLine
          && candidate.line <= item.chunk.endLine;
        if (!inside) continue;
        for (const term of candidate.terms) {
          if (!hit.matchedTerms.includes(term)) hit.matchedTerms.push(term);
        }
      }
    });
  }

  // 3. 向量层：查询向量与块向量的余弦相似度
  if (options.useVector !== false && index.chunks.length > 0) {
    const queryVector = defaultEmbedder.embed(options.query);
    const ranked = index.chunks
      .map((chunk) => ({ chunk, score: cosine(queryVector, normalize(Float64Array.from(chunk.vector))) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit * 4);
    ranked.forEach((item, rank) => {
      const hit = ensure(item.chunk);
      hit.sources.vector = { score: item.score, rank };
      hit.score += rrfScore(rank, k);
    });
  }

  if (scores.size === 0 && options.allowKeywordOnly !== false) {
    const keyword = await searchKeywords({
      root: index.root,
      query: options.query,
      limit,
      ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
    }).catch(() => ({ hits: [] as KeywordHit[] }));
    return keyword.hits.slice(0, limit).map((hit, rank) => ({
      path: hit.path,
      kind: 'block' as const,
      name: path.posix.basename(hit.path),
      signature: '第 ' + hit.line + ' 行',
      startLine: hit.line,
      endLine: hit.line,
      score: rrfScore(rank, k),
      sources: { keyword: { score: hit.score, rank } },
      matchedTerms: hit.terms,
      preview: hit.text,
    }));
  }

  return [...scores.values()]
    .sort((a, b) => b.score - a.score
      || (b.sources.keyword?.score ?? 0) - (a.sources.keyword?.score ?? 0)
      || a.path.localeCompare(b.path)
      || a.startLine - b.startLine)
    .slice(0, limit);
}

/** 把命中渲染成 LLM 可读的一段上下文（带 path:line 提示，便于接 read）。 */
export function formatHybridHits(hits: HybridHit[]): string {
  if (hits.length === 0) return '[上下文检索] 没有命中。';
  const header = '[上下文检索] 命中 ' + hits.length + ' 个代码块（语法块 + 关键词 + 向量混合排序）';
  const out: string[] = [header];
  hits.forEach((hit, index) => {
    const lanes = Object.entries(hit.sources)
      .map(([lane, value]) => lane + '#' + (value.rank + 1))
      .join(' ');
    const place = hit.path + ':' + hit.startLine + '-' + hit.endLine;
    out.push((index + 1) + '. ' + place + ' [' + hit.kind + ' ' + hit.name + '] 融合分 '
      + hit.score.toFixed(4) + '（' + lanes + '）');
    out.push('   签名：' + hit.signature.split('\n')[0]);
    const firstLine = hit.preview.split('\n').find((line) => line.trim().length > 0);
    if (firstLine) out.push('   预览：' + firstLine.trim().slice(0, 160));
  });
  return out.join('\n');
}
