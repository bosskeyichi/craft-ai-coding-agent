/**
 * 语法级切分（上下文引擎第 1 层）：用 tree-sitter 把源码切成「符号块」。
 *
 * 为什么不用行窗口：行窗口会把一个函数劈成两半，检索命中后仍要人肉拼接。
 * 这里按 AST 边界切分，每个块天然是一个可独立阅读/引用的语义单元。
 *
 * 运行时约定：
 * - 解析器是 web-tree-sitter（WASM），语言包来自 tree-sitter-wasms；
 * - 两者都装在 dependencies，正常路径下走真实 AST；
 * - 依赖缺失或语言包不支持时退化为「缩进/空行启发式切分」，并在返回值里
 *   如实报告 engine='fallback'，绝不假装是语法级切分。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

/** 块类型：与主流语言的可检索语义单元对齐。 */
export type ChunkKind =
  | 'function'
  | 'method'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'constant'
  | 'module'
  | 'block';

export interface CodeChunk {
  /** 工作区相对路径（POSIX）。 */
  path: string;
  language: string;
  kind: ChunkKind;
  name: string;
  /** 声明头：函数签名或类的声明行，不含实现体。 */
  signature: string;
  /** 1-based 起止行，可直接喂给 read 的 start_line/end_line。 */
  startLine: number;
  endLine: number;
  /** 块正文；容器块只留声明头，避免与成员块重复计入检索。 */
  text: string;
  /** 是否因长度上限被截断（截断时 endLine 仍是真实结束行）。 */
  truncated: boolean;
  /** 容器块内的成员数量（仅 class / interface / module 给出）。 */
  members?: number;
}

/** 切分结果：engine 让调用方知道这次到底是 AST 还是启发式。 */
export interface ChunkResult {
  chunks: CodeChunk[];
  engine: 'tree-sitter' | 'fallback';
  /** tree-sitter 解析出的 ERROR 节点数；0 表示语法树干净。 */
  parseErrors: number;
}

export interface ChunkOptions {
  /** 工作区相对路径，写进每个块；同时决定语言。 */
  path: string;
  /** 显式指定语言（覆盖扩展名推断），如 'typescript' / 'python'。 */
  language?: string;
  /** 单块最大行数，默认 120；超出截断但保留真实 endLine。 */
  maxChunkLines?: number;
  /** 单文件最多产出多少块，默认 400。 */
  maxChunks?: number;
}

/** 扩展名 → tree-sitter 语言名（与 tree-sitter-wasms 的 out/*.wasm 对齐）。 */
export const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'c_sharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.json': 'json',
  '.css': 'css',
  '.html': 'html',
  '.vue': 'vue',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
});

/** 按扩展名推断语言；未知返回 null（调用方据此选择启发式切分）。 */
export function detectLanguage(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return LANGUAGE_BY_EXTENSION[ext] ?? null;
}

/** 是否是可切分的源码扩展名（供索引器过滤）。 */
export function isIndexableSource(filePath: string): boolean {
  return detectLanguage(filePath) !== null;
}

/* ------------------------------------------------------------------ */
/* tree-sitter 运行时（惰性加载 + 缓存）                                */
/* ------------------------------------------------------------------ */

interface TsPoint {
  row: number;
  column: number;
}

interface TsNode {
  type: string;
  text: string;
  namedChildren: TsNode[];
  children: TsNode[];
  startPosition: TsPoint;
  endPosition: TsPoint;
  childForFieldName(name: string): TsNode | null;
  descendantsOfType(type: string): TsNode[];
}

interface TsTree {
  rootNode: TsNode;
}

interface TsParser {
  parse(input: string): TsTree;
  setLanguage(language: unknown): void;
  delete?(): void;
}

interface TsParserCtor {
  init(): Promise<void>;
  new (): TsParser;
}

interface TsModule {
  Parser: TsParserCtor;
  Language: { load(file: string): Promise<unknown> };
}

let wasmDir: string | null | undefined;
let tsModule: TsModule | null = null;
let tsInit: Promise<TsModule | null> | null = null;
const languageCache = new Map<string, Promise<unknown | null>>();

/**
 * 定位 tree-sitter-wasms 的安装目录。
 * 三重兜底：包解析 → 进程 cwd 的 node_modules → 模块自身向上找 node_modules。
 * 找不到即返回 null，调用方退化为启发式切分。
 */
