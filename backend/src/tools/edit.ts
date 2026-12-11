import { fail, succeed, type ToolDefinition, type ToolResult } from './types';
import { WorkspacePathError } from '../workspace/safe-path';
import { writeFileAtomic } from '../workspace/atomic-write';
import { ModifyPlanError, planEdit, previewOfEdit } from './preview';
import type { WritePreview } from './types';

interface EditArgs {
  path: string;
  old_content: string;
  new_content: string;
  replace_all?: boolean;
}

/** 文本里最多展示多少行补丁：模型能看到改了什么，又不至于把上下文塞满。 */
const TEXT_PATCH_LINES = 40;

function patchExcerpt(preview: WritePreview): string {
  return preview.patch.split('\n').slice(0, TEXT_PATCH_LINES).join('\n');
}

/**
 * 精确局部替换。
 *
 * 落盘顺序固定为「先算补丁 → 再预览 → 拿到许可 → 最后 atomic-write」：
 * - 预览（WritePreview）用统一 diff 描述改动，模型与人看到的是同一份证据；
 * - ctx.writeGate 存在时必须先确认；被拒绝返回 APPROVAL_REJECTED 且磁盘零改动；
 * - 没有闸门时仍然产出预览并写盘（与改造前行为兼容），但补丁一定会回给模型。
 */
export const editTool: ToolDefinition<EditArgs> = {
  name: 'edit',
  stage: 'modify',
  description:
    '对已有文件做精确局部替换。old_content 必须逐字来自最近一次 read 的 content；未命中或多次命中会失败并提示重试。返回统一 diff 补丁，写盘前可经审批闸门确认。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '已有文件路径' },
      old_content: { type: 'string', description: '要替换的原文，必须逐字一致' },
      new_content: { type: 'string', description: '替换后的新内容' },
      replace_all: {
        type: 'boolean',
        description: 'old_content 命中多处时是否全部替换，默认 false',
        default: false,
      },
    },
    required: ['path', 'old_content', 'new_content'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    try {
      const plan = await planEdit(ctx.root, args);
      const preview = previewOfEdit(plan);

      if (ctx.writeGate) {
        const decision = await ctx.writeGate.confirm({
          tool: 'edit',
          preview,
          args: { ...args } as Record<string, unknown>,
          root: ctx.root,
        });
        if (decision.approved !== true) {
          const reason = decision.note ?? '用户未批准这次落盘';
          return fail('modify', 'edit', {
            code: 'APPROVAL_REJECTED',
            message: '人审未通过：' + reason,
            hint: '磁盘没有改动；修改补丁后可重新发起，或在会话里开启自动执行',
          });
        }
      }

      // 快照在写盘之前采集：存的是 plan.before（改动前原文），
      // 因此撤销时把快照原样写回即可逐字还原，不依赖任何序列化转换。
      if (ctx.checkpoints) {
        await ctx.checkpoints.capture({
          tool: 'edit',
          path: plan.relPath,
          before: plan.before,
          after: plan.after,
          kind: 'update',
          sessionId: ctx.sessionId ?? 'default',
          runId: ctx.runId ?? 'default',
        });
      }

      await writeFileAtomic(plan.absPath, plan.after, ctx.root);

      const text = [
        '[edit] ' + plan.relPath + ' 替换 ' + plan.replacements + ' 处（eol=' + plan.eol + '，行数 ' +
          preview.linesBefore + ' → ' + preview.linesAfter + '，+' + preview.additions + ' / -' + preview.deletions + '）',
        patchExcerpt(preview),
        '下一步：用 bash 运行验证；exit_code 非 0 则回到 edit。',
      ].join('\n');

      return succeed(
        'modify',
        'edit',
        {
          path: plan.relPath,
          replacements: plan.replacements,
          eol: plan.eol,
          lines_before: preview.linesBefore,
          lines_after: preview.linesAfter,
          additions: preview.additions,
          deletions: preview.deletions,
          hunks: preview.hunks,
          patch: preview.patch,
          patch_truncated: preview.patchTruncated,
        },
        text,
      );
    } catch (e) {
      if (e instanceof ModifyPlanError) {
        return fail('modify', 'edit', {
          code: e.code,
          message: e.message,
          ...(e.hint === undefined ? {} : { hint: e.hint }),
        });
      }
      if (e instanceof WorkspacePathError) {
        return fail('modify', 'edit', { code: e.code, message: e.message });
      }
      throw e;
    }
  },
};
