/**
 * 内置语义 provider：用 tree-sitter（已有依赖，不新增）提供 LSP 形状的定义/引用/悬停/大纲。
 *
 * 为什么复用 syntax.ts 而不另起解析器：
 * 同一个文件已经被切块过一次，再解析一遍纯属浪费；syntax.ts 暴露的 chunk 里
 * 已经带了 kind/name/signature/行列范围，正好能映射成 LSP 的 DocumentSymbol。
 *
 * 能做到：找定义（声明处）、找引用（标识符出现处）、悬停（签名 + 定义位置）、大纲。
 * 做不到（如实标注 level='syntax'）：类型推断、跨文件解析到声明、重载消歧、
 * 泛型实参解析——这些必须有真语言服务器。
 */
import { chunkSource, detectLanguage, type CodeChunk } from '../context/syntax';
import {
  CHUNK_KIND_TO_SYMBOL_KIND,
  SYMBOL_KIND_LABELS,
  toFileUri,
  toRange,
  type DefinitionResult,
  type DocumentSymbolsResult,
  type HoverResult,
  type ReferenceResult,
  type SemanticProvider,
  type SemanticSymbol,
} from './types';

/** 标识符正则：LSP 的 word 语义近似（字母数字下划线 + $）。 */
const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/** 取某个位置上的标识符：优先字符所在词；落在词边界时取右侧下一个词。 */
export function identifierAt(text: string, line: number, character: number): string | null {
  const lines = text.split(/\r?\n/);
  const target = lines[line];
  if (target === undefined) return null;
  IDENTIFIER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IDENTIFIER.exec(target)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (character >= start && character <= end) return match[0];
    if (start > character) return null;
  }
  return null;
}

/** 把一个 chunk 转成 LSP DocumentSymbol。 */
function toSymbol(chunk: CodeChunk): SemanticSymbol {
  const kind = CHUNK_KIND_TO_SYMBOL_KIND[chunk.kind] ?? 2;
  const startLine = chunk.startLine - 1;
  const endLine = chunk.endLine - 1;
  const signatureLine = chunk.signature.split('\n')[0] ?? chunk.name;
  const nameColumn = Math.max(0, signatureLine.indexOf(chunk.name));
  return {
    name: chunk.name,
    kind,
    kindLabel: SYMBOL_KIND_LABELS[kind] ?? 'Unknown',
    range: toRange(startLine, 0, endLine, 0),
    selectionRange: toRange(startLine, nameColumn, startLine, nameColumn + chunk.name.length),
    detail: signatureLine.trim(),
  };
}

/**
 * 语法级语义 provider。
 *
 * 每次调用都基于传入的 text 重新切分，不缓存——缓存会让「编辑器里的内容」
 * 与「磁盘上的内容」分叉，而 LSP 语义的调用方通常持有最新的 text。
 */
export class TreeSitterSemanticProvider implements SemanticProvider {
  readonly name = 'tree-sitter';
  readonly level = 'syntax' as const;

  /** 内部：切分并返回 chunks + 语言。语言不支持时返回空数组。 */
  private async chunks(uri: string, text: string): Promise<CodeChunk[]> {
    const filePath = uri.startsWith('file://') ? uri : uri;
    const language = detectLanguage(filePath);
    if (!language) return [];
    const result = await chunkSource(text, { path: filePath, language });
    return result.chunks;
  }

  async documentSymbols(uri: string, text: string): Promise<DocumentSymbolsResult> {
    const chunks = await this.chunks(uri, text);
    const symbols = chunks.map(toSymbol);
    return { symbols, level: this.level, provider: this.name };
  }

  async definition(uri: string, text: string, position: { line: number; character: number }): Promise<DefinitionResult> {
    const target = identifierAt(text, position.line, position.character);
    if (!target) return { locations: [], symbol: '', level: this.level, provider: this.name };
    const chunks = await this.chunks(uri, text);
    const hit = chunks
      .filter((chunk) => chunk.name === target)
      .sort((a, b) => a.startLine - b.startLine)[0];
    if (!hit) return { locations: [], symbol: target, level: this.level, provider: this.name };
    const signatureLine = hit.signature.split('\n')[0] ?? hit.name;
    const column = Math.max(0, signatureLine.indexOf(hit.name));
    return {
      locations: [{
        uri: toFileUri(uri),
        range: toRange(hit.startLine - 1, column, hit.startLine - 1, column + hit.name.length),
      }],
      symbol: target,
      level: this.level,
      provider: this.name,
    };
  }

  async references(
    uri: string,
    text: string,
    position: { line: number; character: number },
    options: { includeDeclaration?: boolean; limit?: number } = {},
  ): Promise<ReferenceResult> {
    const target = identifierAt(text, position.line, position.character);
    if (!target) {
      return { locations: [], symbol: '', level: this.level, provider: this.name, truncated: false };
    }
    const chunks = await this.chunks(uri, text);
    const declarationLines = new Set(
      chunks.filter((chunk) => chunk.name === target).map((chunk) => chunk.startLine - 1),
    );
    const includeDeclaration = options.includeDeclaration ?? true;
    const limit = Math.max(1, options.limit ?? 200);
    const locations: ReferenceResult['locations'] = [];
    let truncated = false;
    const lines = text.split(/\r?\n/);
    const pattern = new RegExp('(^|[^A-Za-z0-9_$])' + target.replace(/[$]/g, '\\$&') + '($|[^A-Za-z0-9_$])');
    for (let line = 0; line < lines.length; line += 1) {
      if (locations.length >= limit) {
        truncated = true;
        break;
      }
      const row = lines[line];
      if (!row.includes(target)) continue;
      if (!pattern.test(row)) continue;
      if (!includeDeclaration && declarationLines.has(line)) continue;
      const character = row.indexOf(target);
      locations.push({
        uri: toFileUri(uri),
        range: toRange(line, character, line, character + target.length),
      });
    }
    return { locations, symbol: target, level: this.level, provider: this.name, truncated };
  }

  async hover(uri: string, text: string, position: { line: number; character: number }): Promise<HoverResult | null> {
    const target = identifierAt(text, position.line, position.character);
    if (!target) return null;
    const chunks = await this.chunks(uri, text);
    const hit = chunks
      .filter((chunk) => chunk.name === target)
      .sort((a, b) => a.startLine - b.startLine)[0];
    if (!hit) return null;
    const contents = [
      '```' + hit.language,
      hit.signature,
      '```',
      '',
      '**' + hit.kind + '** ' + hit.name + ' · 定义于第 ' + hit.startLine + ' 行',
      '（语法级语义：来自 tree-sitter 声明节点，不含类型推断）',
    ].join('\n');
    const signatureLine = hit.signature.split('\n')[0] ?? hit.name;
    const column = Math.max(0, signatureLine.indexOf(hit.name));
    return {
      symbol: target,
      contents,
      range: toRange(hit.startLine - 1, column, hit.startLine - 1, column + hit.name.length),
      level: this.level,
      provider: this.name,
    };
  }
}

/** 默认单例：provider 无状态，可全局共用。 */
export const defaultSemanticProvider: SemanticProvider = new TreeSitterSemanticProvider();
