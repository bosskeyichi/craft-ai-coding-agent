import { existsSync } from 'node:fs';
import * as path from 'node:path';
import type { Stage, ToolDefinition, ToolResult } from '../tools/types';
import {
  buildStageAliasNotice,
  defaultTools,
  listToolSpecs,
  normalizeStageAliasArgs,
  resolveStageAlias,
  translateFileVerb,
  fileVerbTargets,
} from '../tools/registry';
import type { LLMMessage, LLMProvider, LLMResponse, StreamEvent, TokenUsage } from '../llm/provider';
import { collectStream, streamOf, tapEventsLogged } from '../llm/streaming';
import { buildTrace, type AgentTrace } from './trace';
import { safeNotify, type RunMetricsSink } from './metrics-sink';
import {
  compressMessages,
  DEFAULT_KEEP_RECENT_TURNS,
  estimateMessagesTokens,
  estimateTokens,
} from './context-compress';
import type { EventRecorder } from '../events/recorder';
import { SYSTEM_PROMPT } from './policy';
import { checkLimits, resolveLimits, type LimitConfig } from './limits';
import { computeCost, createPricingTable, type PricingEntry } from './pricing';
import {
  buildConvergenceHint,
  buildRepeatStopHint,
  buildConvergedAnswer,
  detectConvergence,
  detectRepeatedEdit,
  type DecisionStepLike,
} from './repair';

/** 一次上下文压缩的客观记录：用于 trace 与成本分析。 */
export interface ContextCompression {
  tokensBefore: number;
  tokensAfter: number;
  omittedTurns: number[];
  overBudget: boolean;
}

export interface AgentOptions {
  provider: LLMProvider;
  tools: ToolDefinition<any>[];
  /** 工作区根目录 */
  root: string;
  /** 任务描述 */
  task: string;
  /** 最大循环步数，默认 20 */
  maxSteps?: number;
  /**
   * 上下文 token 预算：给了才压缩历史，不给则保持原行为。
   * 对齐 OpenHands condenser——长对话不再越跑越贵。
   */
  contextBudget?: number;
  /** 压缩时保留最近几轮原文，默认 2。 */
  contextKeepTurns?: number;
  /** 覆盖系统提示（测试用） */
  systemPrompt?: string;
  /**
   * 流式事件回调（可选）。提供时优先使用 provider.stream()（未实现则自动回退到 next()），
   * 并把文本增量 / 工具调用决策实时转发出去；不影响 AgentRun 的最终结果。
   */
  onEvent?: (event: StreamEvent) => void;
  /**
   * 每完成一步工具后回调（可选）。只观察已完成的步，不改变 steps / messages / status，
   * 供 Web UI 的 SSE 端点在运行过程中逐步推送轨迹。
   */
  onStep?: (step: AgentStep) => void;
  /**
   * 指标汇（可选）。只观察已完成的 LLM 决策与工具步，回调抛错一律吞掉，
   * 不改变 steps / messages / status；不传时行为与改造前逐字一致。
   */
  metrics?: RunMetricsSink;
  /**
   * 可选：本轮归属的会话标识。只随指标上报（成本按会话分解），
   * 不参与循环决策，也不写入 steps / messages。
   */
  sessionId?: string;
  /**
   * 事件日志（可选）。传入时每个事件先 await append 落库、再调用 onEvent / onStep 推送，
   * 保证「已持久化」是「已渲染」的前置条件，回放才可信。不传时行为与改造前逐字一致。
   */
  events?: EventRecorder;
  /**
   * 可选：运行结束后把 AgentStep[] 导出为 JSON trace（派生视图，不改变 steps 本身）。
   * filePath 仅在 CLI 落盘时使用；内核只负责生成 trace 对象。
   */
  trace?: { filePath?: string };
  /**
   * 可选：本轮之前的历史消息（例如上一轮压缩后的摘要 + 最近轮原文），默认空数组。
   * 不传时 messages 只含本轮任务，行为与改造前逐字一致；内核不在这里做压缩或改写。
   */
  history?: LLMMessage[];
  /**
   * 可选：上一轮的决策摘要（由 buildDecisionSummary 生成）。显式传入时作为 assistant 消息
   * 注入到 messages 最前，让压缩后的上下文仍保留「为什么这么做」；默认不注入，行为不变。
   */
  decisionSummary?: string;
  /**
   * 可选：文件快照口。提供时 edit / write 在落盘前先存一份改动前原文，
   * 供「撤销本次改动」回滚；不传时工具上下文里没有 checkpoints，行为与改造前逐字一致。
   */
  checkpoints?: import('../tools/types').CheckpointRecorder;
  /**
   * 可选：本轮运行 ID。写入快照记录，供按 runId 精确回滚一批改动；
   * 缺省时工具侧记为 'default'，不影响运行结果。
   */
  runId?: string;
  /**
   * 三重熔断上限（可选）：成本 / 墙钟 / 连续格式错误。
   * 不传时用 DEFAULT_LIMITS（3 美元 / 10 分钟 / 连续 3 次），传 0 表示显式关闭该项。
   */
  limits?: Partial<LimitConfig>;
  /** 可选：自定义价目表条目；不传时用 DEFAULT_PRICING_ENTRIES（未定价按 0 且标 priced=false）。 */
  pricing?: PricingEntry[];
}

/**
 * 归一化 token 用量：Provider 给了真实 usage 就直接用；否则按 4 字符 ≈ 1 token 估算，
 * 并标 estimated=true，让指标里「估算值」与「真实值」可区分。
 */
export function resolveUsage(
  usage: TokenUsage | undefined,
  promptTokens: number,
  completion: string | undefined,
): TokenUsage {
  if (usage && Number.isFinite(usage.prompt_tokens) && Number.isFinite(usage.completion_tokens)) {
    return {
      prompt_tokens: Math.max(0, Math.trunc(usage.prompt_tokens)),
      completion_tokens: Math.max(0, Math.trunc(usage.completion_tokens)),
      total_tokens: Math.max(
        0,
        Math.trunc(usage.total_tokens ?? usage.prompt_tokens + usage.completion_tokens),
      ),
      ...(usage.cached_prompt_tokens === undefined
        ? {}
        : { cached_prompt_tokens: Math.max(0, Math.trunc(usage.cached_prompt_tokens)) }),
      estimated: usage.estimated === true,
    };
  }
  const completionTokens = estimateTokens(completion ?? '');
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    estimated: true,
  };
}

