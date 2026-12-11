import path from 'node:path';

export class WorkspacePathError extends Error {
  readonly code = 'PATH_OUTSIDE_WORKSPACE';

  constructor(requested: string, root: string) {
    super(`路径越界：${requested} 不在工作区 ${root} 内`);
    this.name = 'WorkspacePathError';
  }
}

/**
 * 将用户传入的相对路径解析为绝对路径，并强制限制在工作区内。
 * 越界时抛出 WorkspacePathError，由工具统一转为结构化失败。
 */
export function resolveInside(root: string, requested = '.'): string {
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, requested);
  const rel = path.relative(absRoot, abs);
  if (rel === '') return abs;
  const escapes = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (escapes) throw new WorkspacePathError(requested, absRoot);
  return abs;
}

/** 统一输出 POSIX 风格的相对路径，保证测试与 LLM 看到的路径稳定。 */
export function toPosixRel(root: string, absolute: string): string {
  const rel = path.relative(path.resolve(root), absolute);
  if (rel === '') return '.';
  return rel.split(path.sep).join('/');
}
