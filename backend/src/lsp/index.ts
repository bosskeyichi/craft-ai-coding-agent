/**
 * LSP 语义来源的对外门面：把「单文件语法级语义」与「工作区级符号定位」合成一处。
 *
 * 两条能力边界（写进文档，不许模糊）：
 * - 语义级：定义/引用/悬停/大纲，由 SemanticProvider 提供；内置实现是语法级的。
 * - 工作区级：跨文件把某个符号的所有**声明**找出来（用索引，不重扫全盘）。
 *   「跨文件跳到某个具体类型的成员」这种类型级能力没有做。
 */
import path from 'node:path';
import type { ContextIndex } from '../context/indexer';
import { defaultSemanticProvider } from './tree-sitter-provider';
import {
  toFileUri,
  toRange,
  type DefinitionResult,
  type DocumentSymbolsResult,
  type HoverResult,
  type ReferenceResult,
  type SemanticProvider,
} from './types';

export * from './types';
export { TreeSitterSemanticProvider, defaultSemanticProvider, identifierAt } from './tree-sitter-provider';

/** 工作区级声明定位结果。 */
export interface WorkspaceSymbolLocation {
  path: string;
  kind: string;
  name: string;
  signature: string;
  /** 1-based 行号（索引口径），与 read 的 start_line 一致。 */
  startLine: number;
  endLine: number;
}

/**
 * 在已建好的索引里找某个符号的所有声明位置。
 *
 * 这是 LSP workspace/symbol 的轻量替代：只按名字精确匹配，不做模糊与排序。
 */
export function workspaceDefinitions(index: ContextIndex, symbol: string): WorkspaceSymbolLocation[] {
  const name = symbol.trim();
  if (!name) return [];
  return index.chunks
    .filter((chunk) => chunk.name === name)
    .map((chunk) => ({
      path: chunk.path,
      kind: chunk.kind,
      name: chunk.name,
      signature: chunk.signature,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
    }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine);
}

/**
 * 跨文件定义：先用索引找所有声明，再补齐当前文件内的文件内定义。
 * 结果统一成 LSP Location[]，uri 用 file://。
 */
export function crossFileDefinition(
  index: ContextIndex,
  symbol: string,
): DefinitionResult {
  const locations = workspaceDefinitions(index, symbol).map((hit) => ({
    uri: toFileUri(path.join(index.root, hit.path)),
    range: toRange(hit.startLine - 1, 0, hit.startLine - 1, hit.name.length),
  }));
  return { locations, symbol, level: 'syntax', provider: 'workspace-index' };
}

/** 语义门面：默认 provider 可被替换（接入真 LSP 时换实现即可）。 */
export class SemanticClient {
  constructor(private readonly provider: SemanticProvider = defaultSemanticProvider) {}

  get providerName(): string {
    return this.provider.name;
  }

  get level(): 'syntax' | 'type-aware' {
    return this.provider.level;
  }

  documentSymbols(uri: string, text: string): Promise<DocumentSymbolsResult> {
    return this.provider.documentSymbols(uri, text);
  }

  definition(uri: string, text: string, position: { line: number; character: number }): Promise<DefinitionResult> {
    return this.provider.definition(uri, text, position);
  }

  references(
    uri: string,
    text: string,
    position: { line: number; character: number },
    options?: { includeDeclaration?: boolean; limit?: number },
  ): Promise<ReferenceResult> {
    return this.provider.references(uri, text, position, options);
  }

  hover(uri: string, text: string, position: { line: number; character: number }): Promise<HoverResult | null> {
    return this.provider.hover(uri, text, position);
  }
}