/**
 * 只读任务判定：任务只要求「看 / 说 / 查 / 贴」，就不该动文件。
 *
 * 为什么放在代码里而不是只靠提示词：实测小模型（qwen2.5:7b）在
 * 「把 README 里的某段原文贴给我」这种纯展示任务上，仍会调用 edit 并改坏文件。
 * 提示词约束对弱模型不够可靠，所以这里做一层确定性拦截：
 * 命中只读信号且**没有**改写信号时，write/edit 直接返回错误，文件不会被碰。
 *
 * 边界：同时出现改写信号（改/替换/修复…）时判为可写——宁可放行也不误伤真实修改任务。
 */
/** 常见命令名：模型有时会把整条命令当成工具名（如 "/usr/bin/rm"）。 */
const KNOWN_COMMANDS = [
  'rm', 'mv', 'cp', 'mkdir', 'rmdir', 'del', 'erase', 'dir', 'ls', 'cat',
  'echo', 'cd', 'touch', 'type', 'find', 'grep', 'powershell', 'cmd', 'node', 'npm',
];

/** 这个名字看起来像一条命令，而不是工具名？ */
export function looksLikeCommand(name: string): boolean {
  const raw = (name ?? '').trim();
  if (!raw) return false;
  // 绝对/相对路径形态：/usr/bin/rm、./rm、C:\Windows\System32\rm.exe
  if (/^[\\/]/.test(raw)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(raw)) return true;
  if (raw.includes('/') || raw.includes('\\')) return true;
  // 裸命令名（可带扩展名）
  const base = raw.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  return KNOWN_COMMANDS.includes(base);
}

/**
 * 未注册工具的失败结果：必须让模型知道「下一步该写什么」。
 *
 * 问题记录：模型把 /usr/bin/rm 当成工具名调用，旧提示只有一句
 * 「未注册的工具」，模型不知道该换成什么，于是反复试 bash 且每次都 exit 1，
 * 最后收敛停住，用户什么也没得到。
 */
export function unknownToolResult(name: string, stage: Stage): ToolResult {
  const available = defaultTools.map((tool) => tool.name).join('/');
  if (looksLikeCommand(name)) {
    // 取最末一段作为建议的命令名：/usr/bin/rm → rm
    const bare = name.trim().replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/i, '');
    return {
      ok: false,
      stage,
      tool: name,
      error: { code: 'UNKNOWN_TOOL', message: name + ' 是一条命令，不是工具名' },
      text: [
        '[' + name + '] 失败(UNKNOWN_TOOL)：这是一条命令，不是工具名。',
        '请改用 bash 执行：{"tool":"bash","arguments":{"command":"' + bare + ' <文件>"}}',
        '命令必须用裸命令名，不要写 /usr/bin/ 这类 Linux 绝对路径（执行器是 Windows 的 cmd.exe）。',
        '可用工具只有 ' + available + '。',
      ].join('\n'),
    };
  }
  return {
    ok: false,
    stage,
    tool: name,
    error: { code: 'UNKNOWN_TOOL', message: '未注册的工具：' + name },
    text: [
      '[' + name + '] 失败(UNKNOWN_TOOL)：没有这个工具。',
      '可用工具只有 ' + available + '。',
      '文件操作请用 bash（如 rm 文件名 / mv 旧名 新名）。',
    ].join('\n'),
  };
}

const READONLY_PATTERNS = [
  /贴给我/, /告诉我/, /是什么/, /讲什么/, /讲的是什么/, /第\s*\d+\s*条/,
  /在哪一行/, /哪一行/, /有没有/, /列出/, /说明/, /解释/, /查一下/, /原文/,
];
const MUTATING_PATTERNS = [
  /改/, /替换/, /修改/, /新增/, /删除/, /移除/, /修复/, /重命名/, /写入/, /创建/, /添加/,
];

/** 任务是否只读：命中只读信号且无改写信号。纯函数，便于测试。 */
export function isReadOnlyTask(task: string): boolean {
  const text = task ?? '';
  if (MUTATING_PATTERNS.some((re) => re.test(text))) return false;
  return READONLY_PATTERNS.some((re) => re.test(text));
}

/**
 * 社交性输入短路：问候/致谢/寒暄不需要任何工具，直接回答。
 *
 * 为什么要代码层判断而不是只靠提示词：实测 qwen2.5:7b 收到「你好」仍会去调 list_dir，
 * 然后重复 3 次触发收敛，用户只看到一句失败提示。这类输入没有工具价值，
 * 在入口直接返回既省一次模型往返，也杜绝空转。
 *
 * 判定从严：只有整句是纯社交表达才短路；含其它实质内容时不短路。
 */
/**
 * 没有可用模型时给用户的说明。
 *
 * 为什么不做「问候词表 + 固定话术」：词表永远列不完（「你好呀」「哈喽哈」「早上好呀」……），
 * 猜错一次就是答非所问。用户想做什么应当由模型自己判断；模型不可用时，
 * 唯一诚实的做法是如实说明「现在没有可用模型」以及怎么配，而不是假装听懂了。
 */
export const MODEL_UNAVAILABLE_MESSAGE = [
  '当前没有可用的模型，所以我还不能理解你的请求。',
  '请先接入一个模型再发送：',
  '· 本地模型：安装 Ollama 并执行 ollama pull qwen2.5:7b，重启应用后会自动识别；',
  '· 在线模型：在「模型」下拉里选择 OpenAI 兼容服务，填入 Base URL、模型名与 API Key。',
].join('\n');

/** 判断一个错误是否属于「模型不可用」（缺 Key / 连不上 / 无此模型），而不是任务本身失败。 */
export function isModelUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /需要 apiKey|apiKey|ECONNREFUSED|ENOTFOUND|fetch failed|LLM 请求失败 (401|403|404|429|5\d\d)|未知 Provider|not found|model .*not/i.test(
    message,
  );
}

export interface AgentStep {
  index: number;
  stage: Stage | null;
  tool: string;
  args: Record<string, unknown>;
  result: ToolResult;
}

/**
 * 收敛判据的输入投影：把已完成的步映射成「工具 + 参数 + 结果文本」，
 * 供「无进展检测」比较连续结果指纹。纯映射，不改 steps。
 */