function resolveWasmDir(): string | null {
  if (wasmDir !== undefined) return wasmDir;
  const candidates: string[] = [];
  try {
    const require = createRequire(import.meta.url);
    candidates.push(path.dirname(require.resolve('tree-sitter-wasms/package.json')));
  } catch {
    /* 包未按 exports 暴露 package.json 时走下面的兜底 */
  }
  candidates.push(path.join(process.cwd(), 'node_modules', 'tree-sitter-wasms'));
  try {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    let dir = here;
    for (let i = 0; i < 8; i += 1) {
      candidates.push(path.join(dir, 'node_modules', 'tree-sitter-wasms'));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* import.meta.url 不可用时忽略 */
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, 'out'))) {
        wasmDir = candidate;
        return candidate;
      }
    } catch {
      /* 单个候选探测失败不影响其余候选 */
    }
  }
  wasmDir = null;
  return null;
}

/** 惰性初始化 web-tree-sitter；不可用时返回 null（只初始化一次）。 */
async function loadTreeSitter(): Promise<TsModule | null> {
  if (tsModule) return tsModule;
  if (tsInit) return tsInit;
  tsInit = (async () => {
    try {
      const mod = (await import('web-tree-sitter')) as unknown as TsModule & {
        default?: TsModule;
      };
      const resolved = mod.Parser ? mod : mod.default;
      if (!resolved || typeof resolved.Parser?.init !== 'function') return null;
      await resolved.Parser.init();
      tsModule = resolved;
      return resolved;
    } catch {
      return null;
    }
  })();
  return tsInit;
}

/** 加载语言包；同一语言只加载一次。缺包返回 null。 */
async function loadLanguage(language: string): Promise<unknown | null> {
  const cached = languageCache.get(language);
  if (cached) return cached;
  const task = (async () => {
    const dir = resolveWasmDir();
    if (!dir) return null;
    const ts = await loadTreeSitter();
    if (!ts) return null;
    const file = path.join(dir, 'out', `tree-sitter-${language}.wasm`);
    try {
      if (!fs.existsSync(file)) return null;
      return await ts.Language.load(file);
    } catch {
      return null;
    }
  })();
  languageCache.set(language, task);
  return task;
}

/** 供测试与诊断：tree-sitter 是否可用、已加载哪些语言。 */
export async function treeSitterStatus(): Promise<{ available: boolean; wasmDir: string | null }> {
  const ts = await loadTreeSitter();
  return { available: ts !== null, wasmDir: resolveWasmDir() };
}

/* ------------------------------------------------------------------ */
/* 节点 → 块                                                           */
/* ------------------------------------------------------------------ */

/** 容器节点：会有独立成员块，容器自身只留声明头。 */
const CONTAINER_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'class_definition',
  'interface_declaration',
  'module',
  'namespace_definition',
  'impl_item',
  'trait_item',
  'trait_declaration',
  'enum_declaration',
  'enum_item',
]);

/** 直接映射到块类型的节点。 */
const SIMPLE_TYPES: Record<string, ChunkKind> = {
  function_declaration: 'function',
  generator_function_declaration: 'function',
  function_definition: 'function',
  function_signature: 'function',
  method_definition: 'method',
  method_declaration: 'method',
  constructor_declaration: 'method',
  class_declaration: 'class',
  abstract_class_declaration: 'class',
  class_definition: 'class',
  struct_item: 'class',
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  type_declaration: 'type',
  type_item: 'type',
  enum_declaration: 'enum',
  enum_item: 'enum',
  module: 'module',
  namespace_definition: 'module',
  impl_item: 'module',
  trait_item: 'class',
  trait_declaration: 'class',
};

/** export / decorator 这类包装节点：直接下钻到真正的声明。 */
const WRAPPER_TYPES = new Set([
  'export_statement',
  'decorated_definition',
  'ambient_declaration',
  'expression_statement',
]);

function lineOf(node: TsNode, edge: 'start' | 'end'): number {
  return (edge === 'start' ? node.startPosition.row : node.endPosition.row) + 1;
}

/** 名字：优先 name 字段；import/JSX 之类没有名字的用量身定做的兜底。 */
function nameOf(node: TsNode, fallback: string): string {
  const named = node.childForFieldName('name');
  if (named && named.text.trim()) return named.text.trim();
  const declarator = node.descendantsOfType('variable_declarator')[0];
  const declared = declarator?.childForFieldName('name');
  if (declared && declared.text.trim()) return declared.text.trim();
  const identifier = node.descendantsOfType('identifier')[0];
  if (identifier && identifier.text.trim()) return identifier.text.trim();
  return fallback;
}

