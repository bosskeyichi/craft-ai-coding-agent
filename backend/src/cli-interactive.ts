import { runAgent } from './agent/loop';
import type { AgentRun } from './agent/loop';
import type { LLMMessage, LLMProvider, StreamEvent } from './llm/provider';
import type { ToolDefinition } from './tools/types';
import {
  appendTurn,
  createSession,
  makeTurnRecord,
  readSessionFile,
  summarizeSession,
  writeSessionFile,
} from './session-store';
import type { SessionRecord, SessionTurnRecord } from './session-store';

/** 结束交互会话的命令（大小写不敏感，忽略首尾空白）。 */
export const EXIT_COMMANDS = ['/exit', '/quit', ':q'];

/** 可注入的输出端，默认 console.log；测试用它断言，不污染 stdout。 */
export interface InteractiveOutput {
  log(line: string): void;
}

export interface InteractiveSessionOptions {
  /** 每轮新建 Provider：避免有状态 Provider 把上一轮内部阶段带到下一轮。 */
  createProvider: () => LLMProvider;
  tools: ToolDefinition<any>[];
  root: string;
  maxSteps?: number;
  /** 三重熔断上限（成本/墙钟/连续格式错误）；不传用内核默认。 */
  limits?: Partial<import('./agent/limits').LimitConfig>;
  /** 逐行输入源，默认由 CLI 传 stdin；测试注入数组。 */
  input: AsyncIterable<string>;
  output?: InteractiveOutput;
  /** 每轮的流式事件出口；不提供则不使用流式（与一次性模式的 --no-stream 一致）。 */
  createOnEvent?: () => ((event: StreamEvent) => void) | undefined;
  /** 每轮是否生成 AgentStep trace；提供时 run.trace 可用。 */
  trace?: { filePath?: string };
  /**
   * 每轮 runAgent 结束后的回调（含失败轮次之外的正常轮次），
   * 用于 CLI 按轮次落盘 trace；异常只打印，不中断会话。
   */
  onRunComplete?: (run: AgentRun, index: number) => void | Promise<void>;
  /** 可选：会话文件路径。提供时每轮结束后原子落盘（不提供则不产生任何文件）。 */
  sessionPath?: string;
  /** 可选：从历史会话恢复，打印摘要后继续接收新输入；新轮次续写到同一文件。 */
  resume?: { path: string };
}

export type InteractiveTurnStatus = 'completed' | 'max_steps' | 'limit_reached' | 'error';

export interface InteractiveTurn {
  /** 从 1 开始的轮次序号，只统计真正执行过 runAgent 的输入。 */
  index: number;
  task: string;
  status: InteractiveTurnStatus;
  /** 本轮工具步骤数。 */
  steps: number;
  /** 本轮最终消息（error 时为错误信息）。 */
  message: string;
}

export interface InteractiveSessionResult {
  turns: InteractiveTurn[];
  /** 正常结束（/exit、/quit、:q、EOF）恒为 0。 */
  exitCode: number;
  /** 结束原因，便于断言与日志。 */
  endedBy: 'exit_command' | 'eof';
}

/** 判断一行是否为退出命令。 */
export function isExitCommand(line: string): boolean {
  return EXIT_COMMANDS.includes(line.trim().toLowerCase());
}

/** 判断一行是否应被忽略（空行 / 仅空白）。 */
export function isIgnorableLine(line: string): boolean {
  return line.trim().length === 0;
}

/**
 * 交互式会话：逐行读取输入 → 每行作为一次任务交给 runAgent → 打印结果 → 继续。
 * 单轮失败不终止会话；退出命令与 EOF 都以退出码 0 结束。
 */