export function toConvergenceSteps(steps: AgentStep[]): DecisionStepLike[] {
  return steps.map((step) => ({
    tool: step.tool,
    args: step.args,
    resultText: step.result.text,
  }));
}

/**
 * 死循环收敛的统一判据（实测：同一 read 连续 5 次、read 失败后 list_dir 空转 7 次）：
 *   ① 同文件同参数 edit 达 2 次 —— 沿用既有语义与文案，行为逐字不变；
 *   ② 通用重复调用：同工具同规范化参数达阈值（只读 3 次、edit 2 次）；
 *   ③ 无进展：连续 3 步工具结果文本完全相同（跨工具也算）。
 * 命中任一条即返回提示文案，调用方按「已收工」结束本轮，不再跑满 maxSteps。
 */
/**
 * 「其实已经做完了」判定：写操作成功 + 随后的验证证明改动已落地 + 模型还在继续调工具。
 *
 * 故障 ：把 hello 改成 hi，第二次 edit 已成功（replacements: 1），
 * 紧接的 bash cat 也打印出 hi——证据齐全，但模型没有收工，继续跑到 maxSteps，
 * 最终 status=max_steps、finalMessage 为空，界面显示成「未能找到文件」这类错误结论。
 * 内容明明改对了却报失败，比直接失败更伤信任。
 *
 * 判据刻意保守，三条同时满足才算完成：
 *   ① 最近一次成功的「写」是 edit / write（且确实产生了改动）；
 *   ② 该写操作之后，至少有一条成功步骤，其输出里出现了写入后的新内容（读回/命令回显都算）；
 *   ③ 此时模型还在发起新的工具调用（说明它没自觉收工）。
 * 只认「写之后有新内容回显」这一硬证据，不猜模型的意图。
 */
/**
 * 完成场景的结论：一句话说清「改了哪个文件、改了什么、拿什么证明的」。
 *
 * 刻意不贴工具原始输出：完成时用户要的是结论，不是 grep/read 的机器格式。
 * 证据只保留可复核的最小信息（改动次数 + 验证用的命令），需要细节可以看轨迹。
 */
function buildCompletionSummary(steps: AgentStep[]): string {
  // 取最近一次成功的写操作作为「改了什么」的依据。
  let write: AgentStep | undefined;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.result.ok && (step.tool === 'edit' || step.tool === 'write')) {
      write = step;
      break;
    }
  }
  if (!write) return '任务已完成。';

  const args = write.args as { path?: unknown; new_content?: unknown; content?: unknown };
  const target = typeof args?.path === 'string' ? args.path : '文件';
  const nextRaw = write.tool === 'edit' ? args?.new_content : args?.content;
  const nextText = typeof nextRaw === 'string' ? nextRaw.trim().split(/\r?\n/)[0] : '';
  // 上面已按 result.ok 筛过；这里显式收窄，避免把 ToolFailure 也当成有 data。
  const data = write.result.ok
    ? (write.result.data as { replacements?: number; additions?: number; deletions?: number } | undefined)
    : undefined;

  const lines = [`已完成：${target}${nextText ? ` 现在是「${nextText}」` : ''}`];
  if (write.tool === 'edit' && typeof data?.replacements === 'number') {
    lines.push(`改动 ${data.replacements} 处${typeof data.additions === 'number' ? `（+${data.additions} / -${data.deletions ?? 0}）` : ''}`);
  }
  // 把验证用的命令原文带上，便于用户自己复核。
  const verify = steps
    .slice(steps.indexOf(write) + 1)
    .find((step) => step.result.ok && step.tool === 'bash');
  if (verify) {
    const command = (verify.args as { command?: unknown })?.command;
    if (typeof command === 'string' && command.trim()) lines.push(`验证命令：${command.trim()}（已验证通过）`);
  } else {
    const reader = steps.slice(steps.indexOf(write) + 1).find((step) => step.result.ok && step.tool === 'read');
    if (reader) {
      const readPath = (reader.args as { path?: unknown })?.path;
      if (typeof readPath === 'string') lines.push(`已回读 ${readPath} 确认内容`);
    }
  }
  return lines.join('\n');
}

/**
 * 任务本身是不是「删除/移除」类。
 *
 * 为什么必须有这个判断：删除成功 **不等于** 任务完成。
 * 问题记录：任务是「创建 hsy.txt」，模型写完又把它删了，
 * 而删除完成判定只看「末尾有一次成功的 rm 且文件不存在」，
 * 于是宣布「已成功删除 hsy.txt」—— 用户要的是创建，得到的是一无所有。
 *
 * 只有当用户明确要删的时候，「文件消失了」才能当作完成证据。
 */
export function isDeletionTask(task: string): boolean {
  const text = (task ?? '').toLowerCase();
  if (!text) return false;
  return /删除|删掉|删了|移除|清理掉|去掉|delete|remove|\brm\b|erase/.test(text);
}

/**
 * 本轮「刚创建的文件又被删掉」的矛盾检测。
 *
 * 问题记录：任务「创建 hsy.txt」，模型先 write 成功，
 * 紧接着自己 rm 掉了，内核还报告「已成功删除 hsy.txt」——用户要的是创建。
 *
 * 参考 mini-swe-agent 的设计：完成只能由模型声明，内核不该用
 * 「文件碰巧不存在」去宣布成功。这里同样不宣布任何结论，
 * 只把矛盾如实指出来，让模型和用户都能看见。
 */
export function detectCreatedThenDeleted(steps: AgentStep[]): string | null {
  const created = new Set<string>();
  for (const step of steps) {
    if (step.tool === 'write' && step.result.ok === true) {
      const target = (step.args as { path?: unknown } | undefined)?.path;
      if (typeof target === 'string' && target) created.add(target.trim());
      continue;
    }
    if (step.tool === 'bash' && step.result.ok === true) {
      const data = ('data' in step.result ? step.result.data : undefined) as
        | { command?: unknown }
        | undefined;
      const command = typeof data?.command === 'string'
        ? data.command
        : (step.args as { command?: unknown } | undefined)?.command;
      if (typeof command !== 'string') continue;
      const match = command
        .trim()
        .match(/^(?:rm|del|erase)\s+(?:(?:-{1,2}[\w-]+|\/[a-z]+)\s+)*["']?([^"'\s|&;<>]+)["']?$/i);
      const deleted = match?.[1]?.trim();
      if (deleted && created.has(deleted)) {
        return '本轮刚创建的 ' + deleted + ' 随后又被删除了，这与「创建文件」的目标相反。';
      }
    }
  }
  return null;
}

