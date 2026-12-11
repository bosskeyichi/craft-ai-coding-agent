/**
 * 关键词检索层（上下文引擎第 2 层）：优先用 ripgrep，缺 rg 时用内置扫描。
 *
 * 为什么不直接复用 tools/grep.ts：工具层返回的是「给模型看的行」，没有排序、
 * 没有词覆盖率、也没有字段加权。检索层需要的是「可融合的打分」，两者职责不同，
 * 因此这里单独实现，同时保持 SKIP/大小上限等遍历策略与工具层一致。
 *
 * engine 字段如实反映本次用的是 rg 还是内置实现，调用方可据此判断结果新鲜度。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { toPosixRel } from '../workspace/safe-path';

/** 与 tools/grep.ts 保持一致的跳过目录，避免索引与工具看到的文件集不一致。 */
export const KEYWORD_SKIP_DIRS: readonly string[] = ['.git', 'node_modules', 'dist', 'coverage'];

/** 单文件上限：超过 1 MB 视为生成物/数据文件，不参与关键词检索。 */
export const KEYWORD_MAX_FILE_BYTES = 1_000_000;

/** 遍历文件数上限，防止在大仓库上一口气吃掉全部 IO。 */
export const KEYWORD_MAX_WALK_FILES = 20_000;

export interface KeywordHit {
  path: string;
  /** 1-based 行号，可直接喂给 read 的 start_line。 */
  line: number;
  text: string;
  /** 归一化后的分数（0..1），用于跨层融合。 */
  score: number;
  /** 本条命中的查询词。 */
  terms: string[];
}

export interface KeywordSearchOptions {
  /** 工作区根目录（绝对路径）。 */
  root: string;
  /** 查询串；内部按空白与标点切词。 */
  query: string;
  /** 只看这些扩展名（含点），如 ['.ts', '.tsx']；空表示不过滤。 */
  extensions?: string[];
  /** 最多返回多少条，默认 50。 */
  limit?: number;
  /** 是否忽略大小写，默认 true（检索比工具更宽松）。 */
  ignoreCase?: boolean;
  /** 是否尝试 ripgrep，默认 true；off 时强制走内置实现（测试用）。 */
  useRipgrep?: boolean;
}

export interface KeywordSearchResult {
  hits: KeywordHit[];
  /** ripgrep = 外部 rg；builtin = 内置扫描；unavailable = rg 缺失后已回落 builtin。 */
  engine: 'ripgrep' | 'builtin';
  /** rg 不可用的原因（engine=builtin 且曾尝试 rg 时给出），便于诊断。 */
  fallbackReason?: string;
  scannedFiles: number;
}

/** 把查询串切成检索词：英文按非字母数字切，中文按二元字组。 */
export function tokenizeQuery(query: string): string[] {
  const raw = query.replace(/[\u3000\s]+/g, ' ').trim();
  if (!raw) return [];
  const terms = new Set<string>();
  const latin = raw.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  for (const word of latin) {
    if (word.length < 2) continue;
    terms.add(word);
    // camelCase / snake_case 拆分，让 formatDate 也能被 "date" 命中。
    for (const part of word.split(/(?=[A-Z])|_/)) {
      if (part.length >= 2) terms.add(part);
    }
  }
  const cjk = raw.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjk) {
    if (run.length <= 2) {
      terms.add(run);
      continue;
    }
    for (let i = 0; i + 2 <= run.length; i += 1) terms.add(run.slice(i, i + 2));
  }
  return [...terms];
}

/** 文件扩展名过滤（不区分大小写）。 */
function extensionAllowed(file: string, extensions?: string[]): boolean {
  if (!extensions || extensions.length === 0) return true;
  const ext = path.extname(file).toLowerCase();
  return extensions.some((candidate) => candidate.toLowerCase() === ext);
}

/** 递归收集文件；跳过符号链接与 SKIP 目录，与工具层策略一致。 */
export async function collectSourceFiles(
  root: string,
  options: { extensions?: string[]; maxFiles?: number } = {},
): Promise<string[]> {
  const maxFiles = options.maxFiles ?? KEYWORD_MAX_WALK_FILES;
  const acc: string[] = [];
  async function walk(dir: string): Promise<void> {
    if (acc.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (acc.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (KEYWORD_SKIP_DIRS.includes(entry.name)) continue;
        await walk(abs);
      } else if (entry.isFile() && extensionAllowed(entry.name, options.extensions)) {
        acc.push(abs);
      }
    }
  }
  await walk(root);
  return acc;
}

/** 单行打分的朴素实现：词覆盖率 + 词长权重 + 符号行加成。 */
export function scoreLine(text: string, terms: string[]): { score: number; matched: string[] } {
  if (terms.length === 0) return { score: 0, matched: [] };
  const lower = text.toLowerCase();
  const matched: string[] = [];
  let weight = 0;
  for (const term of terms) {
    if (lower.includes(term.toLowerCase())) {
      matched.push(term);
      weight += Math.min(4, Math.max(1, term.length / 2));
    }
  }
  if (matched.length === 0) return { score: 0, matched };
  const coverage = matched.length / terms.length;
  // 声明行（function/class/const/def 等）比注释/调用更可能定义语义，给一点点加成。
  const declarationBoost = /(^|\s)(function|class|interface|type|enum|def|const|let|var|struct|impl|fn)\s/.test(lower) ? 0.15 : 0;
  const score = Math.min(1, coverage * 0.7 + Math.min(1, weight / 12) * 0.3 + declarationBoost);
  return { score, matched };
}

