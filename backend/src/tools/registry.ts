import { listDirTool } from './list-dir';
import { globTool } from './glob';
import { grepTool } from './grep';
import { readTool } from './read';
import { writeTool } from './write';
import { editTool } from './edit';
import { bashTool } from './bash';
import { STAGE_LABELS, toToolSpec, type Stage, type ToolDefinition, type ToolSpec } from './types';

/** 五阶段七工具：不允许新增 open/delete/move 等文件动词工具。 */
export const defaultTools: ToolDefinition<any>[] = [
  listDirTool,
  globTool,
  grepTool,
  readTool,
  writeTool,
  editTool,
  bashTool,
];

export const STAGE_TOOLS: Record<Stage, string[]> = {
  survey: ['list_dir'],
  locate: ['glob', 'grep'],
  understand: ['read'],
  modify: ['write', 'edit'],
  verify: ['bash'],
};

/**
 * 阶段名兼容层（U1 根治）：本地小模型会把阶段名（survey/locate/understand/modify/verify，
 * 以及中文阶段标签「浏览/定位/理解/修改/验证」）当成工具名输出，
 * 于是 {"tool":"verify"} 一律 UNKNOWN_TOOL，接着反复 list_dir 空转。
 *
 * 这里只提供纯函数与常量：loop 在「工具名未注册」时才用它兜底，
 * 已注册的工具名一律不走这条路，因此既有语义、步数与测试都不受影响。
 */
export const STAGE_ALIAS_TOOL: Record<Stage, string> = {
  survey: 'list_dir',
  locate: 'glob',
  understand: 'read',
  modify: 'edit',
  verify: 'bash',
};

/**
 * 参数缺失时的合理默认：只填「不填也能安全执行」的起点参数。
 * 绝不臆造 bash 命令或 edit 的 old/new 内容——那会伪造验证证据。
 */
const STAGE_ALIAS_DEFAULTS: Record<Stage, Record<string, unknown>> = {
  survey: { path: '.' },
  locate: { pattern: '**/*' },
  understand: {},
  modify: {},
  verify: {},
};

/** 常见参数别名 → 工具声明的参数名（小模型常把 path 写成 file、command 写成 cmd）。 */
const PARAM_ALIASES: Record<string, string[]> = {
  path: ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'dir', 'directory'],
  pattern: ['pattern', 'glob', 'query', 'name'],
  command: ['command', 'cmd', 'script', 'shell', 'run'],
  old_content: ['old_content', 'old', 'old_string', 'oldText'],
  new_content: ['new_content', 'new', 'new_string', 'newText'],
};

export interface StageAliasResolution {
  /** 模型原样输出的阶段名（英文键或中文标签）。 */
  alias: string;
  stage: Stage;
  /** 该阶段的中文标签，用于提示文案。 */
  label: string;
  /** 该阶段的默认工具名。 */
  tool: string;
}

/** 把「看起来像阶段名」的名字解析成阶段与默认工具；不是阶段名一律返回 null。 */
export function resolveStageAlias(name: string): StageAliasResolution | null {
  const raw = (name ?? '').trim();
  if (!raw) return null;
  const stages = Object.keys(STAGE_ALIAS_TOOL) as Stage[];
  const byKey = stages.find((stage) => stage === raw.toLowerCase());
  if (byKey) {
    return { alias: raw, stage: byKey, label: STAGE_LABELS[byKey], tool: STAGE_ALIAS_TOOL[byKey] };
  }
  const byLabel = stages.find((stage) => STAGE_LABELS[stage] === raw);
  if (byLabel) {
    return { alias: raw, stage: byLabel, label: STAGE_LABELS[byLabel], tool: STAGE_ALIAS_TOOL[byLabel] };
  }
  return null;
}

export interface StageAliasArgsResult {
  /** 整理后的参数：只保留目标工具声明的字段。 */
  args: Record<string, unknown>;
  /** 整理后仍缺失的必填参数（写进提示，模型据此补齐）。 */
  missing: string[];
}

/**
 * 按目标工具声明的参数表整理阶段名兜底调用的参数：
 * 先认参数别名，再补阶段默认，最后丢弃未声明字段。
 * 纯函数，不读盘、不执行工具。
 */
