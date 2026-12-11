import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveInside } from './safe-path';

/**
 * Windows 上 rename 可能被杀软/文件锁短暂占用（EPERM/EBUSY/EACCES）。
 * 对这些瞬态错误做短重试；其它错误立即抛出。
 */
export async function renameWithRetry(
  rename: () => Promise<void>,
  delays: number[] = [0, 30, 100],
): Promise<void> {
  let lastError: unknown;
  for (const delay of delays) {
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    try {
      await rename();
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
    }
  }
  throw lastError;
}

/**
 * 原子写入：先写同目录临时文件，再 rename 覆盖目标。
 * 避免进程在写入中途崩溃时留下半写文件；rename 在同一文件系统内是原子操作。
 */
export async function writeFileAtomic(
  target: string,
  content: string,
  root?: string,
): Promise<void> {
  const existing = await fs.stat(target).catch(() => null);
  let resolved = target;

  if (existing) {
    resolved = await fs.realpath(target).catch(() => target);
    if (root) {
      const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
      // 已存在的目标可能是符号链接；在真正写入前用 realpath 再做一次包含校验。
      resolveInside(realRoot, resolved);
    }
  }

  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const temp = path.join(dir, `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);

  try {
    await fs.writeFile(temp, content, 'utf8');
    if (existing) {
      // 尽量保留原文件权限；Windows 上部分模式可能不被支持，失败不影响写入。
      await fs.chmod(temp, existing.mode & 0o777).catch(() => {});
    }
    await renameWithRetry(() => fs.rename(temp, resolved));
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