/* ------------------------------------------------------------------ */
/* ripgrep 路径                                                        */
/* ------------------------------------------------------------------ */

interface RgJsonMatch {
  type?: string;
  data?: {
    path?: { text?: string };
    line_number?: number;
    lines?: { text?: string };
  };
}

/**
 * 调用 rg --json。返回 null 表示 rg 不可用（ENOENT/退出码 2 且无结果），
 * 由调用方回落到内置实现；返回数组表示 rg 正常给了结果。
 */
async function runRipgrep(
  root: string,
  terms: string[],
  options: { limit: number; ignoreCase: boolean; extensions?: string[] },
): Promise<{ hits: KeywordHit[]; scanned: number } | null> {
  if (terms.length === 0) return { hits: [], scanned: 0 };
  return new Promise((resolve) => {
    const args = ['--json', '--line-number', '--no-messages', '--max-count', String(options.limit * 4)];
    if (options.ignoreCase) args.push('--ignore-case');
    // 每个词一条 -e，rg 内部按 alternation 处理。
    for (const term of terms) args.push('-e', term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    for (const skip of KEYWORD_SKIP_DIRS) args.push('--glob', `!${skip}/**`);
    for (const ext of options.extensions ?? []) args.push('--glob', `*${ext}`);
    args.push('.');

    let child;
    try {
      child = spawn('rg', args, { cwd: root, windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let buffer = '';
    let settled = false;
    const finish = (value: { hits: KeywordHit[]; scanned: number } | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    child.on('error', () => finish(null));
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
    });
    child.on('close', (code) => {
      if (code !== 0 && code !== 1) {
        // 2 = rg 出错（路径不存在、参数非法）；按不可用处理，交给内置实现。
        finish(null);
        return;
      }
      const hits: KeywordHit[] = [];
      const paths = new Set<string>();
      for (const line of buffer.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let parsed: RgJsonMatch;
        try {
          parsed = JSON.parse(line) as RgJsonMatch;
        } catch {
          continue;
        }
        if (parsed.type !== 'match' || !parsed.data) continue;
        const rel = parsed.data.path?.text;
        const lineNo = parsed.data.line_number;
        const text = parsed.data.lines?.text;
        if (!rel || typeof lineNo !== 'number' || typeof text !== 'string') continue;
        paths.add(rel);
        const scored = scoreLine(text, terms);
        // rg 以 '.' 为根时输出 "./a/b.ts"，而索引里的 key 是 "a/b.ts"；
        // 不剥掉这个前缀，关键词层就永远映射不回块（实测过：命中被静默丢弃）。
        const normalized = rel.split(path.sep).join('/').replace(/^\.\//, '');
        hits.push({
          path: normalized,
          line: lineNo,
          text: text.replace(/\r?\n$/, ''),
          score: scored.score,
          terms: scored.matched,
        });
      }
      finish({ hits, scanned: paths.size });
    });
  });
}

/* ------------------------------------------------------------------ */
/* 内置实现（rg 缺失时的真实兜底，不是空壳）                            */
/* ------------------------------------------------------------------ */

async function runBuiltin(
  root: string,
  terms: string[],
  options: { limit: number; ignoreCase: boolean; extensions?: string[] },
): Promise<{ hits: KeywordHit[]; scanned: number }> {
  const files = await collectSourceFiles(root, { extensions: options.extensions });
  const hits: KeywordHit[] = [];
  let scanned = 0;
  for (const abs of files) {
    if (hits.length >= options.limit) break;
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      continue;
    }
    if (stat.size > KEYWORD_MAX_FILE_BYTES) continue;
    let content: string;
    try {
      content = await fs.readFile(abs, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\u0000')) continue;
    scanned += 1;
    const rel = toPosixRel(root, abs);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const scored = scoreLine(lines[i], terms);
      if (scored.score <= 0) continue;
      hits.push({ path: rel, line: i + 1, text: lines[i], score: scored.score, terms: scored.matched });
      if (hits.length >= options.limit) break;
    }
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
  return { hits, scanned };
}

/**
 * 关键词检索入口。
 *
 * 先试 ripgrep；不可用（未安装 / 启动失败 / 参数不兼容）时回落到内置扫描，
 * 并在 fallbackReason 里说明原因，绝不静默降级。
 */
export async function searchKeywords(
  options: KeywordSearchOptions,
): Promise<KeywordSearchResult> {
  const terms = tokenizeQuery(options.query);
  const limit = Math.max(1, options.limit ?? 50);
  const ignoreCase = options.ignoreCase ?? true;
  const useRipgrep = options.useRipgrep ?? true;

  if (terms.length === 0) {
    return { hits: [], engine: 'builtin', scannedFiles: 0 };
  }

  if (useRipgrep) {
    const rg = await runRipgrep(options.root, terms, {
      limit,
      ignoreCase,
      ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
    });
    if (rg) {
      const hits = rg.hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line).slice(0, limit);
      return { hits, engine: 'ripgrep', scannedFiles: rg.scanned };
    }
  }

  const builtin = await runBuiltin(options.root, terms, {
    limit,
    ignoreCase,
    ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
  });
  return {
    hits: builtin.hits,
    engine: 'builtin',
    ...(useRipgrep ? { fallbackReason: 'rg 不可用或执行失败，已回落到内置扫描' } : {}),
    scannedFiles: builtin.scanned,
  };
}
