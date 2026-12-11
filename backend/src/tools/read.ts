import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, succeed, type ToolDefinition, type ToolResult } from './types';
import { collectFiles } from './glob';
import { toPosixRel, WorkspacePathError } from '../workspace/safe-path';
import { resolveRealInside } from '../workspace/real-path';

interface ReadArgs {
  path: string;
  start_line?: number;
  end_line?: number;
}

const MAX_LINES = 2000;

export const readTool: ToolDefinition<ReadArgs> = {
  name: 'read',
  stage: 'understand',
  description:
    '读取文件。输出必须带行号（供定位），同时保留未编号原文 content（供 edit 精确引用）。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径（相对工作区）' },
      start_line: { type: 'number', description: '起始行，1-based，默认 1' },
      end_line: { type: 'number', description: '结束行，包含该行，默认文件末尾' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    try {
      if (!args.path || typeof args.path !== 'string') {
        return fail('understand', 'read', {
          code: 'INVALID_ARGS',
          message: 'path 必填且必须是非空字符串',
        });
      }
      const abs = await resolveRealInside(ctx.root, args.path);
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat) {
        // 直接告诉模型同名文件在哪，而不是让它自己猜目录——
        // 实测小模型只 list_dir 一层就断定文件不存在，然后空转到收敛。
        const base = args.path.split('/').pop() ?? '';
        let hint = '先用 list_dir / glob 确认路径';
        if (base && !/[*?]/.test(base)) {
          const all: string[] = [];
          await collectFiles(ctx.root, all).catch(() => undefined);
          const sameName = all
            .filter((p) => path.basename(p) === base)
            .slice(0, 5)
            .map((p) => toPosixRel(ctx.root, p));
          if (sameName.length > 0) {
            hint = `同名文件其实在这些位置，直接用 read 读：${sameName.join('、')}`;
          }
        }
        return fail('understand', 'read', {
          code: 'NOT_FOUND',
          message: `文件不存在：${args.path}`,
          hint,
        });
      }
      if (stat.isDirectory()) {
        return fail('understand', 'read', {
          code: 'IS_DIRECTORY',
          message: `这是一个目录：${args.path}`,
          hint: '用 list_dir 浏览目录，read 只读文件',
        });
      }

      const raw = await fs.readFile(abs, 'utf8');
      const rawLines = raw.split(/\r?\n/);
      const trailingNewline = raw.endsWith('\n');
      const totalLines = trailingNewline ? rawLines.length - 1 : rawLines.length;
      const rel = toPosixRel(ctx.root, abs);

      if (totalLines === 0) {
        return succeed(
          'understand',
          'read',
          {
            path: rel,
            total_lines: 0,
            start_line: 1,
            end_line: 0,
            content: '',
            numbered: '',
            truncated: false,
          },
          `[read] ${rel} 空文件（0 行）`,
        );
      }

      const start = args.start_line ?? 1;
      const end = args.end_line ?? totalLines;
      if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < start) {
        return fail('understand', 'read', {
          code: 'INVALID_ARGS',
          message: `行号范围非法：start_line=${start}, end_line=${end}`,
        });
      }
      if (start > totalLines) {
        return fail('understand', 'read', {
          code: 'RANGE_OUT_OF_BOUNDS',
          message: `start_line=${start} 超过文件总行数 ${totalLines}`,
        });
      }

      const clampedEnd = Math.min(end, totalLines, start + MAX_LINES - 1);
      const selected = rawLines.slice(start - 1, clampedEnd);
      const width = String(totalLines).length;
      const numbered = selected
        .map((line, i) => `${String(start + i).padStart(width, ' ')} | ${line}`)
        .join('\n');
      const truncated = clampedEnd < end;

      const footer = `[read] ${rel} 行 ${start}-${clampedEnd}/${totalLines}${
        truncated ? '（已截断，可用 start_line/end_line 分段读取）' : ''
      }`;

      return succeed(
        'understand',
        'read',
        {
          path: rel,
          total_lines: totalLines,
          start_line: start,
          end_line: clampedEnd,
          content: selected.join('\n'),
          numbered,
          truncated,
        },
        `${numbered}\n${footer}`,
      );
    } catch (e) {
      if (e instanceof WorkspacePathError) {
        return fail('understand', 'read', { code: e.code, message: e.message });
      }
      throw e;
    }
  },
};
