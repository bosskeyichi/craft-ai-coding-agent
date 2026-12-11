import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, succeed, type ToolDefinition, type ToolResult } from './types';
import { toPosixRel, WorkspacePathError } from '../workspace/safe-path';
import { resolveRealInside } from '../workspace/real-path';

const SKIP = new Set(['.git', 'node_modules', 'dist', 'coverage']);
const MAX_MATCHES = 2000;
const MAX_WALK_FILES = 20000;

/** 轻量 glob → RegExp：支持 *、**、?，不支持 brace 展开。 */
export function globToRegExp(pattern: string): RegExp {
  const p = pattern.replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < p.length; i += 1) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          re += '(?:[^/]+/)*';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

export async function collectFiles(dir: string, acc: string[]): Promise<void> {
  if (acc.length >= MAX_WALK_FILES) return;
  let items;
  try {
    items = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items) {
    if (SKIP.has(item.name)) continue;
    const abs = path.join(dir, item.name);
    if (item.isDirectory()) {
      await collectFiles(abs, acc);
    } else if (item.isFile()) {
      acc.push(abs);
    }
    if (acc.length >= MAX_WALK_FILES) return;
  }
}

interface GlobArgs {
  pattern: string;
  cwd?: string;
}

export const globTool: ToolDefinition<GlobArgs> = {
  name: 'glob',
  stage: 'locate',
  description: '按路径模式定位文件。支持 *、**、?；返回相对工作区的路径列表。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'glob 模式，如 "src/**/*.ts"' },
      cwd: { type: 'string', description: '搜索起点（相对工作区），默认 "."', default: '.' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    try {
      if (!args.pattern || typeof args.pattern !== 'string') {
        return fail('locate', 'glob', { code: 'INVALID_ARGS', message: 'pattern 必填' });
      }
      let re: RegExp;
      try {
        re = globToRegExp(args.pattern);
      } catch {
        return fail('locate', 'glob', {
          code: 'INVALID_ARGS',
          message: `无法解析 glob：${args.pattern}`,
        });
      }

      const absCwd = await resolveRealInside(ctx.root, args.cwd ?? '.');
      const stat = await fs.stat(absCwd).catch(() => null);
      if (!stat) {
        return fail('locate', 'glob', {
          code: 'NOT_FOUND',
          message: `搜索起点不存在：${args.cwd ?? '.'}`,
        });
      }

      const candidates: string[] = [];
      if (stat.isDirectory()) {
        await collectFiles(absCwd, candidates);
      } else {
        candidates.push(absCwd);
      }

      const toCwdRel = (abs: string): string => {
        const rel = path.relative(absCwd, abs);
        return rel.split(path.sep).join('/');
      };
      const all = candidates.filter((abs) => re.test(toCwdRel(abs)));
      const truncated = all.length > MAX_MATCHES;
      const matches = all.slice(0, MAX_MATCHES).map((abs) => toPosixRel(ctx.root, abs)).sort();

      const header = `[glob] pattern=${args.pattern} cwd=${args.cwd ?? '.'} 命中 ${matches.length}${
        truncated ? `+（已截断至 ${MAX_MATCHES}）` : ''
      }`;
      // 0 命中时给出同名文件的真实位置：小模型常只搜一层就认定文件不存在，
      // 这里直接告诉它答案，避免它在同一模式上反复尝试。
      let hint: string[] = [];
      if (matches.length === 0) {
        const base = args.pattern.split('/').pop() ?? '';
        if (base && !/[*?]/.test(base)) {
          const sameName = candidates
            .filter((abs) => path.basename(abs) === base)
            .slice(0, 5)
            .map((abs) => toPosixRel(ctx.root, abs));
          if (sameName.length > 0) {
            hint = [
              '',
              `同名文件其实在这些位置（直接用 read 读它）：`,
              ...sameName.map((p) => '  ' + p),
            ];
          }
        }
      }
      const text = [header, ...matches, ...hint].join('\n');

      return succeed(
        'locate',
        'glob',
        { pattern: args.pattern, matches, count: matches.length, truncated },
        text,
      );
    } catch (e) {
      if (e instanceof WorkspacePathError) {
        return fail('locate', 'glob', { code: e.code, message: e.message });
      }
      throw e;
    }
  },
};