function detectCompletedEvidence(steps: AgentStep[], root: string, task = ''): { done: boolean; hint: string } {
  // 找最近一次成功的写操作。
  let writeIndex = -1;
  let newContent = '';
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (!step.result.ok) continue;
    if (step.tool !== 'edit' && step.tool !== 'write') continue;
    const data = step.result.data as {
      replacements?: number;
      lines_after?: number;
      rerouted_from?: string;
    } | undefined;
    /*
     * write 改道成 edit 的情况：目标文件已存在，按用户给的内容全量替换，
     * edit 内部已核验落盘。这里直接认定为「改动已生效」——
     * 否则模型会继续重复 write 全部失败，明明改成功了却被判成任务失败
     * （问题记录：hsy.txt 内容已更新，界面却显示「运行失败」）。
     */
    if (data?.rerouted_from === 'write' && step.result.ok) {
      return { done: true, hint: '目标文件已按你给的内容更新完成，不再继续调用工具。' };
    }
    // edit 必须真的替换过（replacements >= 1）；write 只要成功落盘即可。
    if (step.tool === 'edit' && (data?.replacements ?? 0) < 1) continue;
    const args = step.args as { new_content?: unknown; content?: unknown };
    const candidate = step.tool === 'edit' ? args?.new_content : args?.content;
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    writeIndex = i;
    newContent = candidate.trim();
    break;
  }
  if (writeIndex < 0) {
    /*
     * 删除也是「任务已完成」的一种。
     *
     * 问题记录：任务「删除 tB.txt」，文件确实被删掉了，
     * 但完成判定只认 write/edit，于是继续循环、最后收敛成「失败」——
     * 用户看到的是「运行失败」，去资源管理器一看文件根本没了。
     *
     * 这里做真实核验，不靠模型自称：取最后一条 exit 0 的删除类命令，
     * 解析出目标路径，磁盘上确实不存在才算完成。
     */
    /*
     * 只有删除类任务才把「文件没了」当完成证据；否则创建/修改任务会被误判成做完。
     * 同时排除「刚创建又删除」的矛盾情形 —— 那说明过程出了问题，不能算完成。
     */
    const contradiction = detectCreatedThenDeleted(steps);
    const removed = isDeletionTask(task) && !contradiction
      ? detectDeletionEvidence(steps, root)
      : false;
    if (removed) {
      return { done: true, hint: '目标文件已删除并在磁盘上确认不存在，任务已完成，不再继续调用工具。' };
    }
    return { done: false, hint: '' };
  }

  // 写操作之后必须有成功步骤回显了新内容。
  const after = steps.slice(writeIndex + 1);
  if (after.length === 0) return { done: false, hint: '' };
  const proven = after.some((step) => {
    if (!step.result.ok) return false;
    const data = step.result.data as { stdout?: unknown; content?: unknown; numbered?: unknown } | undefined;
    // 只取首行参与比对：多行写入时命令回显通常只显示关键行，逐行全等过于严格。
    const firstLine = newContent.split(/\r?\n/)[0] ?? '';
    const haystacks = [data?.stdout, data?.content, data?.numbered]
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    return firstLine.length > 0 && haystacks.includes(firstLine);
  });
  if (!proven) return { done: false, hint: '' };

  return {
    done: true,
    hint: '改动已生效并被随后的命令/读取验证回显，任务已完成，不再继续调用工具。',
  };
}

/**
 * 删除类命令是否真的生效：最后一条 exit 0 的 rm/del/erase，
 * 其目标在磁盘上确实不存在。
 *
 * 只认最简单的单目标形态（rm x / del x / erase x，允许 -f 之类短选项）；
 * 复杂管道或多目标一律返回 false，宁可判未完成也不谎报。
 */
