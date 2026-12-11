import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根目录：测试文件在 tests/，前端源码在 frontend/src/。 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FRONTEND_SRC = path.join(REPO_ROOT, 'frontend', 'src');

export async function makeWorkspace(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stage-agent-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return root;
}

/**
 * 找出 CSS 里使用 box-shadow 的选择器块。
 * 浮层（命令面板、toast、菜单）允许有阴影——那是层级的必要表达；
 * 卡片 / 面板 / 步骤块不允许用阴影做装饰。
 */
export function shadowSelectors(css: string): string[] {
  const blocks = css.split('}');
  const hits: string[] = [];
  for (const block of blocks) {
    if (!block.includes('box-shadow')) continue;
    const selector = block.split('{')[0]?.trim() ?? '';
    hits.push(selector.replace(/\s+/g, ' '));
  }
  return hits;
}

/** JSX 文本节点常带换行与缩进：压缩空白后比较，避免断言依赖排版。 */
export function squashText(source: string): string {
  return source.replace(/\s+/g, '');
}

/**
 * 读前端工程里的一处源码：页面迁移到独立工程后，UI 断言改为读组件与样式文件，
 * 而不是解析后端返回的内联 HTML 字符串。
 */
export async function readFrontendSource(relative: string): Promise<string> {
  return fs.readFile(path.join(FRONTEND_SRC, relative), 'utf8');
}

/** 列出前端 src 下全部 .ts/.tsx/.css 的绝对路径，用于跨文件断言。 */
export async function listFrontendSources(): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(ts|tsx|css)$/.test(entry.name)) files.push(full);
    }
  }
  await walk(FRONTEND_SRC);
  return files;
}

/** 前端全部源码拼成一份文本：用于「禁用词 / emoji / innerHTML」这类全局断言。 */
export async function readAllFrontendSources(): Promise<string> {
  const files = await listFrontendSources();
  const texts = await Promise.all(files.map((file) => fs.readFile(file, 'utf8')));
  return texts.join('\n');
}

const TRANSIENT_RM_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

/**
 * Windows 上 bash 超时用例杀掉 node 进程后，系统释放目录句柄有延迟，
 * 立刻 rm 会偶发 EBUSY。这里三层兜底，只影响清理，不改变任何断言：
 * 1. fs.rm 自带 maxRetries/retryDelay 处理瞬态占用；
 * 2. 外层再重试若干次（覆盖并行测试文件的句柄竞争）；
 * 3. 仍失败则把目录改名成 *.stale-<时间戳> 留在系统临时目录，让用例不被清理拖垮。
 */
export async function cleanup(root: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!TRANSIENT_RM_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  // 兜底：改名而不是抛错，避免把「句柄释放慢」误报成产品缺陷。
  try {
    await fs.rename(root, `${root}.stale-${Date.now()}`);
  } catch {
    // 改名也失败时保持静默：清理失败不该让用例失败。
  }
}