export function normalizeStageAliasArgs(
  tool: ToolDefinition<any>,
  stage: Stage,
  input: Record<string, unknown>,
): StageAliasArgsResult {
  const declared = tool.parameters.properties ?? {};
  const source = input && typeof input === 'object' ? input : {};
  const args: Record<string, unknown> = {};
  for (const key of Object.keys(declared)) {
    const direct = source[key];
    if (direct !== undefined && direct !== null) {
      args[key] = direct;
      continue;
    }
    const aliasKey = (PARAM_ALIASES[key] ?? []).find(
      (candidate) => source[candidate] !== undefined && source[candidate] !== null,
    );
    if (aliasKey !== undefined) {
      args[key] = source[aliasKey];
      continue;
    }
    const fallback = STAGE_ALIAS_DEFAULTS[stage]?.[key];
    if (fallback !== undefined) args[key] = fallback;
  }
  const required = tool.parameters.required ?? [];
  const missing = required.filter((key) => args[key] === undefined || args[key] === '');
  return { args, missing };
}

/**
 * 注入给模型的说明提示：告诉他「阶段名不是工具名、这次已被映射、下次该怎么写」。
 * 只描述事实，不伪造参数与验证结论。
 */
export function buildStageAliasNotice(
  resolution: StageAliasResolution,
  toolName: string,
  missing: string[],
): string {
  const available = defaultTools.map((tool) => tool.name).join('/');
  const lines = [
    `[阶段名兼容] "${resolution.alias}" 是阶段名（${resolution.label}），不是工具名；已按该阶段默认工具 ${toolName} 执行。`,
    `可用工具名只有 ${available}；下次请直接输出 {"tool":"${toolName}","arguments":{...}}。`,
  ];
  if (missing.length > 0) {
    lines.push(`本次仍缺少必填参数：${missing.join('、')}；请补齐后重新调用 ${toolName}。`);
  }
  return lines.join('\n');
}

/**
 * 文件动词兜底：rename / move / copy / delete / mkdir 这些名字不是内核工具
 * （七工具契约不允许新增文件动词），但小模型即使被提示也仍会照着常识去调它们。
 * 与其回一句 UNKNOWN_TOOL 让它继续空转，不如按语义翻译成等价的 bash 命令真实执行——
 * 这才是用户点「把 index.json 改名成 INDEX.json」时真正想要的结果。
 *
 * 只翻译参数齐全、语义无歧义的情况；缺参数返回 null，交回上层如实报错，绝不臆造路径。
 * 纯函数，不读盘、不执行命令。
 */
export interface FileVerbTranslation {
  /** 命中的原始动词（小写）。 */
  verb: string;
  /** 等价的 bash 命令。 */
  command: string;
  /** 给模型的说明：告诉他这次被翻译了、以后可以直接用 bash。 */
  notice: string;
  /** 执行后应存在的最终目标（相对工作区）；空串表示不做「存在」核验。 */
  expectPath: string;
  /** 执行后应消失的原路径（相对工作区）；null 表示不核验。 */
  gonePath: string | null;
}

const FILE_VERB_ALIASES: Record<string, string> = {
  rename: 'mv',
  move: 'mv',
  mv: 'mv',
  copy: 'cp',
  cp: 'cp',
  delete: 'rm',
  remove: 'rm',
  rm: 'rm',
  del: 'rm',
  mkdir: 'mkdir',
  makedir: 'mkdir',
};

