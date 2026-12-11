import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, succeed, type ToolDefinition, type ToolResult } from './types';
import { toPosixRel, WorkspacePathError } from '../workspace/safe-path';
import { resolveRealInside } from '../workspace/real-path';

interface ListDirArgs {
  path?: string;
  depth?: number;
  all?: boolean;
}

interface DirEntry {
  path: string;
  name: string;
  type: 'file' | 'dir';
  size?: number;
}

const DEFAULT_SKIP = new Set(['.git', 'node_modules', 'dist', 'coverage']);

async function walk(
  root: string,
  current: string,
  depth: number,
  maxDepth: number,
  all: boolean,
  out: { entries: DirEntry[]; skipped: number },
): Promise<void> {
  const items = await fs.readdir(current, { withFileTypes: true });
  items.sort((a, b) => {
    const ad = a.isDirectory() ? 0 : 1;
    const bd = b.isDirectory() ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name);
  });

  for (const item of items) {
    if (!all && DEFAULT_SKIP.has(item.name)) {
      out.skipped += 1;
      continue;
    }
    const abs = path.join(current, item.name);
    const rel = toPosixRel(root, abs);
    if (item.isDirectory()) {
      out.entries.push({ path: rel, name: item.name, type: 'dir' });
      if (depth < maxDepth) {
        await walk(root, abs, depth + 1, maxDepth, all, out);
      }
    } else if (item.isFile()) {
      let size: number | undefined;
      try {
        size = (await fs.stat(abs)).size;
      } catch {
        size = undefined;
      }
      out.entries.push({ path: rel, name: item.name, type: 'file', size });
    }
  }
}

export const listDirTool: ToolDefinition<ListDirArgs> = {
  name: 'list_dir',
  stage: 'survey',
  description:
    '浏览工作区目录。输出明确区分 file / dir，供下一步决定 read 文件还是继续展开目录。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区根目录的路径，默认 "."', default: '.' },
      depth: { type: 'number', description: '递归深度（1-5），默认 1', default: 1 },
      all: {
        type: 'boolean',
        description: '是否包含 .git/node_modules/dist/coverage，默认 false',
        default: false,
      },
    },
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    try {
      const requested = args.path ?? '.';
      const abs = await resolveRealInside(ctx.root, requested);
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat) {
        return fail('survey', 'list_dir', {
          code: 'NOT_FOUND',
          message: `目录不存在：${requested}`,
        });
      }
      if (!stat.isDirectory()) {
        return fail('survey', 'list_dir', {
          code: 'NOT_A_DIRECTORY',
          message: `不是目录：${requested}`,
          hint: '文件请直接用 read 读取',
        });
      }

      const depth = Math.min(Math.max(args.depth ?? 1, 1), 5);
      const out = { entries: [] as DirEntry[], skipped: 0 };
      await walk(ctx.root, abs, 1, depth, args.all ?? false, out);

      const files = out.entries.filter((e) => e.type === 'file').length;
      const dirs = out.entries.filter((e) => e.type === 'dir').length;
      const rel = toPosixRel(ctx.root, abs);

      const lines = out.entries.map((e) =>
        e.type === 'dir'
          ? `dir   ${e.path}/`
          : `file  ${e.path}${e.size === undefined ? '' : ` (${e.size} B)`}`,
      );
      const header = `${rel}  [${dirs} dirs, ${files} files${
        out.skipped > 0 ? `, ${out.skipped} skipped` : ''
      }]`;
      const text = [header, ...lines].join('\n');

      return succeed(
        'survey',
        'list_dir',
        { path: rel, entries: out.entries, files, dirs, skipped: out.skipped },
        text,
      );
    } catch (e) {
      if (e instanceof WorkspacePathError) {
        return fail('survey', 'list_dir', { code: e.code, message: e.message });
      }
      throw e;
    }
  },
};
