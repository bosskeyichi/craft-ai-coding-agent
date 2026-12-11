import type { LLMProvider } from './provider';
import { DemoProvider } from './demo-provider';
import { OpenAICompatibleProvider } from './openai-provider';
import { ScriptedProvider } from './scripted-provider';
import type { ScriptStep } from './scripted-provider';

/**
 * Provider 工厂入参：CLI 与第三方插件共享的一份最小配置。
 * 只包含「造 Provider 需要什么」，不含任何工具信息。
 */
export interface ProviderBuildOptions {
  /** demo：要修改的目标文件（相对工作区）。 */
  target?: string;
  /** demo：必须逐字出现在 read.data.content 中的片段。 */
  find?: string;
  /** demo：替换后的新片段。 */
  replace?: string;
  /** demo：验证命令，默认 `node <target>`。 */
  verifyCommand?: string;
  /** scripted：固定脚本步骤（仅测试与回放使用）。 */
  script?: ScriptStep[];
  /** 默认 process.env；测试可注入，避免读写真实环境变量。 */
  env?: Record<string, string | undefined>;
  /**
   * 运行时切换覆盖（仅 openai 兼容 Provider 消费）：
   * 本地 Ollama 等 OpenAI 兼容服务靠这三项接入，缺省时回落到环境变量。
   * 与 CLI 的 --base-url 同义，只是改成运行时可改。
   */
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

/** 名字 → 工厂：只产出 LLMProvider，不接触工具注册表。 */
export type ProviderFactory = (options: ProviderBuildOptions) => LLMProvider;

/**
 * 名字规范：小写字母/数字开头，允许 . _ -，便于插件命名与命令行输入。
 * 大写与空格一律拒绝，避免同一 Provider 出现多种写法。
 */
export const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** 进程内注册表。纯内存结构：不读写文件、不联网、不读密钥。 */
const factories = new Map<string, ProviderFactory>();

function assertProviderName(name: string): void {
  if (!PROVIDER_NAME_PATTERN.test(name)) {
    throw new Error(
      `Provider 名字不合法：${JSON.stringify(name)}（需匹配 ${PROVIDER_NAME_PATTERN.source}）`,
    );
  }
}

/**
 * 注册（或显式覆盖）一个 Provider 工厂。
 * 重复注册默认报错，避免两个插件互相踩踏；覆盖必须写明 `{ override: true }`。
 */
export function registerProvider(
  name: string,
  factory: ProviderFactory,
  options: { override?: boolean } = {},
): void {
  assertProviderName(name);
  if (typeof factory !== 'function') {
    throw new Error(`Provider 工厂必须是函数：${name}`);
  }
  if (factories.has(name) && options.override !== true) {
    throw new Error(`Provider 已注册：${name}（如需覆盖请传 { override: true }）`);
  }
  factories.set(name, factory);
}

/** 注销一个 Provider；返回是否确实删除了条目。 */
export function unregisterProvider(name: string): boolean {
  return factories.delete(name);
}

/** 已注册的 Provider 名字，按字典序，便于 CLI 报错时列出可用项。 */
export function listProviders(): string[] {
  return [...factories.keys()].sort();
}

/** 取工厂；未注册返回 undefined（不做静默回退）。 */
export function getProviderFactory(name: string): ProviderFactory | undefined {
  return factories.get(name);
}

/** 按名字创建 Provider；未知名字立即抛错并列出可用项。 */
export function createRegisteredProvider(
  name: string,
  options: ProviderBuildOptions = {},
): LLMProvider {
  const factory = factories.get(name);
  if (!factory) {
    throw new Error(`未知 Provider：${name}（可用：${listProviders().join(', ')}）`);
  }
  return factory(options);
}

/** 默认环境变量来源：只在工厂真正被调用时才读取。 */
function envOf(options: ProviderBuildOptions): Record<string, string | undefined> {
  return options.env ?? process.env;
}

/**
 * 运行时切换的 demo 专属构建参数（target/find/replace/verifyCommand）。
 * 这些参数只被 demo 工厂消费；泄漏给其它 provider 既无意义也会让「一套 buildOptions
 * 通用」的假设失效（t15 根因：切 openai 时仍带着 demo 参数，切 demo 时又缺参数）。
 */
const DEMO_ONLY_KEYS = ['target', 'find', 'replace', 'verifyCommand'] as const;

/**
 * 运行时切换的 openai 兼容专属参数（model/baseUrl/apiKey）。
 * 只被 openai 工厂消费；切回 demo 时清掉，避免把连接参数误解为 demo 的构建参数。
 */
const OPENAI_ONLY_KEYS = ['model', 'baseUrl', 'apiKey'] as const;

/**
 * 按目标 provider 从 live 里挑出「它真正消费」的构建参数：
 * - demo 只取 demo 专属四项；
 * - openai 只取运行时覆盖三项（env 兜底在工厂内部，这里不代读环境变量）；
 * - 其它 provider（含第三方）拿 live 的原样副本，保持既有行为。
 */
function buildOptionsFor(name: string, live: ProviderBuildOptions): ProviderBuildOptions {
  if (name === 'demo') {
    const next: ProviderBuildOptions = {};
    for (const key of DEMO_ONLY_KEYS) {
      const value = live[key];
      if (value !== undefined) (next as Record<string, unknown>)[key] = value;
    }
    return next;
  }
  if (name === 'openai') {
    const next: ProviderBuildOptions = {};
    for (const key of OPENAI_ONLY_KEYS) {
      const value = live[key];
      if (value !== undefined) (next as Record<string, unknown>)[key] = value;
    }
    return next;
  }
  return { ...live };
}

/**
 * 把「构建失败」翻译成用户可操作的提示：保留原始技术错误（仍是排障依据），
 * 前面加一句「下一步怎么办」。按 provider 分别给出，不再让用户面对裸错误码。
 */
export function providerBuildHint(name: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (name === 'demo') {
    return 'demo 是本地演示 Provider，需要 target/find/replace 三个演示参数（CLI 用 --target/--find/--replace 提供）。' +
      '请在模型下拉选 openai（配 OPENAI_API_KEY 或本地 Ollama）；原始错误：' + raw;
  }
  if (name === 'openai') {
    return 'openai 兼容 Provider 需要 apiKey：请设置 OPENAI_API_KEY 环境变量，或在模型下拉选「本地 Ollama」并填写连接参数（baseUrl/model/apiKey）；原始错误：' + raw;
  }
  if (name === 'scripted') {
    return 'scripted 仅用于测试与脚本回放，需要注入 script 才能构建；请选 demo 或 openai；原始错误：' + raw;
  }
  return raw;
}

/** 运行时配置（不含任何密钥）：供 UI 显示当前实际在用的 Provider / 模型 / 地址。 */
export interface ProviderRuntimeConfig {
  provider: string;
  model: string | null;
  baseUrl: string | null;
}

/** 运行时切换入参：provider 必填；model/baseUrl/apiKey 给了才覆盖，传空串表示清除覆盖。 */
export interface ProviderConfigurePatch {
  provider: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

/** 运行时切换器：名字可变，每次 create() 都按当前名字新建实例。 */
export interface ProviderSwitcher {
  /** 按当前名字新建 Provider（每轮调用一次，与既有约定一致）。 */
  create(): LLMProvider;
  /** 当前 Provider 名字。 */
  current(): string;
  /** 已注册名字（字典序），供 UI 与错误提示使用。 */
  available(): string[];
  /** 切换当前名字；构建失败时不改当前名字并抛错。 */
  switchTo(name: string): string;
  /**
   * 连名字带连接参数一起切换：本地 Ollama 这类 OpenAI 兼容服务靠它接入。
   * 先按新配置试建一次，失败时名字与覆盖参数都保持原样（绝不半途切换）。
   */
  configure(patch: ProviderConfigurePatch): ProviderRuntimeConfig;
  /** 当前生效的运行时配置（不含密钥）。 */
  currentConfig(): ProviderRuntimeConfig;
}

export interface ProviderSwitcherOptions {
  /** 传给工厂的构建参数（demo 的 target/find/replace 等）。 */
  buildOptions?: ProviderBuildOptions;
  /**
   * 试建一次以确认名字可用；默认 true。
   * 关闭后 switchTo 只校验名字是否已注册（用于没有副作用的场景）。
   */
  probe?: boolean;
}

/**
 * 运行时切换工厂：把「当前用哪个 Provider」变成可变状态，但每次 create() 仍新建实例。
 *
 * 边界：
 * - 只切换名字，不改注册表、不改 LLMProvider 契约、不碰工具集合；
 * - 切换只影响之后开始的轮次，正在跑的轮次拿到的是切换前的实例；
 * - 试建失败（例如 openai 缺 Key）时保持原名字不变，绝不半途切换。
 */
export function createSwitchingProviderFactory(
  initial: string,
  options: ProviderSwitcherOptions = {},
): ProviderSwitcher {
  if (!PROVIDER_NAME_PATTERN.test(initial)) {
    throw new Error(`Provider 名字不合法：${JSON.stringify(initial)}（需匹配 ${PROVIDER_NAME_PATTERN.source}）`);
  }
  if (!factories.has(initial)) {
    throw new Error(`未知 Provider：${initial}（可用：${listProviders().join(', ')}）`);
  }
  // live 是「当前生效的构建参数」：switchTo 只换名字，configure 连参数一起换。
  let live: ProviderBuildOptions = { ...(options.buildOptions ?? {}) };
  const probe = options.probe !== false;
  let current = initial;

  /** 覆盖单个字段：undefined 不动，空串清除（回落到工厂默认/环境变量）。 */
  function applyOverride(target: ProviderBuildOptions, key: 'model' | 'baseUrl' | 'apiKey', value?: string): void {
    if (value === undefined) return;
    const trimmed = value.trim();
    if (trimmed === '') delete target[key];
    else target[key] = trimmed;
  }

  function configOf(name: string): ProviderRuntimeConfig {
    return {
      provider: name,
      model: live.model ?? null,
      baseUrl: live.baseUrl ?? null,
    };
  }

  return {
    create() {
      // t15：create 按「当前 provider 真正消费的参数」新建实例——demo 不吃 openai 连接参数，
      // openai 不吃 demo 演示参数；live 始终保留全量参数池，切回任一 provider 都能重建。
      return createRegisteredProvider(current, buildOptionsFor(current, live));
    },
    current() {
      return current;
    },
    available() {
      return listProviders();
    },
    switchTo(name) {
      if (typeof name !== 'string' || !PROVIDER_NAME_PATTERN.test(name)) {
        throw new Error(`Provider 名字不合法：${JSON.stringify(name)}（需匹配 ${PROVIDER_NAME_PATTERN.source}）`);
      }
      if (!factories.has(name)) {
        throw new Error(`未知 Provider：${name}（可用：${listProviders().join(', ')}）`);
      }
      // t15：按目标 provider 挑参数试建——demo 不再吃 openai 的连接参数，openai 不再吃 demo 的演示参数。
      if (probe) createRegisteredProvider(name, buildOptionsFor(name, live));
      current = name;
      return current;
    },
    configure(patch) {
      const name = patch.provider;
      if (typeof name !== 'string' || !PROVIDER_NAME_PATTERN.test(name)) {
        throw new Error(`Provider 名字不合法：${JSON.stringify(name)}（需匹配 ${PROVIDER_NAME_PATTERN.source}）`);
      }
      if (!factories.has(name)) {
        throw new Error(`未知 Provider：${name}（可用：${listProviders().join(', ')}）`);
      }
      const next: ProviderBuildOptions = { ...live };
      applyOverride(next, 'model', patch.model);
      applyOverride(next, 'baseUrl', patch.baseUrl);
      applyOverride(next, 'apiKey', patch.apiKey);
      // t15：试建用「目标 provider 自己的参数」；live 保留全量参数池（含两侧专属参数），
      // 因此切到 openai 后再切回 demo，demo 的 target/find/replace 仍原样可用（既有契约）。
      if (probe) createRegisteredProvider(name, buildOptionsFor(name, next));
      live = next;
      current = name;
      return configOf(current);
    },
    currentConfig() {
      return configOf(current);
    },
  };
}

// ---------------------------------------------------------------------------
// 内置 Provider：全部经由注册表提供，行为与改造前逐字等价。
// ---------------------------------------------------------------------------

registerProvider('demo', (options) => {
  if (!options.target || !options.find || options.replace === undefined) {
    throw new Error('demo provider 需要 --target、--find、--replace');
  }
  return new DemoProvider({
    target: options.target,
    find: options.find,
    replace: options.replace,
    ...(options.verifyCommand === undefined ? {} : { verifyCommand: options.verifyCommand }),
  });
});

registerProvider('openai', (options) => {
  const env = envOf(options);
  // 运行时覆盖优先于环境变量：/api/provider 传了 baseUrl/model/apiKey 就用它，
  // 这样同一个 openai 兼容工厂既能连官方网关，也能连本地 Ollama。
  const baseUrl = options.baseUrl ?? env.OPENAI_BASE_URL;
  return new OpenAICompatibleProvider({
    apiKey: options.apiKey ?? env.OPENAI_API_KEY ?? '',
    model: options.model ?? env.OPENAI_MODEL ?? 'gpt-4o-mini',
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
});

registerProvider('scripted', (options) => {
  if (!options.script) {
    throw new Error('scripted provider 需要注入 script（仅用于测试与脚本回放）');
  }
  return new ScriptedProvider(options.script);
});
