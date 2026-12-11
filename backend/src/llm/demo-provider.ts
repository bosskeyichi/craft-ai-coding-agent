import type { LLMProvider, LLMRequest, LLMResponse, StreamEvent, ToolCall } from './provider';
import type { ToolResult } from '../tools/types';
import { eventsFromResponse } from './streaming';

export interface DemoProviderOptions {
  /** 要修改的目标文件（相对工作区） */
  target: string;
  /** 必须逐字出现在 read.data.content 中的片段 */
  find: string;
  /** 替换后的新片段 */
  replace: string;
  /** 验证命令，默认 `node <target>` */
  verifyCommand?: string;
}

let demoSeq = 0;
function call(name: string, args: Record<string, unknown>): ToolCall {
  demoSeq += 1;
  return { id: `demo_${demoSeq}`, name, arguments: args };
}

/**
 * 可复现的“真·数据流”假模型：
 * 1. list_dir 浏览；
 * 2. read 读取目标文件；
 * 3. 从 read.data.content 中确认 find 存在，并以它为 edit.old_content；
 * 4. bash 验证；
 * 5. 根据 bash.data.exit_code 决定收工或失败。
 */
export class DemoProvider implements LLMProvider {
  readonly name = 'demo';
  private phase: 'survey' | 'read' | 'edit' | 'verify' | 'done' = 'survey';
  readonly requests: LLMRequest[] = [];

  constructor(private readonly options: DemoProviderOptions) {}

  private lastToolResult(request: LLMRequest): ToolResult | undefined {
    for (let i = request.messages.length - 1; i >= 0; i -= 1) {
      const message = request.messages[i];
      if (message.role === 'tool' && message.result) {
        return message.result;
      }
    }
    return undefined;
  }

  /**
   * 流式扩展：复用 next() 的确定性决策，再展开为 text* → tool_call* → done。
   * 与非流式路径共用同一份决策逻辑，保证两者结果一致。
   */
  async *stream(request: LLMRequest): AsyncGenerator<StreamEvent> {
    yield* eventsFromResponse(await this.next(request));
  }

  async next(request: LLMRequest): Promise<LLMResponse> {
    this.requests.push(request);

    switch (this.phase) {
      case 'survey': {
        this.phase = 'read';
        return { toolCalls: [call('list_dir', { path: '.' })] };
      }
      case 'read': {
        const last = this.lastToolResult(request);
        if (!last || !last.ok) {
          return { toolCalls: [], done: true, content: '浏览阶段失败，停止。' };
        }
        this.phase = 'edit';
        return { toolCalls: [call('read', { path: this.options.target })] };
      }
      case 'edit': {
        const last = this.lastToolResult(request);
        if (!last || !last.ok) {
          return { toolCalls: [], done: true, content: '读取阶段失败，停止。' };
        }
        const data = last.data as { content?: string };
        const content = data.content ?? '';
        if (!content.includes(this.options.find)) {
          return {
            toolCalls: [],
            done: true,
            content: `read 输出中找不到目标片段，未做修改：${this.options.find}`,
          };
        }
        this.phase = 'verify';
        // 关键：old_content 逐字取自上游 read.data.content 中确认存在的片段。
        return {
          toolCalls: [
            call('edit', {
              path: this.options.target,
              old_content: this.options.find,
              new_content: this.options.replace,
            }),
          ],
        };
      }
      case 'verify': {
        const last = this.lastToolResult(request);
        if (!last || !last.ok) {
          return { toolCalls: [], done: true, content: '编辑阶段失败，停止。' };
        }
        this.phase = 'done';
        return {
          toolCalls: [
            call('bash', {
              command: this.options.verifyCommand ?? `node ${this.options.target}`,
            }),
          ],
        };
      }
      default: {
        const last = this.lastToolResult(request);
        const data = (last && last.ok ? last.data : {}) as {
          exit_code?: number;
          stdout?: string;
        };
        const passed = data.exit_code === 0;
        return {
          toolCalls: [],
          done: true,
          content: passed
            ? `验证通过，exit code: 0\n${(data.stdout ?? '').trim()}`
            : `验证失败，exit code: ${String(data.exit_code)}`,
        };
      }
    }
  }
}
