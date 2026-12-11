/**
 * 向量检索层（上下文引擎第 3 层）：不依赖网络的本地确定性向量化。
 *
 * 取舍说明（必须如实写在文档里，不能假装是神经网络 embedding）：
 * - 真实产品会用 text-embedding-3 / bge 之类模型；本项目定位是单机教学内核，
 *   引入模型权重或外部推理服务会破坏「零配置、可离线、可复现」三条约束；
 * - 因此这里实现的是 hashing trick 得到的稀疏词袋向量 + 字符 n-gram，
 *   再叠加语料 IDF 权重，最后做 L2 归一化。它不是语义模型，但对
 *   「同一标识符的不同写法 / 中文近义短语 / 驼峰与下划线变体」确实能召回，
 *   并且完全可在测试里断言。
 * - EmbeddingProvider 是接口：换成真模型只需实现 embed()，融合层不用改。
 */

/** 向量维度：512 足够区分中小型代码库，同时保持计算量可控。 */
export const EMBEDDING_DIM = 512;

/** 字符 n-gram 长度：3 对代码标识符最稳（太短噪音大，太长中文覆盖差）。 */
export const CHAR_NGRAM_SIZE = 3;

/** 向量化提供方接口：真模型实现同一接口即可替换。 */
export interface EmbeddingProvider {
  readonly name: string;
  readonly dimension: number;
  embed(text: string): Float64Array;
}

/** 稳定的 32 位字符串哈希（FNV-1a）：跨进程可复现，不依赖 Math.random。 */
export function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'were',
  'const', 'let', 'var', 'function', 'return', 'import', 'export', 'class',
  'interface', 'type', 'new', 'await', 'async', 'public', 'private', 'static',
]);

/** 切词：英文标识符（含驼峰/下划线拆分）+ 中文二元组。与关键词层共用同一套切分思想。 */
export function embeddingTokens(text: string): string[] {
  const tokens: string[] = [];
  const latin = text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  for (const word of latin) {
    const lower = word.toLowerCase();
    if (lower.length >= 2 && !STOP_WORDS.has(lower)) tokens.push(lower);
    if (/[a-z][A-Z]|_/.test(word)) {
      for (const part of word.split(/(?=[A-Z])|_/)) {
        const piece = part.toLowerCase();
        if (piece.length >= 2 && !STOP_WORDS.has(piece)) tokens.push(piece);
      }
    }
  }
  const cjk = text.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjk) {
    if (run.length <= 2) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i + 2 <= run.length; i += 1) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

/** 字符 n-gram：用于给拼写相近但切词不同的标识符一点相似度。 */
export function charNgrams(text: string): string[] {
  const flat = text.toLowerCase().replace(/\s+/g, ' ');
  const grams: string[] = [];
  for (let i = 0; i + CHAR_NGRAM_SIZE <= flat.length; i += 1) {
    grams.push(flat.slice(i, i + CHAR_NGRAM_SIZE));
  }
  return grams;
}

/**
 * 哈希词袋向量化器。
 *
 * 每个词元按 hash 落到固定维度并累加权重（词频取 sqrt 抑制长文本偏置）；
 * 字符 n-gram 以 0.35 的较小权重混入，提供拼写级召回。
 */
export class HashingEmbedder implements EmbeddingProvider {
  readonly name = 'hashing-tf';
  readonly dimension = EMBEDDING_DIM;

  embed(text: string): Float64Array {
    const vector = new Float64Array(this.dimension);
    const tokens = embeddingTokens(text);
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const [token, count] of counts) {
      const weight = Math.sqrt(count) * (1 + Math.log(token.length));
      vector[hash32(token) % this.dimension] += weight;
    }
    for (const gram of charNgrams(text)) {
      vector[hash32(`#${gram}`) % this.dimension] += 0.35;
    }
    return normalize(vector);
  }
}

/** L2 归一化：保证余弦相似度退化为点积，省一次除法。 */
export function normalize(vector: Float64Array): Float64Array {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) sum += vector[i] * vector[i];
  if (sum === 0) return vector;
  const norm = Math.sqrt(sum);
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
  return vector;
}

/** 余弦相似度（输入已归一化时等价于点积）。 */
export function cosine(a: Float64Array, b: Float64Array): number {
  if (a.length !== b.length) {
    throw new Error(`向量维度不一致：${a.length} vs ${b.length}`);
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * IDF 加权：把「到处都出现的词」压下去。
 *
 * 只用于**块级向量重排**：向量层在候选块上用 IDF 加权后的重叠度再打一次分，
 * 单靠哈希词袋在大小不同的代码库里会偏向高频词。
 */
export function inverseDocumentFrequency(docs: string[][], token: string): number {
  if (docs.length === 0) return 0;
  let df = 0;
  for (const doc of docs) if (doc.includes(token)) df += 1;
  if (df === 0) return 0;
  return Math.log(1 + docs.length / df);
}

/** 默认提供方实例：全模块共用一个，避免重复构造。 */
export const defaultEmbedder: EmbeddingProvider = new HashingEmbedder();
