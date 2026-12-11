/**
 * 上下文引擎门面：把「语法切分 / 关键词 / 向量 / 混合检索 / LSP 语义」收敛成一个入口。
 *
 * 关键约束：
 * - 不新增任何工具动词。引擎只做「读侧的智能检索」，写侧仍只有 write / edit；
 *   七工具边界（list_dir/glob/grep/read/write/edit/bash）完全不变。
 * - 索引是进程内缓存，按 root 分桶；文件 mtime 变化时整桶失效重建。
 *   没有持久化（与产品设计的「不做持久化数据库」一致）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildContextIndex,
  chunkEmbeddingText,
  formatHybridHits,
  hybridSearch,
  rrfScore,
  DEFAULT_CONTEXT_EXTENSIONS,
  type ContextIndex,
  type HybridHit,
  type HybridSearchOptions,
  type IndexStats,
} from './indexer';
import { chunkSource, detectLanguage, treeSitterStatus, type CodeChunk } from './syntax';
import { searchKeywords, tokenizeQuery, type KeywordHit } from './keyword';
import { cosine, defaultEmbedder } from './embedding';

export {
  buildContextIndex,
  hybridSearch,
  formatHybridHits,
  chunkEmbeddingText,
  rrfScore,
  DEFAULT_CONTEXT_EXTENSIONS,
};
export type { ContextIndex, HybridHit, HybridSearchOptions, IndexStats };
export { chunkSource, detectLanguage, treeSitterStatus };
export type { CodeChunk };
export { searchKeywords, tokenizeQuery };
export type { KeywordHit };
export { cosine, defaultEmbedder };

/** 缓存条目：索引 + 建索引时各文件的 mtime 快照。 */
interface CacheEntry {
  index: ContextIndex;
  /** path → mtimeMs；任一文件变化即视为过期。 */
  stamps: Map<string, number>;
  builtAt: number;
}

const cache = new Map<string, CacheEntry>();

/** 清空缓存（测试与「主动重建」用）。 */
export function clearContextCache(): void {
  cache.clear();
}

/** 收集 mtime 快照：只 stat，不读内容。 */
async function snapshot(root: string, extensions: string[]): Promise<Map<string, number>> {
  const stamps = new Map<string, number>();
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['.git', 'node_modules', 'dist', 'coverage'].includes(entry.name)) continue;
        await walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!extensions.includes(path.extname(entry.name).toLowerCase())) continue;
      try {
        const stat = await fs.stat(abs);
        stamps.set(abs, stat.mtimeMs);
      } catch {
        /* 单文件 stat 失败忽略 */
      }
    }
  }
  await walk(root);
  return stamps;
}

/** 判断缓存是否仍然新鲜：文件集合与 mtime 全部一致才算新鲜。 */
function isFresh(entry: CacheEntry, stamps: Map<string, number>): boolean {
  if (entry.stamps.size !== stamps.size) return false;
  for (const [file, mtime] of stamps) {
    if (entry.stamps.get(file) !== mtime) return false;
  }
  return true;
}

export interface EnsureIndexOptions {
  root: string;
  extensions?: string[];
  /** 强制重建（忽略缓存）。 */
  force?: boolean;
  maxFiles?: number;
}

/**
 * 取索引：命中新鲜缓存直接返回，否则重建。
 *
 * 返回值带 `cached` 标记，方便调用方与测试区分「这次真的扫了盘」还是「直接复用」。
 */
export async function ensureContextIndex(
  options: EnsureIndexOptions,
): Promise<{ index: ContextIndex; cached: boolean }> {
  const root = path.resolve(options.root);
  const extensions = options.extensions ?? [...DEFAULT_CONTEXT_EXTENSIONS];
  const existing = cache.get(root);
  if (existing && !options.force) {
    const stamps = await snapshot(root, extensions);
    if (isFresh(existing, stamps)) return { index: existing.index, cached: true };
  }
  const stamps = await snapshot(root, extensions);
  const index = await buildContextIndex({
    root,
    extensions,
    ...(options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
  });
  cache.set(root, { index, stamps, builtAt: Date.now() });
  return { index, cached: false };
}

/** 一次调用的完整结果：命中 + 三路引擎状态，便于前端/日志解释结果从哪来。 */
export interface ContextSearchReport {
  hits: HybridHit[];
  /** 渲染好的 LLM 可读文本。 */
  text: string;
  indexStats: IndexStats;
  cached: boolean;
  queryTerms: string[];
}

/**
 * 面向调用方的一站式检索：确保索引 → 混合检索 → 渲染文本。
 *
 * 这是「上下文引擎」对外的唯一入口；工具层与 Host 层都只调它。
 */
export async function searchContext(
  root: string,
  options: HybridSearchOptions & { extensions?: string[] },
): Promise<ContextSearchReport> {
  const ensured = await ensureContextIndex({
    root,
    ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
  });
  const hits = await hybridSearch(ensured.index, options);
  return {
    hits,
    text: formatHybridHits(hits),
    indexStats: ensured.index.stats,
    cached: ensured.cached,
    queryTerms: tokenizeQuery(options.query),
  };
}
