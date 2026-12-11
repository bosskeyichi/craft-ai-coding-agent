/**
 * LSP 语义来源（最小集）：定义 / 引用 / 悬停 / 文档符号。
 *
 * 设计取舍：
 * - 不去实现完整 LSP 客户端协议栈（jsonrpc + 生命周期 + 能力协商），那是
 *   vscode-languageclient 的活；本项目的定位是单机内核，起一个真实语言服务器
 *   进程会让「零配置启动」不成立。
 * - 但**类型与数据结构完全对齐 LSP 3.17**：这里复用 vscode-languageserver-types
 *   的 Position / Range / Location / SymbolKind，因此任何真 LSP 服务器返回的
 *   payload 都能直接喂进来，provider 接口也可被真客户端实现。
 * - 内置 provider 是 tree-sitter 驱动的「结构化语义」实现：定义来自声明节点，
 *   引用来自标识符扫描，符号来自文件大纲。它给的是语法级语义，不是类型系统级
 *   语义（不做类型推断、不做跨模块解析）；这一点在返回值 capability 里如实标注。
 */
import type { Position, Range, Location, SymbolKind } from 'vscode-languageserver-types';

/** 语义能力级别：让调用方知道拿到的是类型级还是语法级语义。 */
export type SemanticLevel = 'syntax' | 'type-aware';

/** 一个符号的语义描述（对齐 LSP DocumentSymbol 的核心字段）。 */
export interface SemanticSymbol {
  name: string;
  kind: SymbolKind;
  /** LSP SymbolKind 的字符串标签，便于直接展示。 */
  kindLabel: string;
  /** 整个符号的范围（含 body）。 */
  range: Range;
  /** 只有名字的范围（点击/高亮用）。 */
  selectionRange: Range;
  /** 声明头的单行签名。 */
  detail?: string;
  /** 容器符号名（方法所属的类）。 */
  containerName?: string;
  children?: SemanticSymbol[];
}

/** 定义查询结果。 */
export interface DefinitionResult {
  /** 定义所在位置；未找到为空数组。 */
  locations: Location[];
  /** 命中的符号名。 */
  symbol: string;
  level: SemanticLevel;
  /** provider 名，便于区分内置实现与外部 LSP。 */
  provider: string;
}

/** 引用查询结果。 */
export interface ReferenceResult {
  locations: Location[];
  symbol: string;
  level: SemanticLevel;
  provider: string;
  /** 是否因上限被截断。 */
  truncated: boolean;
}

/** 悬停结果。 */
export interface HoverResult {
  symbol: string;
  /** 纯文本悬停内容（Markdown 由调用方决定是否渲染）。 */
  contents: string;
  range?: Range;
  level: SemanticLevel;
  provider: string;
}

/** 文档大纲结果。 */
export interface DocumentSymbolsResult {
  symbols: SemanticSymbol[];
  level: SemanticLevel;
  provider: string;
}

/**
 * 语义提供方接口：
 * 内置实现是 TreeSitterSemanticProvider；接入真 LSP 时实现同一接口即可，
 * 上层（检索/提示/UI）无需改动。
 */
export interface SemanticProvider {
  readonly name: string;
  readonly level: SemanticLevel;
  /** 文档符号（大纲）。 */
  documentSymbols(uri: string, text: string): Promise<DocumentSymbolsResult>;
  /** 在 (line, character) 处求定义；位置为 0-based，与 LSP 一致。 */
  definition(uri: string, text: string, position: Position): Promise<DefinitionResult>;
  /** 在 (line, character) 处求引用。 */
  references(uri: string, text: string, position: Position, options?: { includeDeclaration?: boolean; limit?: number }): Promise<ReferenceResult>;
  /** 在 (line, character) 处求悬停。 */
  hover(uri: string, text: string, position: Position): Promise<HoverResult | null>;
}

/** SymbolKind → 中文/英文标签（与 LSP 规范顺序一致）。 */
export const SYMBOL_KIND_LABELS: Readonly<Record<number, string>> = Object.freeze({
  1: 'File',
  2: 'Module',
  3: 'Namespace',
  4: 'Package',
  5: 'Class',
  6: 'Method',
  7: 'Property',
  8: 'Field',
  9: 'Constructor',
  10: 'Enum',
  11: 'Interface',
  12: 'Function',
  13: 'Variable',
  14: 'Constant',
  15: 'String',
  16: 'Number',
  17: 'Boolean',
  18: 'Array',
  19: 'Object',
  20: 'Key',
  21: 'Null',
  22: 'EnumMember',
  23: 'Struct',
  24: 'Event',
  25: 'Operator',
  26: 'TypeParameter',
});

/** 块的 kind → LSP SymbolKind。 */
export const CHUNK_KIND_TO_SYMBOL_KIND: Readonly<Record<string, SymbolKind>> = Object.freeze({
  function: 12,
  method: 6,
  class: 5,
  interface: 11,
  type: 26,
  enum: 10,
  constant: 14,
  module: 2,
  block: 2,
});

/** 把绝对路径转成 file:// URI（LSP 的 uri 字段）。 */
export function toFileUri(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) return 'file:///' + encodeURI(normalized);
  if (normalized.startsWith('/')) return 'file://' + encodeURI(normalized);
  return 'file:///' + encodeURI(normalized);
}

/** 把 file:// URI 还原成路径（Windows 上会去掉多余的盘符前导斜杠）。 */
export function fromFileUri(uri: string): string {
  let rest = uri;
  if (rest.startsWith('file://')) rest = rest.slice('file://'.length);
  rest = decodeURI(rest);
  if (/^\/[A-Za-z]:\//.test(rest)) rest = rest.slice(1);
  return rest;
}

/** 构造 LSP Range：入参是 0-based 行列。 */
export function toRange(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
): Range {
  return {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  };
}
