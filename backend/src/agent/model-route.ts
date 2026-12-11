import { estimateTokens } from './context-compress';

/**
 * 多模型路由：按任务类型给出「该用哪个档位/哪个 Provider」的纯函数。
 *
 * 边界（务必守住）：
 * - 纯函数：不读环境变量、不读时钟、不发网络请求、不碰注册表；同一输入必得同一输出；
 * - 不改变现有 switcher 语义：本模块只产出「建议」，真正切换仍由调用方走
 *   ProviderSwitcher.configure / switchTo；`toConfigurePatch` 只是把建议转成入参；
 * - 不新增 Provider、不改七工具边界、不影响正在跑的轮次。
 */

/** 任务类型：与 plan 层的意图分类同源口径，但要足够独立，便于路由单独演进。 */
export type RouteTaskType = 'qa' | 'read' | 'modify' | 'create' | 'verify' | 'mixed';

/** 能力档位：只描述「需要多强的模型」，不绑定具体厂商。 */
export type RouteTier = 'fast' | 'balanced' | 'strong';

/** 复杂度：在类型之上再决定要不要上调一档。 */
export type RouteComplexity = 'low' | 'medium' | 'high';

/** 一个可选模型：id 是 Provider 名（必填），model 是可选的具体模型 id。 */
export interface ModelRouteCandidate {
  /** Provider 名字（与 llm/registry 的注册名一致）。 */
  id: string;
  /** 具体模型 id；不传表示沿用该 Provider 的默认模型。 */
  model?: string | null;
  /** 该候选能承担的最高档位；缺省按 'balanced' 处理。 */
  tier?: RouteTier;
}

export interface RouteTaskProfile {
  taskType: RouteTaskType;
  complexity: RouteComplexity;
  /** 估算 token（4 字符 ≈ 1 token，与上下文压缩同一把尺子）。 */
  tokens: number;
  /** 命中的判据，便于评审与日志解释「为什么这么分流」。 */
  signals: string[];
}

export interface RouteDecision {
  profile: RouteTaskProfile;
  /** 建议档位（可能已被复杂度上调一档）。 */
  tier: RouteTier;
  /** 需要的档位（复杂度上调之前），便于解释差异。 */
  baseTier: RouteTier;
  /** 选中的候选；候选为空时为 null（调用方保持原状，绝不半途切换）。 */
  route: ModelRouteCandidate | null;
  /** 是否因复杂度上调过档位。 */
  escalated: boolean;
  /** 人类可读的决策理由。 */
  reason: string;
  /** 未选中的候选，按「离目标档位由近到远」排序；调用方可据此做降级重试。 */
  fallbacks: ModelRouteCandidate[];
}

/** 类型 → 基础档位。问答/只读不需要强模型；改动与混合任务需要更稳的模型。 */
export const TASK_TIER: Record<RouteTaskType, RouteTier> = {
  qa: 'fast',
  read: 'fast',
  modify: 'balanced',
  create: 'balanced',
  verify: 'balanced',
  mixed: 'strong',
};

/** 档位强弱序：用于上调档位、以及计算「离目标多远」。 */
export const TIER_ORDER: readonly RouteTier[] = ['fast', 'balanced', 'strong'];

const STRONG_WRITE = /(?:新增|创建|实现|重构|迁移|删除|重写|新建)/;
const READ_ONLY = /(?:解释|说明|看一下|读一下|阅读|列出|查找|搜索|定位|是什么|为什么|怎么)/;
const VERIFY = /(?:验证|校验|回归|跑测试|typecheck|verify|build|test)\b/i;
const MULTI_FILE = /(?:多个|批量|所有|全部|整个|各文件|跨文件)/;

