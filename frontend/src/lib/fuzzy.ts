/** 模糊匹配结果：score 供排序，positions 供命中高亮。 */
export interface FuzzyHit {
  score: number;
  positions: number[];
}

/**
 * 模糊子序列匹配（大小写不敏感）：返回命中的字符下标，供高亮；不匹配返回 null。
 * 连续命中与词首命中得更高分，用于结果排序——Linear 式的相关度优先。
 */
export function fuzzyMatch(text: string, query: string): FuzzyHit | null {
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const positions: number[] = [];
  let score = 0;
  let cursor = 0;
  let streak = 0;
  for (let i = 0; i < needle.length; i += 1) {
    const found = haystack.indexOf(needle[i], cursor);
    if (found === -1) return null;
    const wordStart = found === 0 || /[^a-z0-9]/.test(haystack[found - 1] ?? ' ');
    score += wordStart ? 2 : 1;
    streak = found === cursor && positions.length > 0 ? streak + 1 : 0;
    score += streak * 3;
    positions.push(found);
    cursor = found + 1;
  }
  return { score, positions };
}
