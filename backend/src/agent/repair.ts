/**
 * 决策容错与稳定性修补（实测发现：本地 7B 模型 JSON 决策不稳）。
 *
 * 本模块只提供纯函数：JSON 决策抽取与修复、一次重试提示、重复 edit 收敛检测、
 * 决策摘要生成。不读时钟、不发网络、不执行工具、不改五阶段七工具边界。
 */

import type { ToolResult } from '../tools/types';

/** 继续调用工具的决策。 */
export interface ToolDecision {
  kind: 'tool';
  tool: string;
  arguments: Record<string, unknown>;
}

/** 任务完成的决策。 */
export interface DoneDecision {
  kind: 'done';
  content: string;
}

export type Decision = ToolDecision | DoneDecision;

/** 无决策原因：空文本 / 无 JSON 迹象 / JSON 语法坏 / 形状不符合协议。 */
export type ParseFailReason = 'empty' | 'no_json' | 'invalid_json' | 'unknown_shape';

export interface ParseDecisionResult {
  decision: Decision | null;
  /** 抽取到的 JSON 候选文本（诊断用）。 */
  candidate: string | null;
  /** 是否经过容错修复才解析成功。 */
  repaired: boolean;
  reason?: ParseFailReason;
}

/**
 * 抽取模型文本里的 JSON 候选：代码块优先，其次第一段 '{' 到最后一个 '}'；
 * 若文本被截断没有 '}'，则从 '{' 取到末尾，交给 repairJson 补全（半 JSON 容错）。
 */
export function extractCandidate(raw: string): string | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  if (start === -1) return null;
  const end = body.lastIndexOf('}');
  const candidate = end > start ? body.slice(start, end + 1) : body.slice(start);
  return candidate.trim() || null;
}

/**
 * 保守修复半 JSON：仅在出现单引号 JSON 特征时把单引号换成双引号；
 * 扫描字符串与括号栈，补齐未闭合的引号与括号，去掉尾随逗号。
 * 不做语义猜测，不修改合法内容里的撇号。
 */
export function repairJson(candidate: string): string | null {
  if (!candidate || !candidate.trim()) return null;
  let text = candidate.trim();
  // 无 JSON 结构迹象（花括号/方括号）时不臆造，直接返回 null。
  if (text.indexOf('{') === -1 && text.indexOf('[') === -1) return null;

  // 全单引号且没有双引号、至少两对引号时，视为模型用单引号写了 JSON。
  if (text.indexOf('"') === -1 && (text.match(/'/g) ?? []).length >= 4) {
    text = text.replace(/'/g, '"');
  }

  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (const ch of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      if (stack.length > 0) stack.pop();
    }
  }

  if (inString) text += '"';
  text = text.replace(/,\s*([}\]])/g, '$1');
  text = text.replace(/,\s*$/, '');
  while (stack.length > 0) {
    const open = stack.pop();
    text += open === '{' ? '}' : ']';
  }
  return text;
}

/** 常见命令名：用于识别「把命令写成键名」的畸形决策。 */
const COMMAND_KEYS = new Set([
  'rm', 'mv', 'cp', 'mkdir', 'rmdir', 'del', 'erase', 'dir', 'ls', 'cat',
  'echo', 'touch', 'type', 'find', 'grep', 'node', 'npm',
]);

/** 这个键看起来像命令（/usr/bin/rm、rm、C:\...\rm.exe）？ */
function looksLikeCommandKey(key: string): boolean {
  const raw = (key ?? '').trim();
  if (!raw) return false;
  if (/^[\\/]/.test(raw)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(raw)) return true;
  if (raw.includes('/') || raw.includes('\\')) return true;
  return COMMAND_KEYS.has(raw.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase());
}

/**
 * 参数是否可以安全拼进命令行。
 * 只拒绝 shell 元字符：允许中文、空格、点、横线等正常文件名。
 */