/** 声明头：从节点起点到 body 起点前一行；没有 body 字段时取首行。 */
function signatureOf(node: TsNode, raw: string): string {
  const body = node.childForFieldName('body');
  if (body) {
    const headEnd = body.startPosition.row; // 0-based，正好是 body 之前那一行之后
    const lines = raw.split(/\r?\n/);
    const head = lines.slice(node.startPosition.row, Math.max(node.startPosition.row + 1, headEnd)).join('\n');
    if (head.trim()) return head.trim();
  }
  const firstLine = raw.split(/\r?\n/)[node.startPosition.row] ?? '';
  return firstLine.trim();
}

function clipChunk(
  raw: string,
  node: TsNode,
  maxChunkLines: number,
): { text: string; truncated: boolean } {
  const lines = raw.split(/\r?\n/);
  const start = node.startPosition.row;
  const end = node.endPosition.row + 1;
  if (end - start <= maxChunkLines) {
    return { text: lines.slice(start, end).join('\n'), truncated: false };
  }
  return { text: lines.slice(start, start + maxChunkLines).join('\n'), truncated: true };
}

interface WalkState {
  chunks: CodeChunk[];
  language: string;
  filePath: string;
  raw: string;
  maxChunkLines: number;
  maxChunks: number;
  parseErrors: number;
  seen: Set<string>;
}

function pushChunk(state: WalkState, node: TsNode, kind: ChunkKind, container: boolean): void {
  if (state.chunks.length >= state.maxChunks) return;
  const startLine = lineOf(node, 'start');
  const endLine = lineOf(node, 'end');
  const name = nameOf(node, `<${kind}@${startLine}>`);
  const key = `${kind}:${name}:${startLine}:${endLine}`;
  if (state.seen.has(key)) return;
  state.seen.add(key);

  const signature = signatureOf(node, state.raw);
  const clipped = clipChunk(state.raw, node, state.maxChunkLines);
  const members = container
    ? node.namedChildren.filter((child) => !WRAPPER_TYPES.has(child.type)).length
    : undefined;
  const text = container
    ? `${signature}\n// ……本块共 ${members ?? 0} 个成员，已分别切块`
    : clipped.text;

  state.chunks.push({
    path: state.filePath,
    language: state.language,
    kind,
    name,
    signature,
    startLine,
    endLine,
    text,
    truncated: container ? false : clipped.truncated,
    ...(members === undefined ? {} : { members }),
  });
}

/** 变量声明只有在值是函数/箭头函数时才切块，否则噪音会淹没检索结果。 */
function declarationKind(node: TsNode): ChunkKind | null {
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration' || node.type === 'const_declaration') {
    const hasFunction = node.descendantsOfType('arrow_function').length > 0
      || node.descendantsOfType('function_expression').length > 0
      || node.descendantsOfType('function').length > 0;
    return hasFunction ? 'function' : null;
  }
  return SIMPLE_TYPES[node.type] ?? null;
}

function walk(state: WalkState, node: TsNode, depth: number): void {
  if (state.chunks.length >= state.maxChunks) return;
  if (node.type === 'ERROR') {
    state.parseErrors += 1;
    return;
  }
  if (WRAPPER_TYPES.has(node.type)) {
    for (const child of node.namedChildren) walk(state, child, depth);
    return;
  }

  const kind = declarationKind(node);
  if (kind) {
    const container = CONTAINER_TYPES.has(node.type);
    pushChunk(state, node, kind, container);
    if (container && depth < 6) {
      for (const child of node.namedChildren) walk(state, child, depth + 1);
    }
    // 非容器块内部不再切分：函数体里的局部函数没有独立检索价值。
    return;
  }

  if (depth > 8) return;
  for (const child of node.namedChildren) walk(state, child, depth);
}

/* ------------------------------------------------------------------ */
/* 启发式兜底（无 tree-sitter 时仍能交付可用结果，但如实标注）          */
/* ------------------------------------------------------------------ */

const HEURISTIC_DECL = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/,
  /^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/,
  /^\s*def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/,
];

