import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveInside } from './safe-path';

/**
 * 对不存在的路径递归解析最近的已存在祖先，再拼回剩余部分。
 * 用于阻止“在指向工作区外的符号链接目录下新建文件”这类绕过。
 */
async function realpathNearest(absolute: string): Promise<string> {
  try {
    return await fs.realpath(absolute);
  } catch {
    const parent = path.dirname(absolute);
    if (parent === absolute) return absolute;
    const realParent = await realpathNearest(parent);
    return path.join(realParent, path.basename(absolute));
  }
}

/**
 * 在字符串级路径校验之外，再用 realpath 校验真实目标是否仍在工作区内。
 * 校验通过后返回原始绝对路径，保持工具输出与调用语义不变。
 */
export async function resolveRealInside(root: string, requested = '.'): Promise<string> {
  const absolute = resolveInside(root, requested);
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const realTarget = await realpathNearest(absolute);
  resolveInside(realRoot, realTarget);
  return absolute;
}