/** 越靠近 strong，说明改动面越大；用于复杂度判定。 */
function hasSignal(patterns: RegExp | readonly RegExp[], text: string): boolean {
  if (patterns instanceof RegExp) return patterns.test(text);
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * 从任务文本提取路由画像：类型 + 复杂度 + 估算 token。
 * 纯函数，只看文本长度与关键词；不做任何 IO。
 */
export function profileTask(taskText: string): RouteTaskProfile {
  const text = typeof taskText === 'string' ? taskText.trim() : '';
  const tokens = estimateTokens(text);
  const signals: string[] = [];

  const wantsVerify = hasSignal(VERIFY, text);
  const wantsWrite = hasSignal(STRONG_WRITE, text);
  const wantsRead = hasSignal(READ_ONLY, text);
  const multiFile = hasSignal(MULTI_FILE, text);

  if (wantsVerify) signals.push('verify-intent');
  if (wantsWrite) signals.push('write-intent');
  if (wantsRead) signals.push('read-intent');
  if (multiFile) signals.push('multi-file');

  let taskType: RouteTaskType;
  if (wantsWrite && wantsRead) taskType = 'mixed';
  else if (wantsWrite) taskType = 'create';
  else if (wantsRead) taskType = 'read';
  else if (wantsVerify) taskType = 'verify';
  // 空任务与只带问号的提问都按问答处理：没有可执行诉求，不该占用一轮改动档位。
  else if (text === '' || /[?？]$/.test(text)) taskType = 'qa';
  else taskType = 'modify';

  // 复杂度：长文本、跨文件、混合任务才算 high；其余按有无明确诉求分 medium / low。
  let complexity: RouteComplexity = 'low';
  if (multiFile || tokens >= 400) {
    complexity = 'high';
    signals.push(tokens >= 400 ? 'long-context' : 'multi-file-high');
  } else if (taskType === 'mixed' || taskType === 'create' || tokens >= 120) {
    complexity = 'medium';
  }

  return { taskType, complexity, tokens, signals };
}

function tierIndex(tier: RouteTier): number {
  return TIER_ORDER.indexOf(tier);
}

/** 上调档位；已在最高档时保持 strong。 */
export function escalateTier(tier: RouteTier, steps = 1): RouteTier {
  const next = Math.min(TIER_ORDER.length - 1, tierIndex(tier) + Math.max(0, steps));
  return TIER_ORDER[next];
}

function candidateTier(candidate: ModelRouteCandidate): RouteTier {
  return candidate.tier ?? 'balanced';
}

/**
 * 按任务分流：先按任务类型取基础档位，高复杂度上调一档，
 * 再在候选里挑「档位刚好够用、且离目标最近」的那一个。
 *
 * 候选为空时返回 route: null —— 调用方必须保持原状（绝不擅自切换 Provider）。
 */
export function routeModelForTask(
  taskText: string,
  candidates: readonly ModelRouteCandidate[],
  options: { tier?: RouteTier } = {},
): RouteDecision {
  const profile = profileTask(taskText);
  const baseTier = options.tier ?? TASK_TIER[profile.taskType];
  const escalated = profile.complexity === 'high';
  const tier = escalated ? escalateTier(baseTier) : baseTier;

  const all = Array.isArray(candidates) ? [...candidates] : [];
  if (all.length === 0) {
    return {
      profile,
      tier,
      baseTier,
      route: null,
      escalated,
      reason: `任务类型 ${profile.taskType} 需要 ${tier} 档，但没有可用候选，保持当前 Provider 不变`,
      fallbacks: [],
    };
  }

  const target = tierIndex(tier);
  // 排序：先满足档位要求（不足的往下推），再按与目标档位的距离升序；同分保持原顺序以稳定可复现。
  const ranked = all
    .map((candidate, position) => ({ candidate, position, level: tierIndex(candidateTier(candidate)) }))
    .sort((a, b) => {
      const aShort = a.level < target ? 1 : 0;
      const bShort = b.level < target ? 1 : 0;
      if (aShort !== bShort) return aShort - bShort;
      const distance = Math.abs(a.level - target) - Math.abs(b.level - target);
      if (distance !== 0) return distance;
      return a.position - b.position;
    });

  const chosen = ranked[0].candidate;
  const fallbacks = ranked.slice(1).map((item) => item.candidate);
  const chosenTier = candidateTier(chosen);
  const shortfall = tierIndex(chosenTier) < target;
  const reason = escalated
    ? `任务类型 ${profile.taskType} 基础档 ${baseTier}，因 ${profile.signals.join('/')} 上调到 ${tier} 档；选中 ${chosen.id}（${chosenTier}）`
    : `任务类型 ${profile.taskType} 映射到 ${tier} 档；选中 ${chosen.id}（${chosenTier}）`;

  return {
    profile,
    tier,
    baseTier,
    route: chosen,
    escalated,
    reason: shortfall ? `${reason}；该候选档位不足，属降级选择` : reason,
    fallbacks,
  };
}

/** 把路由结论转成 switcher.configure 的入参形状（纯函数，不调用 switcher）。 */
export function toConfigurePatch(route: ModelRouteCandidate): { provider: string; model?: string } {
  const provider = route.id;
  const model = typeof route.model === 'string' && route.model.trim() !== '' ? route.model.trim() : undefined;
  return model === undefined ? { provider } : { provider, model };
}

/** 是否真的需要切换：当前 Provider/模型与建议一致时返回 false，避免无谓重建实例。 */
export function shouldSwitch(
  current: { provider: string; model: string | null },
  route: ModelRouteCandidate,
): boolean {
  if (current.provider !== route.id) return true;
  const desired = typeof route.model === 'string' && route.model.trim() !== '' ? route.model.trim() : null;
  return (current.model ?? null) !== desired;
}