export function detectDeletionEvidence(steps: AgentStep[], root: string): boolean {
  const last = [...steps].reverse().find((step) => {
    if (step.tool !== 'bash' || step.result.ok !== true) return false;
    const data = step.result.data as { exit_code?: unknown } | undefined;
    return data?.exit_code === 0;
  });
  if (!last) return false;
  /*
   * 优先用工具返回的 data.command（可能是改写后的裸命令），
   * 而不是 args 里的原始命令 —— 模型常写 /usr/bin/rm tB.txt，
   * 原始参数匹配不上「rm x」的形态，会白白判成未完成。
   */
  const data = ('data' in last.result ? last.result.data : undefined) as { command?: unknown } | undefined;
  const raw = typeof data?.command === 'string'
    ? data.command
    : (last.args as { command?: unknown } | undefined)?.command;
  if (typeof raw !== 'string') return false;
  /*
   * 选项要同时认两种写法：
   *   rm -rf x      （Unix 风格，横杠）
   *   del /f /q x   （cmd 风格，斜杠）—— Windows 上命令被翻译成这个形态
   * 只认横杠会让 del /f /q 解析失败，于是「删成功了却判未完成」。
   */
  const match = raw
    .trim()
    .match(/^(?:rm|del|erase)\s+(?:(?:-{1,2}[\w-]+|\/[a-z]+)\s+)*["']?([^"'\s|&;<>]+)["']?$/i);
  if (!match) return false;
  const target = match[1];
  if (!target || target === '.' || target === '..') return false;
  try {
    const absPath = path.resolve(root, target);
    // 必须在工作区内，避免把外部路径当成完成证据。
    const rel = path.relative(root, absPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    return !existsSync(absPath);
  } catch {
    return false;
  }
}

export function detectStepConvergence(
  steps: AgentStep[],
  root = process.cwd(),
  task = '',
): { converged: boolean; hint: string } {
  // 真实失败事实：收敛提示必须说清「为什么卡住」，而不是只建议换个说法。
  const failures = steps.flatMap((step) =>
    step.result.ok === false ? [{ code: step.result.error.code, message: step.result.error.message }] : [],
  );
  /*
   * 完成判定必须在「重复调用」之前。
   *
   * 问题记录：删掉 tB.txt 后，模型又重复执行了同样的命令，
   * 于是「重复收敛」先命中并判成失败 —— 明明文件已经删掉了。
   * 注释一直写着「已经成功完成的情况优先判定」，实现却是反的，
   * 这就是「任务做成了却报失败」的直接原因。
   */
  const completed = detectCompletedEvidence(steps, root, task);
  if (completed.done) {
    return { converged: true, hint: completed.hint };
  }
  const repeatEdit = detectRepeatedEdit(steps, 2);
  if (repeatEdit.repeated) {
    return { converged: true, hint: buildRepeatStopHint(repeatEdit, failures) };
  }
  const general = detectConvergence(toConvergenceSteps(steps));
  if (general.converged) {
    return { converged: true, hint: buildConvergenceHint(general, failures) };
  }
  return { converged: false, hint: '' };
}

export interface AgentRun {
  status: 'completed' | 'max_steps' | 'limit_reached';
  /** 本次运行发生过上下文压缩时的客观记录；未压缩则不带该字段。 */
  compression?: ContextCompression;
  steps: AgentStep[];
  finalMessage?: string;
  messages: LLMMessage[];
  /** 本次运行的任务描述（便于 trace 回放；不参与循环决策）。 */
  task?: string;
  /** 仅当传入 trace 选项时存在；不影响 steps / messages / status。 */
  trace?: AgentTrace;
}

/**
 * 五阶段工具循环：
 * provider 决策 → 执行工具 → 把结构化结果回填进对话 → 再决策，直到 done 或步数耗尽。
 */
export async function runAgent(options: AgentOptions): Promise<AgentRun> {
  const {
    provider,
    tools,
    root,
    task,
    maxSteps = 20,
    systemPrompt = SYSTEM_PROMPT,
    onEvent,
    onStep,
    events,
    metrics,
    sessionId,
    checkpoints,
    runId,
  } = options;

  /**
   * 工具上下文：只在需要时挂字段，未提供快照口时与改造前形状一致。
   * 快照归属优先用显式 runId（Web 层的事件日志 runId），其次退回 sessionId。
   */
  const toolContext = {
    root,
    ...(checkpoints === undefined ? {} : { checkpoints }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(runId === undefined ? {} : { runId }),
  } as const;

  /**
   * 三重熔断状态（借鉴 mini-swe-agent 的 cost_limit / wall_time_limit_seconds /
   * max_consecutive_format_errors）：成本按本轮累计、墙钟从进入循环起算、
   * 格式错误成功一次即清零。判定逻辑在 ./limits.ts，这里只负责喂状态。
   */
  const readOnlyTask = isReadOnlyTask(task);
  const limitConfig = resolveLimits(options.limits);
  const pricingTable = createPricingTable(options.pricing);
  const runStartedAt = Date.now();
  let costUsd = 0;
  let consecutiveFormatErrors = 0;
  /** 上下文压缩预算：不传则不压缩，行为与改造前逐字一致。 */
  const contextBudget = options.contextBudget;
  const contextKeepTurns = options.contextKeepTurns ?? DEFAULT_KEEP_RECENT_TURNS;
  /** 最近一次实际发生的压缩（供 trace 展示，未压缩时为 undefined）。 */
  let lastCompression: ContextCompression | undefined;

  const registry = new Map(tools.map((tool) => [tool.name, tool]));
  const specs = listToolSpecs(tools);
  const messages: LLMMessage[] = [
    ...(options.decisionSummary ? [{ role: 'assistant' as const, content: options.decisionSummary }] : []),
    ...(options.history ?? []),
    { role: 'user', content: task },
  ];
  const steps: AgentStep[] = [];

  /**
   * 统一出口：保持 steps/messages/status 不变，仅按需附带 trace。
   * 传了事件日志时先 await run.end 落库再交回调用方，避免「先渲染后落库」。
   */
  const finish = async (result: Omit<AgentRun, 'task' | 'trace'>): Promise<AgentRun> => {
    /*
     * 结论出口的事实核验。
     *
     * 问题记录：任务「创建 hsy.txt」，模型写完又删掉，
     * 自己还输出 done，结论写着「已创建」。用户对着空目录一头雾水。
     *
     * 内核不该推翻模型的判断（那是越权），但**有义务把事实摆出来** ——
     * 所以这里只在检测到矛盾时追加一句说明，不改 status、不改模型原话。
     */
    const contradiction = detectCreatedThenDeleted(steps);
    const withFact = contradiction && result.finalMessage
      ? {
          ...result,
          finalMessage: result.finalMessage
            + '\n\n⚠ 注意：' + contradiction + ' 磁盘上该文件现在并不存在。',
        }
      : result;
    const base: AgentRun = {
      ...withFact,
      ...(result.compression === undefined && lastCompression !== undefined
        ? { compression: lastCompression }
        : {}),
      task,
    };
    if (events) {
      await events.recordEnd(result.status, {
        steps: steps.length,
        ...(result.finalMessage === undefined ? {} : { finalMessage: result.finalMessage }),
      });
    }
    return options.trace ? { ...base, trace: buildTrace({ ...base, steps }, { task }) } : base;
  };

  if (events) await events.recordStart(task, maxSteps);

  for (let step = 0; step < maxSteps; step += 1) {
    /**
     * 上下文压缩（对齐 OpenHands 的 condenser）：每次查询 LLM 前按 token 预算压缩历史。
     *
     * 之前 compressMessages 写好了却从未被主循环调用——长对话会一轮比一轮贵，
     * 到模型窗口上限还会直接失败。这里在请求前压缩：早期轮次折成摘要行，
     * 最近 keepRecentTurns 轮保留原文，压缩结果只用于本次请求，不回写 messages
     * （回写会永久丢掉原文，影响 trace 与步骤审计）。
     */
    let requestMessages = messages;
    if (contextBudget !== undefined) {
      const compressed = compressMessages(messages, {
        budget: contextBudget,
        keepRecentTurns: contextKeepTurns,
      });
      if (compressed.compressed) {
        requestMessages = compressed.messages;
        lastCompression = {
          tokensBefore: compressed.tokensBefore,
          tokensAfter: compressed.tokensAfter,
          omittedTurns: compressed.omittedTurns,
          overBudget: compressed.overBudget,
        };
      }
    }
    const request = { system: systemPrompt, messages: requestMessages, tools: specs, step };
    // 有 onEvent 或事件日志时统一走流式路径：每个事件先 await 落库，再交给 onEvent。
    const llmStartedAt = Date.now();
    const promptTokens = estimateMessagesTokens(messages) + estimateTokens(systemPrompt);
    let response: LLMResponse;
    try {
      response =
        onEvent || events
          ? await collectStream(tapEventsLogged(streamOf(provider, request), onEvent, events))
          : await provider.next(request);
    } catch (error) {
      // 模型不可用（缺 Key / 连不上 / 无此模型）是环境问题，不是任务失败：
      // 第一步就失败时如实说明并让用户去配模型，而不是继续空转到步数耗尽。
      if (step === 0 && isModelUnavailableError(error)) {
        const detail = error instanceof Error ? error.message : String(error);
        return finish({
          status: 'completed',
          steps,
          finalMessage: MODEL_UNAVAILABLE_MESSAGE + '\n\n（诊断信息：' + detail.slice(0, 200) + '）',
          messages: [
            { role: 'user', content: task },
            { role: 'assistant', content: MODEL_UNAVAILABLE_MESSAGE },
          ],
        });
      }
      throw error;
    }
    const llmDurationMs = Date.now() - llmStartedAt;
    safeNotify(metrics?.onLlmRequest, {
      provider: provider.name,
      ...(provider.model === undefined ? {} : { model: provider.model }),
      ...(sessionId === undefined ? {} : { sessionId }),
      step,
      durationMs: llmDurationMs,
      usage: resolveUsage(response.usage, promptTokens, response.content),
      ...(response.repairNotice === undefined ? {} : { retried: true }),
    });

    // 成本累计：只有拿到真实用量且价目表已配置时才累加，未定价按 0 处理（不猜价）。
    const usage = resolveUsage(response.usage, promptTokens, response.content);
    const cost = computeCost({
      provider: provider.name,
      ...(provider.model === undefined ? {} : { model: provider.model }),
      input_tokens: usage.prompt_tokens,
      output_tokens: usage.completion_tokens,
      ...(usage.cached_prompt_tokens === undefined
        ? {}
        : { cached_input_tokens: usage.cached_prompt_tokens }),
      estimated: usage.estimated,
      table: pricingTable,
    });
    if (cost.priced) costUsd += cost.total_cost_usd;

    /**
     * 连续格式错误计数：模型给出了可解析的决策（工具调用或 done）就清零；
     * 两者都没有说明这次输出既没调工具、也没声明完成——按一次格式错误计。
     * 必须在 done 分支之前更新，否则「空决策」会先被当成 completed 返回，
     * 熔断永远等不到计数（这是本测试发现的真实顺序缺陷）。
     */
    // 「有效决策」= 调了工具，或明确 done，或给出了非空结论文本。
    // 三者皆无（既没调工具、也没说 done、还没内容）才算一次格式错误——
    // 否则模型偶尔的空回复会被误判成熔断，正常收工反而被打断。
    const hasDecision = response.toolCalls.length > 0 || response.done === true || (response.content ?? '').trim() !== '';
    if (hasDecision) {
      consecutiveFormatErrors = 0;
    } else {
      consecutiveFormatErrors += 1;
      // 达到阈值时立即熔断，不再把这一轮当成「正常完成」。
      const formatGate = checkLimits(limitConfig, {
        costUsd,
        elapsedMs: Date.now() - runStartedAt,
        consecutiveFormatErrors,
      });
      if (formatGate.hit) {
        return finish({
          status: 'limit_reached',
          steps,
          finalMessage: formatGate.message ?? '连续格式错误过多，停止。',
          messages,
        });
      }
    }

    if (response.content) {
      messages.push({ role: 'assistant', content: response.content });
    }

    if (response.done || response.toolCalls.length === 0) {
      // 空决策（无工具、无 done、无内容）已在上面计过一次格式错误：
      // 这里必须继续下一轮，让「连续 N 次」真的能累计到阈值，
      // 而不是第一次就当成正常收工返回——否则熔断形同虚设。
      if (!hasDecision) {
        continue;
      }
      return finish({ status: 'completed', steps, finalMessage: response.content, messages });
    }

    for (const call of response.toolCalls) {
      // 阶段名兼容（U1 根治）：仅当「工具名未注册且命中阶段名」时改道到该阶段默认工具；
      // 已注册的工具名一律原样执行，既有语义、步数与测试不受影响。
      const alias = registry.has(call.name) ? null : resolveStageAlias(call.name);
      const aliasTool = alias ? registry.get(alias.tool) : undefined;
      const aliasArgs =
        alias && aliasTool ? normalizeStageAliasArgs(aliasTool, alias.stage, call.arguments) : null;
      const tool = aliasTool ?? registry.get(call.name);
      const callArgs = aliasArgs ? aliasArgs.args : call.arguments;
      const aliasNotice =
        alias && aliasTool && aliasArgs
          ? buildStageAliasNotice(alias, aliasTool.name, aliasArgs.missing)
          : null;

      let result: ToolResult;
      const toolStartedAt = Date.now();

      // 只读任务的硬拦截：不依赖模型自觉，write/edit 一律拒绝，磁盘零改动。
      if (readOnlyTask && (tool?.name === 'write' || tool?.name === 'edit')) {
        result = {
          ok: false,
          stage: 'modify',
          tool: tool.name,
          error: {
            code: 'READONLY_TASK',
            message:
              '这是只读任务（用户只要答案，不要改文件），已拒绝 ' + tool.name + '。' +
              '请直接用 read/grep 拿到信息后，用 done 把答案写进 content。',
          },
          text: [
            '[' + tool.name + '] 拒绝(READONLY_TASK)：这是只读任务，用户只要答案，不要改文件。',
            '你已经通过 read/grep 拿到了内容，现在不要再读同一处，也不要再尝试修改。',
            '下一步必须输出：{"done":true,"content":"<把用户要的答案完整写在这里>"}',
            'content 里要直接给出答案本身（原文/行号/结论），不要只说"我读到了"。',
          ].join('\n'),
        };
        // 与正常步走同一套记录流程：落库 → 回调 → 回灌，保证前端能看到「被拒绝」这一步，
        // 而不是静默跳过（用户需要知道为什么没改文件）。
        const blockedStep: AgentStep = {
          index: steps.length,
          stage: result.stage,
          tool: tool.name,
          args: callArgs,
          result,
        };
        steps.push(blockedStep);
        if (events) await events.recordStep(blockedStep);
        if (onStep) {
          try {
            onStep(blockedStep);
          } catch {
            // 观察者失败不影响内核。
          }
        }
        messages.push({
          role: 'tool',
          content: result.text,
          name: tool.name,
          tool_call_id: call.id,
          result,
        });
        continue;
      }

      // 文件动词兜底：rename/move/copy/delete/mkdir 不是内核工具，但小模型仍会去调。
      // 语义与参数都明确时翻译成等价的 bash 真执行——用户要的是文件被改名，不是一个 UNKNOWN_TOOL。
      const fileVerb = tool ? null : translateFileVerb(call.name, call.arguments);
      if (fileVerb) {
        const bashToolDef = registry.get('bash');
        if (bashToolDef) {
          const verbArgs = { command: fileVerb.command, cwd: '.' };
          try {
            const verbResult = await bashToolDef.run(verbArgs, { ...toolContext });
            // 独立核验：bash 说成功不算数，必须自己看磁盘。
            // 模型曾把文件 mv 到别处却回报「成功」，用户目标路径其实是空的——这种假成功必须拦下。
            const targets = fileVerbTargets(fileVerb);
            let verifyText = '';
            let verifyOk = true;
            if (targets && verbResult.ok) {
              const fsMod = await import('node:fs/promises');
              const pathMod = await import('node:path');
              if (targets.expectPath) {
                const absExpect = pathMod.resolve(root, targets.expectPath);
                const exists = await fsMod.stat(absExpect).then(() => true).catch(() => false);
                if (!exists) {
                  verifyOk = false;
                  verifyText = '\n[核验失败] 命令报告成功，但目标路径 ' + targets.expectPath + ' 并不存在';
                } else {
                  verifyText = '\n[核验通过] ' + targets.expectPath + ' 已存在于磁盘';
                }
              }
              if (targets.gonePath) {
                // Windows 文件系统大小写不敏感：stat('index.json') 会命中 INDEX.json 本身，
                // 因此「原路径是否还在」必须 readdir 精确比较文件名，不能用 stat。
                const absGone = pathMod.resolve(root, targets.gonePath);
                const goneDir = pathMod.dirname(absGone);
                const goneBase = pathMod.basename(absGone);
                const listing = await fsMod.readdir(goneDir).catch(() => [] as string[]);
                const stillThere = listing.includes(goneBase);
                if (targets.expectPath && stillThere) {
                  verifyOk = false;
                  verifyText += '\n[核验失败] 原路径 ' + targets.gonePath + ' 仍然存在，改名没有真正生效';
                } else if (!targets.expectPath && !stillThere) {
                  verifyText = '\n[核验通过] ' + targets.gonePath + ' 已删除';
                } else if (!targets.expectPath && stillThere) {
                  verifyOk = false;
                  verifyText = '\n[核验失败] 命令报告成功，但 ' + targets.gonePath + ' 仍然存在';
                }
              }
            }
            result = {
              ...verbResult,
              ...(verifyOk ? {} : { ok: false as const }),
              ...(verifyText === '' ? {} : { text: fileVerb.notice + '\n' + verbResult.text + verifyText }),
              ...(verifyOk || !targets ? {} : {
                error: { code: 'FILE_VERB_NOT_APPLIED', message: '文件操作未真正生效：' + (verifyText.replace(/\n/g, ' ') || targets.expectPath) },
              }),
            } as ToolResult;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            result = {
              ok: false,
              stage: 'verify',
              tool: 'bash',
              error: { code: 'FILE_VERB_FAILED', message },
              text: `[${call.name}] 翻译为 bash 后执行失败：${message}`,
            };
          }
        } else {
          result = unknownToolResult(call.name, 'verify');
        }
      } else if (!tool) {
        result = unknownToolResult(call.name, 'survey');
      } else if (aliasArgs && aliasArgs.missing.length > 0) {
        // 缺必填参数时不臆造取值：明确回告缺什么，让模型补齐后重来（不伪造执行与验证证据）。
        const missing = aliasArgs.missing.join('、');
        result = {
          ok: false,
          stage: tool.stage,
          tool: tool.name,
          error: {
            code: 'STAGE_ALIAS_MISSING_ARGS',
            message: `阶段名 ${alias ? alias.alias : call.name} 已映射为 ${tool.name}，但缺少必填参数：${missing}`,
          },
          text: `[${tool.name}] 失败(STAGE_ALIAS_MISSING_ARGS)：阶段名已映射为 ${tool.name}，缺少必填参数 ${missing}`,
        };
      } else {
        try {
          result = await tool.run(callArgs, { ...toolContext });

          /*
           * write 目标已存在时的改道兜底（与 translateFileVerb 同一思路）。
           *
           * 问题记录：任务「创建一个 hsy.txt，内容随意」因为文件已存在
           * 一直 write 失败，小模型不会自己改用 edit，最后收敛成「运行失败」，
           * 而磁盘上那个文件是旧内容 —— 用户完全看不懂发生了什么。
           *
           * 用户要的是「这个文件有这段内容」，不是「write 必须新建成功」。
           * 只在**第二次**遇到同一路径的 WRITE_EXISTS 时才改道：第一次先让模型
           * 自己按提示纠正；改道用的是 edit 全量替换，走同一套补丁与快照，可撤销。
           */
          if (
            !result.ok
            && tool.name === 'write'
            && result.error.code === 'WRITE_EXISTS'
          ) {
            const writeArgs = callArgs as { path?: unknown; content?: unknown };
            const targetPath = typeof writeArgs.path === 'string' ? writeArgs.path : '';
            const nextContent = typeof writeArgs.content === 'string' ? writeArgs.content : '';
            const priorHits = steps.filter((step) =>
              step.tool === 'write'
              && step.result.ok === false
              && step.result.error.code === 'WRITE_EXISTS'
              && (step.args as { path?: unknown } | undefined)?.path === targetPath,
            ).length;
            const editTool = registry.get('edit');
            if (targetPath && nextContent && priorHits >= 1 && editTool) {
              const fsMod = await import('node:fs/promises');
              const pathMod = await import('node:path');
              const absTarget = pathMod.resolve(root, targetPath);
              const before = await fsMod.readFile(absTarget, 'utf8').catch(() => null);
              /*
               * 幂等：文件已存在且内容与目标完全一致时，任务其实已经达成。
               * 直接判成功，而不是让 edit 因「没有变化」失败、再被判成任务失败
               * （问题记录：重复写同样内容时，磁盘早就是对的，界面却一直报错）。
               */
              if (before !== null && before === nextContent) {
                result = {
                  ok: true,
                  stage: 'modify',
                  tool: 'write',
                  data: { path: targetPath, rerouted_from: 'write', unchanged: true },
                  text: '[write] 目标文件已存在，且内容与你要写的完全一致，无需修改。',
                };
              } else if (before !== null && before !== '') {
                const rerouted = await editTool.run(
                  { path: targetPath, old_content: before, new_content: nextContent },
                  { ...toolContext },
                );
                if (rerouted.ok) {
                  result = {
                    ...rerouted,
                    // 标记来源：完成判定据此认定「写已经真实落盘」，不必再等回显。
                    data: { ...(rerouted.data as object), rerouted_from: 'write' },
                    text: rerouted.text
                      + '\n[改道说明] 目标文件已存在，write 只用于新建；'
                      + '已按你给的内容用 edit 全量替换（原内容已进快照，可撤销）。',
                  };
                }
              }
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result = {
            ok: false,
            stage: tool.stage,
            tool: tool.name,
            error: { code: 'TOOL_CRASH', message },
            text: `[${tool.name}] 失败(TOOL_CRASH)：${message}`,
          };
        }
      }

      // 说明提示随工具结果一起回填进对话：模型下一轮就能看到「阶段名不是工具名」的正确写法。
      if (aliasNotice) {
        result = { ...result, text: `${result.text}\n${aliasNotice}` };
      }

      safeNotify(metrics?.onToolRun, {
        tool: tool ? tool.name : call.name,
        stage: tool ? tool.stage : null,
        durationMs: Date.now() - toolStartedAt,
        ok: result.ok,
        ...(result.ok ? {} : { errorCode: result.error.code }),
      });

      const step: AgentStep = {
        index: steps.length,
        stage: tool ? tool.stage : null,
        tool: tool ? tool.name : call.name,
        args: callArgs,
        result,
      };
      steps.push(step);
      // 先落库再推送：tool.result 写失败会向上抛，绝不静默跳过。
      if (events) await events.recordStep(step);
      // 只观察已完成的步；异常回调不得影响循环结果。
      if (onStep) {
        try {
          onStep(step);
        } catch {
          // 观察者失败不影响内核：忽略回调异常。
        }
      }
      messages.push({
        role: 'tool',
        content: result.text,
        name: call.name,
        tool_call_id: call.id,
        result,
      });

      // 稳定性收敛（三合一）：重复 edit 2 次 / 同参数只读调用 3 次 / 连续 3 步无进展，
      // 命中任一条立即收工，把「为什么停」写进 finalMessage，避免跑满 maxSteps 空转。
      const convergence = detectStepConvergence(steps, root, task);
      if (convergence.converged) {
        /*
         * 「已完成」与「卡住了」要给不同的答案。
         *
         * 之前两种情况共用 buildConvergedAnswer，它把 grep/read 的原始输出大段贴进结论，
         * 完成场景下就变成「[grep] pattern=hello 命中 1 … 1 | hello」这种既啰嗦又不回答
         * 用户问题的话。完成时用户要知道的是「改好了、改成了什么」，所以这里改用一句
         * 明确的完成结论（带文件与改动摘要），原始证据只在真正卡住时才作为线索给出。
         */
        const evidence = response.content
          ? ''
          : convergence.hint.includes('任务已完成')
            ? buildCompletionSummary(steps)
            : buildConvergedAnswer(toConvergenceSteps(steps));
        /*
         * 完成场景不再追加 convergence.hint：摘要本身已经说明「改好了、验证通过」，
         * 再补一句「改动已生效…不再继续调用工具」是重复，也会让结论显得像系统日志。
         * 卡住场景仍保留 hint——那里需要说清「为什么停」。
         */
        const completedCleanly = convergence.hint.includes('任务已完成');
        const parts = [response.content, evidence, completedCleanly ? '' : convergence.hint].filter(
          (part): part is string => typeof part === 'string' && part.trim() !== '',
        );
        const finalMessage = parts.join('\n\n');
        messages.push({ role: 'assistant', content: finalMessage });
        /*
         * 收敛时结论是内核生成的，这一轮模型那次调用只发了工具（content 为空），
         * 于是 onLlmRequest 里 completion_tokens 记成 0，token 统计少一块——
         * 实测表现是指标里只剩 prompt/total 两类，成本看起来比实际低。
         * 这里把结论本身按同样的估算口径补记一条 completion，保证统计如实反映产出。
         * 只在内核确有产出的文本时补，空结论不记（避免制造 0 值噪音）。
         */
        if (metrics && finalMessage.trim()) {
          safeNotify(metrics.onLlmRequest, {
            provider: provider.name,
            ...(provider.model === undefined ? {} : { model: provider.model }),
            ...(sessionId === undefined ? {} : { sessionId }),
            step: steps.length,
            durationMs: 0,
            usage: {
              prompt_tokens: 0,
              completion_tokens: estimateTokens(finalMessage),
              total_tokens: estimateTokens(finalMessage),
              estimated: true,
            },
          });
        }
        return finish({ status: 'completed', steps, finalMessage, messages });
      }
    }
  }

  /*
   * 跑满步数也要给用户一个结论，不能只留一个 status。
   *
   * 真实缺陷（实测）：两个请求并发编辑同一文件，失败的那轮 edit 返回 EDIT_NO_MATCH，
   * 模型重试后跑满 maxSteps，最终 finalMessage 为 null —— 用户只看到「跑满了步数」，
   * 完全不知道文件被并发改过、改动其实没生效。
   * 这里把「失败的事实」整理成一句可行动的说明；成功但没收工的步骤不冒充结论。
   */
  const failureNotes = steps
    .filter((step) => step.result.ok === false)
    .map((step) => {
      const err = step.result.ok === false ? step.result.error : null;
      return `[${step.tool}] ${err?.code ?? 'FAILED'}：${err?.message ?? ''}`;
    });
  const maxStepsMessage = failureNotes.length > 0
    ? `达到步数上限，本轮未完成。已发生的问题：\n${failureNotes.join('\n')}\n请检查上述步骤后重试。`
    : `达到步数上限，本轮未完成（没有产生明确的结论）。`;
  messages.push({ role: 'assistant', content: maxStepsMessage });
  return finish({ status: 'max_steps', steps, finalMessage: maxStepsMessage, messages });
}