export async function runInteractiveSession(
  options: InteractiveSessionOptions,
): Promise<InteractiveSessionResult> {
  const { createProvider, tools, root, maxSteps = 20, input } = options;
  const log = options.output?.log ?? ((line: string) => console.log(line));
  const turns: InteractiveTurn[] = [];

  // 会话文件是可选的周边能力：不传 sessionPath/resume 时不触碰文件系统。
  const persistPath = options.sessionPath ?? options.resume?.path;
  let session: SessionRecord | null = null;
  const saveTurn = async (turn: SessionTurnRecord): Promise<void> => {
    if (!persistPath) return;
    session = appendTurn(session ?? createSession(), turn);
    try {
      await writeSessionFile(persistPath, session);
    } catch (error) {
      // 会话落盘失败不影响本轮结果，只提示一次原因。
      const message = error instanceof Error ? error.message : String(error);
      log(`会话写入失败：${message}`);
    }
  };

  if (options.resume) {
    const loaded = await readSessionFile(options.resume.path);
    session = loaded ?? createSession();
    if (loaded) {
      for (const line of summarizeSession(loaded)) log(line);
      log(`已恢复 ${loaded.turns.length} 轮历史，可继续输入新任务。`);
    } else {
      log(`未找到历史会话 ${options.resume.path}，按新会话继续。`);
    }
  }

  log('进入交互式会话：输入任务后回车执行；/exit、/quit、:q 或 Ctrl+D 结束。');

  // 恢复时轮次号接着历史继续递增，保证同一文件内编号唯一。
  const baseIndex = session?.turns.length ?? 0;

  /**
   * 跨轮对话历史：把每一轮的「用户任务」与「最终结论」按顺序累积成 LLMMessage[]，
   * 下一轮通过 runAgent({ history }) 注入，模型才能理解「刚才那个文件」「继续改」这类指代。
   *
   * 边界（与 runAgent 的 history 语义一致）：
   * - 只保留用户任务与助手结论，不回放工具调用细节：工具结果属于单轮证据，
   *   跨轮堆叠会迅速吃满上下文，也会让模型误以为那些步骤属于本轮。
   * - 恢复历史会话时同样重建这段上下文（用每轮的 task/message），
   *   因此 resume 之后模型也知道之前聊过什么，而不只是打印一份摘要给用户看。
   */
  const history: LLMMessage[] = [];
  if (options.resume && session) {
    for (const turn of session.turns) {
      history.push({ role: 'user', content: turn.task });
      if (turn.message) history.push({ role: 'assistant', content: turn.message });
    }
  }

  for await (const rawLine of input) {
    const line = rawLine.trim();
    if (isExitCommand(line)) {
      log('会话结束。');
      return { turns, exitCode: 0, endedBy: 'exit_command' };
    }
    if (isIgnorableLine(line)) continue;

    const index = baseIndex + turns.length + 1;
    log(`[轮次 ${index}] 任务：${line}`);

    const onEvent = options.createOnEvent?.();
    try {
      const run = await runAgent({
        provider: createProvider(),
        tools,
        root,
        task: line,
        maxSteps,
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        // 跨轮上下文：前面轮次的任务与结论，让「继续」「刚才那个文件」有指代对象。
        ...(history.length > 0 ? { history: [...history] } : {}),
        ...(onEvent ? { onEvent } : {}),
        ...(options.trace ? { trace: options.trace } : {}),
      });

      if (options.onRunComplete) {
        try {
          await options.onRunComplete(run, index);
        } catch (error) {
          // trace 落盘失败只影响该轮的附带产物，不中断会话。
          const message = error instanceof Error ? error.message : String(error);
          log(`trace 写入失败：${message}`);
        }
      }

      for (const step of run.steps) {
        const outcome = step.result.ok ? 'ok' : step.result.error.code;
        log(`[${step.index + 1}] ${step.tool} -> ${outcome}`);
      }

      if (run.status === 'completed') {
        const message = run.finalMessage ?? '';
        log(`完成：${message}`);
        turns.push({ index, task: line, status: 'completed', steps: run.steps.length, message });
        history.push({ role: 'user', content: line });
        if (message) history.push({ role: 'assistant', content: message });
        await saveTurn(makeTurnRecord(index, line, 'completed', run.steps.length, message));
      } else {
        log(`达到 maxSteps=${maxSteps}，本轮未完成`);
        turns.push({ index, task: line, status: 'max_steps', steps: run.steps.length, message: '' });
        history.push({ role: 'user', content: line });
        await saveTurn(makeTurnRecord(index, line, 'max_steps', run.steps.length, ''));
      }
    } catch (error) {
      // 单轮异常只影响这一轮：打印后继续等待下一行输入。
      const message = error instanceof Error ? error.message : String(error);
      log(`错误：${message}`);
      turns.push({ index, task: line, status: 'error', steps: 0, message });
      await saveTurn(makeTurnRecord(index, line, 'error', 0, message));
    }
  }

  log('输入结束，会话退出。');
  return { turns, exitCode: 0, endedBy: 'eof' };
}
