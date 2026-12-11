import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, succeed, type ToolDefinition, type ToolResult } from './types';
import { toPosixRel, WorkspacePathError } from '../workspace/safe-path';
import { resolveRealInside } from '../workspace/real-path';
import { globToRegExp } from './glob';

const SKIP = new Set(['.git', 'node_modules', 'dist', 'coverage']);
const MAX_FILE_BYTES = 1_000_000;
const MAX_WALK_FILES = 20000;

interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

async function collectFiles(dir: string, acc: string[]): Promise<void> {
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

interface GrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  ignore_case?: boolean;
  max_results?: number;
}

export const grepTool: ToolDefinition<GrepArgs> = {
  name: 'grep',
  stage: 'locate',
  description: '按内容搜索代码。输出 path:line: text，行号可直接用于 read 的 start_line/end_line。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式' },
      path: { type: 'string', description: '搜索范围（文件或目录），默认 "."', default: '.' },
      glob: { type: 'string', description: '可选的文件名过滤，如 "*.ts"' },
      ignore_case: { type: 'boolean', description: '是否忽略大小写，默认 false', default: false },
      max_results: { type: 'number', description: '最大命中数，默认 200', default: 200 },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    try {
      if (!args.pattern || typeof args.pattern !== 'string') {
        return fail('locate', 'grep', { code: 'INVALID_ARGS', message: 'pattern 必填' });
      }
      let re: RegExp;
      try {
        re = new RegExp(args.pattern, args.ignore_case ? 'i' : '');
      } catch {
        return fail('locate', 'grep', {
          code: 'INVALID_ARGS',
          message: `无法解析正则：${args.pattern}`,
        });
      }

      const absTarget = await resolveRealInside(ctx.root, args.path ?? '.');
      const stat = await fs.stat(absTarget).catch(() => null);
      if (!stat) {
        return fail('locate', 'grep', {
          code: 'NOT_FOUND',
          message: `搜索路径不存在：${args.path ?? '.'}`,
        });
      }

      const files: string[] = [];
      if (stat.isDirectory()) {
        await collectFiles(absTarget, files);
      } else {
        files.push(absTarget);
      }

      const nameFilter = args.glob ? globToRegExp(args.glob) : null;
      const limit = Math.max(1, args.max_results ?? 200);
      const matches: GrepMatch[] = [];
      let truncated = false;

      for (const abs of files) {
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        const rel = toPosixRel(ctx.root, abs);
        if (nameFilter && !nameFilter.test(path.basename(rel))) continue;

        let fileStat;
        try {
          fileStat = await fs.stat(abs);
        } catch {
          continue;
        }
        if (fileStat.size > MAX_FILE_BYTES) continue;

        let content: string;
        try {
          content = await fs.readFile(abs, 'utf8');
        } catch {
          continue;
        }
        if (content.includes('\u0000')) continue;

        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          if (re.test(line)) {
            matches.push({ path: rel, line: i + 1, text: line });
            if (matches.length >= limit) {
              truncated = true;
              break;
            }
          }
        }
      }

      // 命中文件数是要紧信息：用户说「把 hello 改成 hi」却没指定文件时，
      // 模型必须看到「命中了 N 个文件」才知道目标不唯一、该先问而不是随便挑一个改。
      const perFile = new Map<string, number>();
      for (const m of matches) perFile.set(m.path, (perFile.get(m.path) ?? 0) + 1);
      const fileCount = perFile.size;
      const topFiles = [...perFile.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([p, c]) => p + '(' + c + ')')
        .join('、');
      const header = `[grep] pattern=${args.pattern} 命中 ${matches.length}${
        truncated ? `+（已截断至 ${limit}）` : ''
      }，分布在 ${fileCount} 个文件`;
      // 目标不唯一的明确提示：这是「先问」还是「直接改」的分水岭。
      const ambiguity =
        fileCount > 1
          ? `\n[提示] 命中分布在 ${fileCount} 个文件（${topFiles}${fileCount > 5 ? ' 等' : ''}）。`
            + '如果用户没指定要改哪个文件，不要自己挑一个改——请把候选列出来问用户。'
          : '';
      const body = matches.map((m) => `${m.path}:${m.line}: ${m.text}`);
      const text = [header + ambiguity, ...body].join('\n');

      return succeed(
        'locate',
        'grep',
        { pattern: args.pattern, matches, count: matches.length, truncated },
        text,
      );
    } catch (e) {
      if (e instanceof WorkspacePathError) {
        return fail('locate', 'grep', { code: e.code, message: e.message });
      }
      throw e;
    }
  },
};
