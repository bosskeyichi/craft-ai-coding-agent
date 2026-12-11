/**
 * WCAG 2.1 对比度计算：只做纯数学，不读文件、不碰 DOM。
 * 测试用它对 tokens.css 的实算色值做阈值断言（H4：信息性 11.5px 文案必须 ≥ 4.5）。
 */

/** #rgb / #rrggbb → [r, g, b]（0-255）。非法输入返回 null，让测试显式失败而不是静默取 0。 */
export function parseHex(color: string): [number, number, number] | null {
  const value = color.trim();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) {
    return [
      parseInt(short[1] + short[1], 16),
      parseInt(short[2] + short[2], 16),
      parseInt(short[3] + short[3], 16),
    ];
  }
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  if (long) {
    return [parseInt(long[1], 16), parseInt(long[2], 16), parseInt(long[3], 16)];
  }
  return null;
}

/** sRGB 通道线性化（WCAG 2.1 §relative luminance）。 */
function linearize(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** 相对亮度；入参非法时抛错，避免测试把「算不出来」当成达标记。 */
export function relativeLuminance(color: string): number {
  const rgb = parseHex(color);
  if (!rgb) throw new Error('无法解析颜色：' + color);
  return 0.2126 * linearize(rgb[0]) + 0.7152 * linearize(rgb[1]) + 0.0722 * linearize(rgb[2]);
}

/** 两色对比度（1–21），结果保留两位；顺序无关。 */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const light = Math.max(la, lb);
  const dark = Math.min(la, lb);
  return Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100;
}

/** 从 tokens.css 里取某个令牌在指定主题档下的字面色值（如 --muted / --surface）。 */
export function readToken(css: string, token: string, theme: 'dark' | 'light' = 'dark'): string {
  const darkBlock = /:root\s*\{([\s\S]*?)\}/.exec(css);
  const lightBlock = /:root\[data-theme='light'\]\s*\{([\s\S]*?)\}/.exec(css);
  const body = theme === 'dark' ? darkBlock?.[1] : lightBlock?.[1];
  if (!body) throw new Error('tokens.css 缺少主题档：' + theme);
  const hit = new RegExp('--' + token.replace(/^--/, '') + '\\s*:\\s*(#[0-9a-fA-F]{3,8})\\s*;').exec(body);
  if (!hit) throw new Error('令牌缺失：' + token + '（' + theme + '）');
  return hit[1];
}