/** 从参数里取第一个存在的字符串字段，用于容忍小模型的各种参数命名。 */
function pickPathArg(args: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/**
 * 双引号包裹并转义，避免路径里的空格与特殊字符破坏命令。
 *
 * 实测（Windows）：单引号不会被 shell 当引号处理，"mv 'a' 'b'" 会去找名为 'a' 的文件
 * 并报 cannot stat ''a''：No such file。双引号在 Windows 与 POSIX 都成立，因此统一用双引号。
 */
function shellQuote(value: string): string {
  return '"' + value.replace(/"/g, '\\"') + '"';
}

/**
 * 把「不存在但语义明确的文件动词」翻译成 bash。识别不出或参数不足时返回 null。
 * 调用方在工具名未注册时才调用，已注册工具名一律不走这里。
 */
export function translateFileVerb(
  name: string,
  input: Record<string, unknown> | undefined,
): FileVerbTranslation | null {
  const verb = String(name ?? '').trim().toLowerCase();
  const command = FILE_VERB_ALIASES[verb];
  if (!command) return null;
  const args = input && typeof input === 'object' ? input : {};

  if (command === 'mkdir') {
    const dir = pickPathArg(args, ['path', 'dir', 'directory', 'name', 'target']);
    if (!dir) return null;
    return {
      verb,
      command: 'mkdir -p ' + shellQuote(dir),
      notice: '[文件动词翻译] 没有 ' + verb + ' 工具，已用 bash 执行：mkdir -p ' + dir,
      expectPath: dir,
      gonePath: null,
    };
  }

  const from = pickPathArg(args, ['from', 'source', 'src', 'old', 'old_path', 'oldPath', 'path', 'file', 'file_path']);
  if (command === 'rm') {
    const target = from ?? pickPathArg(args, ['target', 'to', 'dest', 'path']);
    if (!target) return null;
    return {
      verb,
      command: 'rm -rf ' + shellQuote(target),
      notice: '[文件动词翻译] 没有 ' + verb + ' 工具，已用 bash 执行：rm -rf ' + target,
      expectPath: '',
      gonePath: target,
    };
  }

  const to = pickPathArg(args, ['to', 'dest', 'destination', 'target', 'new', 'new_path', 'newPath', 'new_name', 'newName', 'path']);
  // rename/move 的常见写法是只给 path + new_name：此时 from 与 to 会取到同一个字段。
  if (!from || !to || from === to) {
    const single = from ?? to;
    const newName = pickPathArg(args, ['new_name', 'newName', 'new', 'to', 'target']);
    if (!single || !newName) return null;
    return {
      verb,
      command: command + ' ' + shellQuote(single) + ' ' + shellQuote(newName),
      notice: '[文件动词翻译] 没有 ' + verb + ' 工具，已用 bash 执行：' + command + ' ' + single + ' ' + newName,
      expectPath: newName,
      gonePath: single,
    };
  }
  // 只改大小写（index.json → INDEX.json）时，Windows 的 mv 会认为「同一个文件」而失败。
  // 用两步改名绕开：先改成临时名，再改成目标名。POSIX 上同样成立。
  const sameIgnoringCase = from.toLowerCase() === to.toLowerCase() && from !== to;
  if (command === 'mv' && sameIgnoringCase) {
    const temp = from + '.rename-tmp';
    // 两步改名的核验对象是「最初来源」与「最终目标」，中间临时名不该参与核验——
    // 否则会误报「临时名不存在 / 原路径仍存在」，把已经成功的结果判成失败。
    return {
      verb,
      command:
        command + ' ' + shellQuote(from) + ' ' + shellQuote(temp) +
        ' && ' + command + ' ' + shellQuote(temp) + ' ' + shellQuote(to),
      notice:
        '[文件动词翻译] 没有 ' + verb + ' 工具；且只改大小写时 Windows 会当成同一个文件，'
        + '已用两步 mv 完成：' + from + ' → ' + temp + ' → ' + to,
      expectPath: to,
      gonePath: from,
    };
  }
  return {
    verb,
    command: command + ' ' + shellQuote(from) + ' ' + shellQuote(to),
    notice: '[文件动词翻译] 没有 ' + verb + ' 工具，已用 bash 执行：' + command + ' ' + from + ' ' + to,
    expectPath: to,
    gonePath: command === 'mv' ? from : null,
  };
}

/**
 * 文件动词翻译后的**独立核验**：不采信模型或 shell 的自述，直接看磁盘。
 *
 * 实测踩过的坑：模型说「重命名成功」，实际把文件 mv 到了仓库根、目标路径反而没有文件。
 * bash 返回 exit_code 0 也不能证明目标就位（例如只 mv 了相对名），所以这里必须自己 stat。
 */
export interface FileVerbVerify {
  /** 翻译后应存在的目标路径（相对工作区）。 */
  expectPath: string;
  /** 翻译后应当消失的原路径（可空）。 */
  gonePath: string | null;
}

/**
 * 取出需要核验的路径。翻译时就把「最初来源 / 最终目标」记录下来了，
 * 因此这里直接读字段，不再解析命令字符串——两步改名有 4 个路径，靠解析必然取错对象。
 */
export function fileVerbTargets(translation: FileVerbTranslation): FileVerbVerify | null {
  if (!translation.expectPath && !translation.gonePath) return null;
  return { expectPath: translation.expectPath, gonePath: translation.gonePath };
}

export function createToolRegistry(
  tools: ToolDefinition<any>[] = defaultTools,
): Map<string, ToolDefinition<any>> {
  const registry = new Map<string, ToolDefinition<any>>();
  for (const tool of tools) {
    if (registry.has(tool.name)) {
      throw new Error(`重复的工具名：${tool.name}`);
    }
    registry.set(tool.name, tool);
  }
  return registry;
}

export function listToolSpecs(tools: ToolDefinition<any>[] = defaultTools): ToolSpec[] {
  return tools.map((tool) => toToolSpec(tool));
}
