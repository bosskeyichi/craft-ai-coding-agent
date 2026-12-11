import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, succeed, type ToolDefinition, type ToolResult } from './types';
import { WorkspacePathError } from '../workspace/safe-path';
import { writeFileAtomic } from '../workspace/atomic-write';
import { ModifyPlanError, planWrite, previewOfWrite } from './preview';
import type { WritePreview } from './types';

interface WriteArgs {
  path: string;
  content: string;
}

/** 文本里最多展示多少行补丁。 */
const TEXT_PATCH_LINES = 40;

function patchExcerpt(preview: WritePreview): string {
  return preview.patch.split('\n').slice(0, TEXT_PATCH_LINES).join('\n');
}

/**
 * 仅用于新建文件。若目标已存在必须失败，改已有文件请用 edit 做精确局部替换。
 *
 * 与 edit 同一套写盘顺序：先算补丁（旧侧为空）→ 预览 → 许可 → atomic-write，
 * 被闸门拒绝时返回 APPROVAL_REJECTED 且不留下任何文件。
 */
export const writeTool: ToolDefinition<WriteArgs> = {
  name: 'write',
  stage: 'modify',
  description: '仅用于新建文件。若目标已存在必须失败，改已有文件请用 edit 做精确局部替换。写盘前产出统一 diff 补丁，可经审批闸门确认。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '新文件路径（相对工作区）' },
      content: { type: 'string', description: '完整文件内容' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    try {
      const plan = await planWrite(ctx.root, args);
      const preview = previewOfWrite(plan);

      if (ctx.writeGate) {
        const decision = await ctx.writeGate.confirm({
          tool: 'write',
          preview,
          args: { ...args } as Record<string, unknown>,
          root: ctx.root,
        });
        if (decision.approved !== true) {
          const reason = decision.note ?? '用户未批准这次落盘';
          return fail('modify', 'write', {
            code: 'APPROVAL_REJECTED',
            message: '人审未通过：' + reason,
            hint: '磁盘没有改动；调整内容后可重新发起，或在会话里开启自动执行',
          });
        }
      }

      await fs.mkdir(path.dirname(plan.absPath), { recursive: true });

      // 新建文件的快照：kind=create，回滚即删除该文件（快照体为空，不占空间）。
      if (ctx.checkpoints) {
        await ctx.checkpoints.capture({
          tool: 'write',
          path: plan.relPath,
          before: '',
          after: plan.after,
          kind: 'create',
          sessionId: ctx.sessionId ?? 'default',
          runId: ctx.runId ?? 'default',
        });
      }

      await writeFileAtomic(plan.absPath, plan.after, ctx.root);

      const bytes = Buffer.byteLength(plan.after, 'utf8');
      const text = [
        '[write] 已创建 ' + plan.relPath + '（' + preview.linesAfter + ' 行，' + bytes + ' 字节，+' +
          preview.additions + ' 行）',
        patchExcerpt(preview),
        '下一步建议：read 校验内容，或 bash 运行验证。',
      ].join('\n');

      return succeed(
        'modify',
        'write',
        {
          path: plan.relPath,
          bytes,
          lines: preview.linesAfter,
          created: true,
          additions: preview.additions,
          deletions: 0,
          hunks: preview.hunks,
          patch: preview.patch,
          patch_truncated: preview.patchTruncated,
        },
        text,
      );
    } catch (e) {
      if (e instanceof ModifyPlanError) {
        return fail('modify', 'write', {
          code: e.code,
          message: e.message,
          ...(e.hint === undefined ? {} : { hint: e.hint }),
        });
      }
      if (e instanceof WorkspacePathError) {
        return fail('modify', 'write', { code: e.code, message: e.message });
      }
      throw e;
    }
  },
};
