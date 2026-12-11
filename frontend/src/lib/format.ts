import type { AgentTrace, WebVerification } from '../api/client';

/** 统一把未知值转成可读文本：字符串原样，其余 JSON 缩进两格。 */
export function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/**
 * 从 steps 推导验证结果：与后端 extractVerification 同规则（取最后一个 bash 步）。
 * 回放没有 /api/run 的 verification 字段，因此按 trace 自身数据重算。
 */
export function verificationFromTrace(trace: AgentTrace): WebVerification | null {
  const steps = trace.steps ?? [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.tool !== 'bash') continue;
    if (!step.result.ok) {
      return {
        command: typeof step.args.command === 'string' ? step.args.command : '',
        exit_code: -1,
        stdout: '',
        stderr: step.result.error?.message ?? '',
        timed_out: false,
      };
    }
    const data = (step.result.data ?? {}) as {
      command?: string;
      exit_code?: number;
      stdout?: string;
      stderr?: string;
      timed_out?: boolean;
    };
    return {
      command: data.command ?? (typeof step.args.command === 'string' ? step.args.command : ''),
      exit_code: typeof data.exit_code === 'number' ? data.exit_code : -1,
      stdout: data.stdout ?? '',
      stderr: data.stderr ?? '',
      timed_out: data.timed_out === true,
    };
  }
  return null;
}

/** 阶段分布一行文本：survey×1 ／ understand×2 … */
export function stageLine(summary: AgentTrace['summary'] | undefined): string {
  const byStage = summary?.byStage ?? {};
  return Object.keys(byStage)
    .map((key) => `${key}×${byStage[key]}`)
    .join(' ／ ');
}

/** 行数：空文件单独说明，避免显示 0 行造成误解。 */
export function lineCountLabel(content: string): string {
  return content === '' ? '空文件' : `${content.split('\n').length} 行`;
}