function heuristicKind(line: string): { kind: ChunkKind; name: string } | null {
  for (const pattern of HEURISTIC_DECL) {
    const hit = pattern.exec(line);
    if (!hit) continue;
    const name = hit[1];
    if (/^(if|for|while|switch|catch|return|function)$/.test(name)) continue;
    if (/^\s*(?:export\s+)?(?:abstract\s+)?class/.test(line)) return { kind: 'class', name };
    if (/^\s*(?:export\s+)?interface/.test(line)) return { kind: 'interface', name };
    if (/^\s*(?:export\s+)?type\s/.test(line)) return { kind: 'type', name };
    if (/^\s*(?:export\s+)?enum/.test(line)) return { kind: 'enum', name };
    if (/^\s*def\s/.test(line)) return { kind: 'function', name };
    if (/\{\s*$/.test(line) && !/=>/.test(line)) return { kind: 'method', name };
    return { kind: 'function', name };
  }
  return null;
}

function heuristicChunk(state: WalkState): void {
  const lines = state.raw.split(/\r?\n/);
  interface Anchor {
    line: number;
    kind: ChunkKind;
    name: string;
  }
  const anchors: Anchor[] = [];
  lines.forEach((line, index) => {
    const hit = heuristicKind(line);
    if (hit) anchors.push({ line: index, kind: hit.kind, name: hit.name });
  });
  if (anchors.length === 0) {
    if (state.raw.trim()) {
      pushChunk(
        state,
        {
          type: 'block',
          text: state.raw,
          namedChildren: [],
          children: [],
          startPosition: { row: 0, column: 0 },
          endPosition: { row: Math.max(0, lines.length - 1), column: 0 },
          childForFieldName: () => null,
          descendantsOfType: () => [],
        },
        'block',
        false,
      );
    }
    return;
  }
  for (let i = 0; i < anchors.length; i += 1) {
    if (state.chunks.length >= state.maxChunks) break;
    const anchor = anchors[i];
    const next = anchors[i + 1]?.line ?? lines.length;
    const endLine = Math.max(anchor.line, next - 1);
    const text = lines.slice(anchor.line, endLine + 1).join('\n');
    const key = `${anchor.kind}:${anchor.name}:${anchor.line + 1}:${endLine + 1}`;
    if (state.seen.has(key)) continue;
    state.seen.add(key);
    state.chunks.push({
      path: state.filePath,
      language: state.language,
      kind: anchor.kind,
      name: anchor.name,
      signature: lines[anchor.line].trim(),
      startLine: anchor.line + 1,
      endLine: endLine + 1,
      text,
      truncated: endLine - anchor.line + 1 > state.maxChunkLines,
    });
  }
}

/* ------------------------------------------------------------------ */
/* 对外入口                                                            */
/* ------------------------------------------------------------------ */

/**
 * 切分一段源码。
 *
 * 优先走 tree-sitter；语言包缺失/解析异常时退化为启发式，engine 字段如实标注。
 * 纯函数式：不读盘、不写盘，path 只是标签与语言推断依据。
 */
export async function chunkSource(source: string, options: ChunkOptions): Promise<ChunkResult> {
  const language = options.language ?? detectLanguage(options.path) ?? 'unknown';
  const state: WalkState = {
    chunks: [],
    language,
    filePath: options.path,
    raw: source,
    maxChunkLines: Math.max(10, options.maxChunkLines ?? 120),
    maxChunks: Math.max(1, options.maxChunks ?? 400),
    parseErrors: 0,
    seen: new Set<string>(),
  };

  const lang = await loadLanguage(language);
  if (lang) {
    const ts = await loadTreeSitter();
    if (ts) {
      const parser = new ts.Parser();
      try {
        parser.setLanguage(lang);
        const tree = parser.parse(source);
        walk(state, tree.rootNode, 0);
        if (state.chunks.length === 0) {
          // 语法树里没有可识别声明（例如 JSON / 纯脚本）：整文件作为一个块，仍然标注真实 engine。
          heuristicChunk(state);
        }
        return { chunks: state.chunks.sort((a, b) => a.startLine - b.startLine), engine: 'tree-sitter', parseErrors: state.parseErrors };
      } catch {
        state.chunks = [];
        state.seen = new Set<string>();
      } finally {
        parser.delete?.();
      }
    }
  }

  heuristicChunk(state);
  return { chunks: state.chunks.sort((a, b) => a.startLine - b.startLine), engine: 'fallback', parseErrors: state.parseErrors };
}