function isSafeShellArg(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (v.length > 260) return false;
  return !/[;&|<>$`'"\\\r\n\t]/.test(v);
}

/**
 * 兼容「把命令写成键名」的畸形决策。
 *
 * 问题记录：模型想删 hi.html，却输出
 *   {"usr/bin/rm": "hi.html", "cwd": ".", "timeout_ms": 120000}
 * 这是把命令当成了字段名。意图其实很明确，之前只能报「不是合法决策」，
 * 用户什么也没得到。这里在**模式足够明确**时把它还原成 bash 命令。
 *
 * 严格条件（缺一不可，避免误判）：
 *   · 对象恰好一个键；
 *   · 键形如命令（含路径分隔符，或在命令白名单里）；
 *   · 值是单段字符串，且不含任何 shell 元字符。
 */
function inferCommandDecision(
  obj: Record<string, unknown>,
  candidate: string,
  repaired: boolean,
): ParseDecisionResult | null {
  /*
   * 允许这些已知参数键共存：实测的真实形态就是
   * {"usr/bin/rm": "hi.html", "cwd": ".", "timeout_ms": 120000}
   * —— 命令键 + bash 自己的参数。要求「恰好一个键」会把案例全部拒之门外。
   */
  const KNOWN_PARAM_KEYS = new Set(['cwd', 'timeout_ms', 'timeoutms', 'timeout', 'shell']);
  const commandKeys = Object.keys(obj).filter(
    (key) => !KNOWN_PARAM_KEYS.has(key.toLowerCase()) && looksLikeCommandKey(key),
  );
  if (commandKeys.length !== 1) return null;
  const key = commandKeys[0];
  const value = obj[key];
  if (typeof value !== 'string') return null;
  if (!looksLikeCommandKey(key) || !isSafeShellArg(value)) return null;
  const bare = key.trim().replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/i, '').trim();
  if (!bare) return null;
  return {
    decision: { kind: 'tool', tool: 'bash', arguments: { command: bare + ' ' + value.trim() } },
    candidate,
    repaired: true,
  };
}

function normalizeDecision(parsed: unknown, candidate: string, repaired: boolean): ParseDecisionResult {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { decision: null, candidate, repaired, reason: 'unknown_shape' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.done === true) {
    return {
      decision: { kind: 'done', content: typeof obj.content === 'string' ? obj.content : candidate },
      candidate,
      repaired,
    };
  }
  if (typeof obj.tool === 'string' && obj.tool.length > 0) {
    const value = obj.arguments;
    const args =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    return { decision: { kind: 'tool', tool: obj.tool, arguments: args }, candidate, repaired };
  }
  const inferred = inferCommandDecision(obj, candidate, repaired);
  if (inferred) return inferred;
  return { decision: null, candidate, repaired, reason: 'unknown_shape' };
}

/**
 * 解析模型文本为决策：先严格 JSON.parse，失败再尝试保守修复。
 * 保留既有语义：无 JSON 迹象时 decision=null，由调用方按原协议当作最终消息。
 */
export function parseDecision(rawInput: string): ParseDecisionResult {
  const raw = (rawInput ?? '').trim();
  if (!raw) return { decision: null, candidate: null, repaired: false, reason: 'empty' };

  const candidate = extractCandidate(raw);
  if (!candidate) return { decision: null, candidate: null, repaired: false, reason: 'no_json' };

  try {
    return normalizeDecision(JSON.parse(candidate), candidate, false);
  } catch {
    const fixed = repairJson(candidate);
    if (!fixed) return { decision: null, candidate, repaired: false, reason: 'invalid_json' };
    try {
      return normalizeDecision(JSON.parse(fixed), candidate, true);
    } catch {
      return { decision: null, candidate, repaired: false, reason: 'invalid_json' };
    }
  }
}

/** 是否需要一次重试：有文本但未形成合法决策（空文本不重试，避免放大空响应）。 */
export function needsStrictRetry(result: ParseDecisionResult): boolean {
  return result.decision === null && result.reason !== 'empty';
}

/** 一次重试时追加给模型的严格 JSON 提示，不新增工具、不改协议。 */
export function buildStrictRetryHint(raw: string, reason?: ParseFailReason): string {
  const why = reason === 'invalid_json' ? '上次输出不是合法 JSON（可能缺少引号或括号）'
    : reason === 'unknown_shape' ? '上次输出是 JSON 但缺少 tool 或 done 字段'
    : '上次输出未形成可解析的 JSON 决策';
  const clip = (raw ?? '').trim().slice(0, 400);
  return [
    '[决策格式纠正]',
    why + '。请忽略上一条文本，只重新输出一个严格 JSON 对象，不要 markdown，不要解释：',
    '继续调用工具：{"tool":"<工具名>","arguments":{...}}',
    '任务完成：{"done":true,"content":"<最终说明>"}',
    clip ? '上一条原文（勿照抄，仅参考意图）：' + clip : '',
  ].filter(Boolean).join('\n');
}

/** edit 调用指纹：同一文件同一 old/new 参数视为同一决策。 */
export function editFingerprint(args: Record<string, unknown>): string | null {
  if (!args || typeof args.path !== 'string') return null;
  if (typeof args.old_content !== 'string' || typeof args.new_content !== 'string') return null;
  return JSON.stringify([args.path, args.old_content, args.new_content]);
}

export interface RepeatEditResult {
  repeated: boolean;
  fingerprint: string | null;
  count: number;
}

/** 步骤形状：只依赖最小结构，避免与 AgentStep 形成循环依赖。 */
export interface DecisionStepLike {
  tool: string;
  args: Record<string, unknown>;
  /** 工具结果的可读文本；只给「无进展检测」用，调用方不传时按空结果处理。 */
  resultText?: string;
}

/**
 * 检测重复 edit：同文件同参数累计达到 threshold 次即判定收敛（默认 2）。
 * 只统计成功的工具名 edit 调用，不改 steps、不执行任何工具。
 */
export function detectRepeatedEdit(steps: DecisionStepLike[], threshold = 2): RepeatEditResult {
  const counts = new Map<string, number>();
  let last: string | null = null;
  let lastCount = 0;
  for (const step of steps) {
    if (step.tool !== 'edit') continue;
    const fp = editFingerprint(step.args);
    if (!fp) continue;
    const count = (counts.get(fp) ?? 0) + 1;
    counts.set(fp, count);
    last = fp;
    lastCount = count;
  }
  if (last !== null && lastCount >= Math.max(1, threshold)) {
    return { repeated: true, fingerprint: last, count: lastCount };
  }
  return { repeated: false, fingerprint: last, count: lastCount };
}

/** 一条失败的客观事实，供收敛提示复用（错误码 + 可读原因）。 */
export interface FailedStepFact {
  code: string;
  message: string;
}

/**
 * 按失败错误码给出针对性的下一步。
 *
 * 「文件已存在」这类原因非常明确，不该一律甩给「模型能力不足、换个更强模型」——
 * 用户要的是「我该怎么做」，而不是被告知换工具。返回空串表示没有专门建议。
 */
export function adviceForCodes(failures: FailedStepFact[]): string {
  const codes = new Set(failures.map((item) => item.code));
  if (codes.has('WRITE_EXISTS')) {
    return '目标文件已经存在，write 只用于新建：要改内容请先 read 拿到原文，'
      + '再用 edit 按 old_content/new_content 替换；或者换一个文件名。';
  }
  if (codes.has('EDIT_NO_MATCH')) {
    return 'old_content 与文件现有内容对不上：请先 read 看清原文再改。';
  }
  if (codes.has('UNKNOWN_TOOL')) {
    return '调用了不存在的工具：可用工具只有 list_dir/glob/grep/read/write/edit/bash。';
  }
  return '';
}

/**
 * 收敛提示：重复 edit 达到阈值时注入 loop 的最终说明。
 *
 * 修过的真实缺陷 ：模型想「创建 hsy.txt」但文件已存在，
 * write 全部 WRITE_EXISTS、edit 全部失败，收敛消息却只说
 * 「同一个文件被重复修改 2 次…请重新描述任务再试一次」——
 * 完全没提「文件已存在」这个真正原因，用户只能以为程序坏了。
 * 现在把真实失败摆前面，并给出针对性的下一步。
 */
export function buildRepeatStopHint(result: RepeatEditResult, failures: FailedStepFact[] = []): string {
  const facts = [...new Set(failures.map((item) => item.message).filter(Boolean))].slice(0, 2);
  const lead = facts.length > 0 ? '已停止：' + facts.join('；') + '。' : '已停止：';
  // 按错误码给具体建议：这类任务卡住的原因很明确，不该一律甩给「模型能力」。
  const advice = adviceForCodes(failures)
    || '如果你看到的是旧内容，请重新描述任务再试一次。';
  // 面向用户：先给结论，再说发生了什么。技术细节放括号里，不占主句。
  return lead + '同一个文件被重复修改 ' + result.count + ' 次且没有产生新变化，'
    + '继续改下去也不会改变结果。' + advice
    + '（收敛原因：同文件同参数 edit 达阈值）';
}

/* ========================================================================
 * 通用重复调用收敛（实测：同一 read 连续 5 次、read 失败后 list_dir 空转 7 次）
 *
 * 上面的 detectRepeatedEdit 只认 edit，对只读工具完全无感，于是小模型可以
 * 用 read/list_dir/glob/grep 把步数烧光。这里补两层与工具无关的收敛判据：
 *   1) 重复调用：规范化「工具名 + 参数 JSON」做指纹，同指纹累计达阈值即收敛。
 *      只读工具阈值 3（容忍「改了再看一遍」），edit 保持既有 2 次语义。
 *   2) 无进展：连续 N 步的工具结果内容指纹完全相同（工具不同也算），同样收敛。
 * 参数要精确保留：同文件不同 start_line 是不同指纹，读不同文件也不相同，
 * 因此不误伤正常的分段读取与多文件巡检。
 * ====================================================================== */

/** 只读工具：重复调用时的收敛阈值（读同一处 3 次仍无新信息，再读也是浪费步数）。 */
export const READONLY_REPEAT_THRESHOLD = 3;

/** 修改类工具：沿用既有「2 次即收敛」语义。 */
export const MUTATING_REPEAT_THRESHOLD = 2;

/** 无进展检测：连续多少步结果指纹完全相同即视为空转。 */
export const STALL_STREAK_THRESHOLD = 3;

/**
 * 参数规范化：键按字典序排序后序列化，保证 {a,b} 与 {b,a} 视为同一调用；
 * undefined 字段丢弃（等价于没传），其余值原样保留，不做截断或近似。
 */
export function normalizeArgs(args: Record<string, unknown> | undefined | null): string {
  if (!args || typeof args !== 'object') return '{}';
  const keys = Object.keys(args).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (value === undefined) continue;
    parts.push(JSON.stringify(key) + ':' + stableValue(value));
  }
  return '{' + parts.join(',') + '}';
}

/** 递归稳定序列化：数组保序，对象键排序，避免键序造成的假不同。 */
function stableValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return '[' + value.map(stableValue).join(',') + ']';
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (obj[key] === undefined) continue;
      parts.push(JSON.stringify(key) + ':' + stableValue(obj[key]));
    }
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** 通用调用指纹：工具名 + 规范化参数。不同工具的同名参数互不影响。 */
export function callFingerprint(tool: string, args: Record<string, unknown> | undefined | null): string {
  return tool + '|' + normalizeArgs(args);
}

/** 工具的重复阈值：edit 保持 2 次，其余（尤其只读工具）用 3 次。 */
export function repeatThresholdOf(tool: string): number {
  return tool === 'edit' ? MUTATING_REPEAT_THRESHOLD : READONLY_REPEAT_THRESHOLD;
}

/** 收敛判定结果：reason 说明触发了哪条规则，便于注入可读提示。 */
export type ConvergenceReason = 'repeat_call' | 'stall';

export interface ConvergenceResult {
  converged: boolean;
  reason: ConvergenceReason | null;
  /** 触发规则的次数（重复调用次数 / 连续相同结果步数）。 */
  count: number;
  /** 重复调用时的调用指纹，便于提示里点名。 */
  fingerprint: string | null;
  /** 触发规则的步数阈值。 */
  threshold: number;
}

const NOT_CONVERGED: ConvergenceResult = {
  converged: false,
  reason: null,
  count: 0,
  fingerprint: null,
  threshold: 0,
};

/** 结果内容指纹：同文本即同结果。空结果也参与判定（空转最典型的就是空结果）。 */
export function resultFingerprint(text: string | undefined | null): string {
  const raw = (text ?? '').replace(/\s+/g, ' ').trim();
  return raw;
}

/**
 * 通用收敛检测：只看已完成的步，不改 steps、不执行任何工具。
 * steps 需按时间顺序给出（loop 里就是 steps 数组本身）。
 */
export function detectConvergence(
  steps: DecisionStepLike[],
  options: { readonlyThreshold?: number; mutatingThreshold?: number; stallStreak?: number } = {},
): ConvergenceResult {
  const readonlyThreshold = Math.max(1, options.readonlyThreshold ?? READONLY_REPEAT_THRESHOLD);
  const mutatingThreshold = Math.max(1, options.mutatingThreshold ?? MUTATING_REPEAT_THRESHOLD);
  const stallStreak = Math.max(2, options.stallStreak ?? STALL_STREAK_THRESHOLD);

  const counts = new Map<string, number>();
  let repeatHit: ConvergenceResult | null = null;
  for (const step of steps) {
    const fp = callFingerprint(step.tool, step.args);
    const count = (counts.get(fp) ?? 0) + 1;
    counts.set(fp, count);
    const threshold = step.tool === 'edit' ? mutatingThreshold : readonlyThreshold;
    if (count >= threshold) {
      repeatHit = { converged: true, reason: 'repeat_call', count, fingerprint: fp, threshold };
    }
  }

  // 无进展：连续 N 步的结果文本指纹完全相同（跨工具也算，覆盖 read 失败后 list_dir 空转）。
  let streak = 1;
  let prev: string | null = null;
  let stallHit: ConvergenceResult | null = null;
  for (const step of steps) {
    const fp = resultFingerprint(step.resultText);
    if (prev !== null && fp === prev) {
      streak += 1;
      if (streak >= stallStreak) {
        stallHit = { converged: true, reason: 'stall', count: streak, fingerprint: fp, threshold: stallStreak };
      }
    } else {
      streak = 1;
    }
    prev = fp;
  }

  // 两条规则同时命中时取「空转更严重」的那条（次数更多），提示里给模型的信息更具体。
  if (repeatHit && stallHit) {
    return repeatHit.count >= stallHit.count ? repeatHit : stallHit;
  }
  return repeatHit ?? stallHit ?? NOT_CONVERGED;
}

/**
 * 收敛时把「已经拿到的内容」整理成可交付的答案。
 *
 * 为什么需要：实测模型在只读任务上被收敛中断时，response.content 常为空，
 * 用户只看到一句「已停止」而拿不到任何答案——等于白跑。
 * 既然 read/grep 的结果已经在 steps 里，就把它们摘出来交给用户，
 * 让「没收敛出结论」至少不丢掉「已经查到的证据」。
 *
 * 只摘只读工具（read/grep/glob/list_dir）的结果，不含 write/edit，
 * 且按时间倒序取最近几条、每条截断，避免把整个仓库塞进回答。
 */
export function buildConvergedAnswer(steps: DecisionStepLike[], limit = 3): string {
  const readonly = new Set(['read', 'grep', 'glob', 'list_dir']);
  const picked: string[] = [];
  for (let i = steps.length - 1; i >= 0 && picked.length < limit; i -= 1) {
    const step = steps[i];
    if (!readonly.has(step.tool)) continue;
    const text = (step.resultText ?? '').trim();
    if (!text) continue;
    // 同一条证据只保留一次（重复读同一处时结果文本相同）。
    if (picked.includes(text)) continue;
    picked.push(text);
  }
  if (picked.length === 0) return '';
  const clip = (text: string, max: number) =>
    text.length <= max ? text : text.slice(0, max) + '\n…（已截断）';
  return picked
    .reverse()
    .map((text) => clip(text, 600))
    .join('\n\n---\n\n');
}

/**
 * 通用收敛提示：把触发原因、次数与「别再重复」的指令一起交给模型。
 *
 * 只讲「卡住了、建议重试」对用户没有价值——他真正需要知道的是「文件根本不存在」这类事实。
 * 因此有失败证据时优先把失败结论摆在前面，并明确指出下一步该查什么。
 */
export function buildConvergenceHint(result: ConvergenceResult, failures: FailedStepFact[] = []): string {
  if (!result.converged) return '';
  // 去重：连续多步因同一原因失败时，别把同一句话念两遍
  // （真实输出：「/usr/bin/rm 是一条命令，不是工具名；/usr/bin/rm 是一条命令，不是工具名。」）。
  const facts = [...new Set(failures.map((item) => item.message).filter(Boolean))].slice(0, 2);
  const lead = facts.length > 0 ? '已停止：' + facts.join('；') + '。' : '';
  /*
   * 「文件还没创建」这句必须只在失败确实与路径有关时才出现。
   *
   * 问题记录：模型把 /usr/bin/rm 当工具名调用，失败原因是
   * 「未注册的工具」，与文件是否创建毫无关系；旧实现无条件把这句拼上去，
   * 于是收敛消息变成「未注册的工具: /usr/bin/rm。如果你要操作的文件确实还没创建…」，
   * 前后矛盾，用户完全看不懂发生了什么。
   */
  const pathRelated = failures.some((item) =>
    /ENOENT|不存在|not found|no such file|not exist/i.test(item.message ?? ''),
  );
  const fileHint = pathRelated
    ? '如果你要操作的文件确实还没创建，请先说明路径让我逐个确认，或直接创建它。'
    : '';
  // 面向用户：说清「为什么停」与「你该怎么做」，不暴露 done 决策这类协议术语。
  // 已有失败事实时用「同时」衔接，避免出现「已停止：…。已停止：…」的重复前缀。
  const stopWord = lead ? '同时 ' : '已停止：';
  if (result.reason === 'stall') {
    // 有明确错误码时给具体做法；确实没有线索时才提「模型能力」。
    const targeted = adviceForCodes(failures);
    const fallback = '当前任务可能超出了模型能力，建议把任务拆小一些，或换用能力更强的模型重试。';
    return lead + fileHint + stopWord
      + '连续 ' + result.count + ' 步操作得到的结果完全相同，说明卡在原地没有进展。'
      + (targeted || fallback)
      + '（收敛原因：连续无进展）';
  }
  const tool = result.fingerprint ? result.fingerprint.split('|')[0] : '同一操作';
  return lead + fileHint + stopWord
    + tool + ' 被重复执行 ' + result.count + ' 次且没有获得新信息，说明在当前路径上找不到答案。'
    + '建议换一种描述方式，或直接指出具体文件名后重试。'
    + '（收敛原因：重复调用同一参数）';
}

/** 决策摘要输入：复用最小步骤形状，附工具结果与运行结论。 */
export interface DecisionSummaryInput {
  task: string;
  status: 'completed' | 'max_steps' | 'limit_reached';
  steps: (DecisionStepLike & { ok?: boolean; errorCode?: string })[];
  finalMessage?: string;
}

/**
 * 生成可被上下文压缩保留的「决策摘要」：任务 → 工具链 → 关键文件 → 失败步 → 结论。
 * 与 context-compress 的摘要互补：这里保留"为什么这么做"，压缩层保留"做了什么"。
 */
export function buildDecisionSummary(input: DecisionSummaryInput): string {
  const clip = (text: string, limit: number) => {
    const flat = (text ?? '').replace(/\s+/g, ' ').trim();
    return flat.length <= limit ? flat : flat.slice(0, limit) + '…';
  };
  const tools = input.steps.map((step) => step.tool);
  const files = new Set<string>();
  for (const step of input.steps) {
    const path = step.args?.path;
    if (typeof path === 'string' && path) files.add(path);
  }
  const failures = input.steps
    .filter((step) => step.ok === false)
    .map((step) => step.tool + '(' + (step.errorCode ?? 'UNKNOWN') + ')');
  const lines = [
    '任务「' + clip(input.task, 60) + '」 → ' + input.status,
    '决策链：' + (tools.length ? tools.join(' → ') : '(无工具调用)'),
    '涉及文件：' + (files.size ? [...files].join('、') : '(无)'),
    failures.length ? '失败步：' + failures.join('、') : '失败步：无',
    '结论：' + clip(input.finalMessage ?? (input.status === 'completed' ? '完成' : '达到步数上限'), 120),
  ];
  return lines.join('\n');
}

/** 从 ToolResult 取错误码，供 buildDecisionSummary 的调用方填充。 */
export function errorCodeOf(result: ToolResult | undefined): string | undefined {
  if (!result || result.ok) return undefined;
  return result.error.code;
}
