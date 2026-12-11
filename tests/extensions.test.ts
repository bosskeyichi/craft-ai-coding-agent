import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_TOOL_NAMES,
  EXTENSION_HOOKS,
  EXTENSION_KINDS,
  ExtensionRegistryError,
  getExtension,
  listExtensionTools,
  listExtensions,
  registerExtension,
  runExtensionHooks,
  unregisterExtension,
} from '../backend/src/extensions/registry';
import type { ExtensionDefinition } from '../backend/src/extensions/registry';
import { defaultTools, STAGE_TOOLS } from '../backend/src/tools/registry';
import type { AgentStep } from '../backend/src/agent/loop';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';
import type { LLMProvider } from '../backend/src/llm/provider';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 每个用例注册的临时名字，结束后统一注销，避免污染其它用例。 */
const registered: string[] = [];

function register(def: ExtensionDefinition, options?: { override?: boolean }): void {
  registerExtension(def, options);
  registered.push(def.name);
}

afterEach(() => {
  while (registered.length > 0) {
    const name = registered.pop();
    if (name) unregisterExtension(name);
  }
});

/** 七工具中的 read：用作 tool 类扩展的合法载荷。 */
function coreTool(name: string) {
  const found = defaultTools.find((tool) => tool.name === name);
  if (!found) throw new Error(`测试夹具缺工具：${name}`);
  return found;
}

function panelDef(name = 'panel-run', id = 'run'): ExtensionDefinition {
  return { name, kind: 'panel', panel: { id, title: '运行面板', view: 'run' } };
}

function providerDef(name = 'provider-demo'): ExtensionDefinition {
  return {
    name,
    kind: 'provider',
    provider: { name: 'scripted', create: () => new ScriptedProvider([{ toolCalls: [], done: true }]) },
  };
}

function stepFixture(): AgentStep {
  return {
    index: 0,
    stage: 'understand',
    tool: 'read',
    args: { path: 'a.ts' },
    result: { ok: true, stage: 'understand', tool: 'read', data: {}, text: 'ok' },
  };
}

describe('扩展点 · 三类扩展的注册与列出', () => {
  it('tool / panel / provider 三类都能注册，并按类型过滤列出', () => {
    register({ name: 'read', kind: 'tool', tool: coreTool('read'), description: '读工具观测' });
    register(panelDef());
    register(providerDef());

    expect(listExtensions().map((item) => item.name)).toEqual(['panel-run', 'provider-demo', 'read']);
    expect(listExtensions('tool').map((item) => item.name)).toEqual(['read']);
    expect(listExtensions('panel').map((item) => item.name)).toEqual(['panel-run']);
    expect(listExtensions('provider').map((item) => item.name)).toEqual(['provider-demo']);
    // 描述可序列化：不带函数与工具对象。
    const descriptor = listExtensions('panel')[0];
    expect(Object.keys(descriptor ?? {}).sort()).toEqual(['hooks', 'kind', 'name']);
    expect(JSON.parse(JSON.stringify(descriptor))).toEqual({
      name: 'panel-run',
      kind: 'panel',
      hooks: [],
    });
  });

  it('getExtension 返回浅拷贝，改副本不影响注册表', () => {
    register(panelDef());
    const found = getExtension('panel-run');
    expect(found?.kind).toBe('panel');
    expect(found?.panel?.title).toBe('运行面板');
    if (found?.panel) found.panel.title = '被改掉';
    expect(getExtension('panel-run')?.panel?.title).toBe('运行面板');
    expect(getExtension('not-there')).toBeUndefined();
  });

  it('unregisterExtension 删除条目，重复注销返回 false', () => {
    register(panelDef());
    expect(unregisterExtension('panel-run')).toBe(true);
    expect(unregisterExtension('panel-run')).toBe(false);
    expect(listExtensions('panel')).toHaveLength(0);
  });

  it('扩展类型常量与钩子常量稳定', () => {
    expect([...EXTENSION_KINDS]).toEqual(['tool', 'panel', 'provider']);
    expect([...EXTENSION_HOOKS]).toEqual(['onSessionStart', 'onStep', 'onEvent']);
  });
});

describe('扩展点 · 名字规范与覆盖', () => {
  it('不符合名字规范的扩展被拒（大写 / 空格 / 空串）', () => {
    const bad = ['Panel', 'panel run', '', '-x'];
    for (const name of bad) {
      expect(() => registerExtension({ name, kind: 'panel', panel: { id: 'x', title: 'x' } })).toThrow(
        ExtensionRegistryError,
      );
      expect(() => registerExtension({ name, kind: 'panel', panel: { id: 'x', title: 'x' } })).toThrow(
        /INVALID|不合法/,
      );
    }
  });

  it('同名重复注册报 DUPLICATE_EXTENSION，显式 override 才允许覆盖', () => {
    register(panelDef());
    try {
      registerExtension(panelDef());
      throw new Error('应当抛出重复注册错误');
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionRegistryError);
      expect((error as ExtensionRegistryError).code).toBe('DUPLICATE_EXTENSION');
    }

    registerExtension(
      { name: 'panel-run', kind: 'panel', panel: { id: 'run2', title: '新标题' } },
      { override: true },
    );
    expect(getExtension('panel-run')?.panel?.title).toBe('新标题');
  });
});

describe('扩展点 · 七工具边界', () => {
  it('CORE_TOOL_NAMES 恰好是五阶段七工具', () => {
    expect([...CORE_TOOL_NAMES].sort()).toEqual([
      'bash',
      'edit',
      'glob',
      'grep',
      'list_dir',
      'read',
      'write',
    ]);
  });

  it('tool 扩展只能是七个内置工具：第 8 个工具报 TOOL_BOUNDARY_VIOLATION', () => {
    const fake = {
      name: 'open_file',
      stage: 'understand' as const,
      description: '假装的新工具',
      parameters: { type: 'object' as const, properties: {} },
      run: async () => ({ ok: true as const, stage: 'understand' as const, tool: 'open_file', data: {}, text: 'ok' }),
    };
    try {
      registerExtension({ name: 'open_file', kind: 'tool', tool: fake });
      throw new Error('应当抛出边界错误');
    } catch (error) {
      expect((error as ExtensionRegistryError).code).toBe('TOOL_BOUNDARY_VIOLATION');
    }
    expect(listExtensionTools()).not.toContain('open_file');
  });

  it('扩展名与工具名不一致报 INVALID_EXTENSION', () => {
    try {
      registerExtension({ name: 'read-obs', kind: 'tool', tool: coreTool('read') });
      throw new Error('应当抛出扩展名校验错误');
    } catch (error) {
      expect((error as ExtensionRegistryError).code).toBe('INVALID_EXTENSION');
    }
  });

  it('panel / provider 扩展不能占用七工具名字（RESERVED_TOOL_NAME）', () => {
    try {
      registerExtension(panelDef('read'));
      throw new Error('应当抛出保留名错误');
    } catch (error) {
      expect((error as ExtensionRegistryError).code).toBe('RESERVED_TOOL_NAME');
    }
    try {
      registerExtension(providerDef('bash'));
      throw new Error('应当抛出保留名错误');
    } catch (error) {
      expect((error as ExtensionRegistryError).code).toBe('RESERVED_TOOL_NAME');
    }
  });

  it('一个扩展只能声明一类载荷，混装报 INVALID_EXTENSION', () => {
    expect(() =>
      registerExtension({
        name: 'multi',
        kind: 'panel',
        panel: { id: 'multi', title: '多载荷' },
        provider: { name: 'scripted', create: () => new ScriptedProvider([]) },
      }),
    ).toThrow(/只能声明一种载荷/);

    expect(() =>
      registerExtension({ name: 'mismatch', kind: 'tool', panel: { id: 'x', title: 'x' } }),
    ).toThrow(ExtensionRegistryError);
  });

  it('panel / provider 载荷缺失字段分别报 INVALID_PANEL / INVALID_PROVIDER', () => {
    expect(() => registerExtension({ name: 'p1', kind: 'panel', panel: { id: '', title: 'x' } })).toThrow(
      /INVALID_PANEL|panel.id/,
    );
    expect(() =>
      registerExtension({ name: 'p2', kind: 'provider', provider: { name: 'Bad Name', create: () => new ScriptedProvider([]) } }),
    ).toThrow(/INVALID_PROVIDER|provider.name/);
  });

  it('注册 tool 扩展后，七工具集合与五阶段映射逐字不变', () => {
    const before = defaultTools.map((tool) => tool.name).sort();
    register({ name: 'read', kind: 'tool', tool: coreTool('read') });
    register(panelDef());
    register(providerDef());

    expect(defaultTools.map((tool) => tool.name).sort()).toEqual(before);
    expect(listExtensionTools()).toEqual(before);
    expect(Object.keys(STAGE_TOOLS).sort()).toEqual([
      'locate',
      'modify',
      'survey',
      'understand',
      'verify',
    ]);
    expect(STAGE_TOOLS.survey).toEqual(['list_dir']);
  });
});

describe('扩展点 · 钩子', () => {
  it('未知钩子名与非法钩子值都被拒绝', () => {
    expect(() =>
      registerExtension({
        name: 'bad-hook',
        kind: 'panel',
        panel: { id: 'x', title: 'x' },
        hooks: { onNothing: () => undefined } as never,
      }),
    ).toThrow(/未知钩子/);
    expect(() =>
      registerExtension({
        name: 'bad-hook2',
        kind: 'panel',
        panel: { id: 'x', title: 'x' },
        hooks: { onStep: 'nope' } as never,
      }),
    ).toThrow(/必须是函数/);
  });

  it('三个钩子按注册顺序派发，能拿到上下文', async () => {
    const seen: string[] = [];
    register({
      name: 'a-first',
      kind: 'panel',
      panel: { id: 'a', title: 'A' },
      hooks: {
        onSessionStart: (ctx) => void seen.push(`a:start:${ctx.sessionId}`),
        onStep: (ctx) => void seen.push(`a:step:${ctx.step?.tool}`),
        onEvent: (ctx) => void seen.push(`a:event:${JSON.stringify(ctx.event)}`),
      },
    });
    register({
      name: 'b-second',
      kind: 'panel',
      panel: { id: 'b', title: 'B' },
      hooks: { onSessionStart: () => void seen.push('b:start') },
    });

    const start = await runExtensionHooks('onSessionStart', { sessionId: 's1', root: '/w' });
    expect(start.map((item) => item.extension)).toEqual(['a-first', 'b-second']);
    expect(start.every((item) => item.ok)).toBe(true);

    const step = await runExtensionHooks('onStep', { step: stepFixture() });
    expect(step.map((item) => item.extension)).toEqual(['a-first']);

    await runExtensionHooks('onEvent', { event: { type: 'task_start' } });
    expect(seen).toEqual([
      'a:start:s1',
      'b:start',
      'a:step:read',
      'a:event:{"type":"task_start"}',
    ]);
  });

  it('单个钩子抛错被隔离：错误收敛进返回值，其它钩子照常执行', async () => {
    const order: string[] = [];
    register({
      name: 'boom',
      kind: 'panel',
      panel: { id: 'boom', title: '炸' },
      hooks: {
        onStep: () => {
          order.push('boom');
          throw new Error('钩子炸了');
        },
      },
    });
    register({
      name: 'after',
      kind: 'panel',
      panel: { id: 'after', title: '后续' },
      hooks: {
        onStep: async () => {
          order.push('after');
        },
      },
    });

    const outcomes = await runExtensionHooks('onStep', { step: stepFixture() });
    expect(order).toEqual(['boom', 'after']);
    expect(outcomes).toEqual([
      { extension: 'boom', hook: 'onStep', ok: false, error: '钩子炸了' },
      { extension: 'after', hook: 'onStep', ok: true },
    ]);
  });

  it('Promise 拒绝同样被隔离，钩子返回值不被采纳', async () => {
    register({
      name: 'reject',
      kind: 'panel',
      panel: { id: 'reject', title: '拒绝' },
      hooks: { onEvent: async () => Promise.reject(new Error('异步拒绝')) },
    });
    register({
      name: 'mutate',
      kind: 'panel',
      panel: { id: 'mutate', title: '想改上下文' },
      hooks: { onEvent: (ctx) => ({ ...ctx, event: '被篡改' }) as never },
    });

    const context = { event: { type: 'step' } };
    const outcomes = await runExtensionHooks('onEvent', context);
    expect(outcomes.map((item) => [item.extension, item.ok])).toEqual([
      ['reject', false],
      ['mutate', true],
    ]);
    // 上下文对象没有被扩展改写（钩子拿到的是副本）。
    expect(context).toEqual({ event: { type: 'step' } });
  });

  it('没有钩子的扩展不参与派发，未知钩子名直接报错', async () => {
    register(panelDef());
    expect(await runExtensionHooks('onSessionStart', {})).toEqual([]);
    await expect(runExtensionHooks('onNothing' as never, {})).rejects.toThrow(/未知钩子/);
  });
});

describe('扩展点 · 与内核解耦', () => {
  it('源码不 import 宿主 / Web 模块，也不做文件、网络与子进程操作', async () => {
    const source = await fs.readFile(path.join(REPO_ROOT, 'backend', 'src', 'extensions', 'registry.ts'), 'utf8');
    expect(source).not.toMatch(/from '\.\.\/host\//);
    expect(source).not.toMatch(/from '\.\.\/web\//);
    expect(source).not.toMatch(/from 'node:(fs|child_process|net|http|https)'/);
    expect(source).not.toMatch(/process\.env/);
    expect(source).not.toMatch(/fetch\(/);
    // 只依赖内核既有类型与七工具名字清单。
    expect(source).toContain("from '../tools/types'");
    expect(source).toContain("from '../tools/registry'");
  });

  it('注册扩展不改变 Provider 注册表与工具执行行为', async () => {
    const provider: LLMProvider = new ScriptedProvider([{ toolCalls: [], done: true }]);
    register(providerDef());
    // Provider 扩展只登记名字与创建函数，不接管任何执行。
    const created = getExtension('provider-demo')?.provider?.create();
    expect(created?.name).toBe('scripted');
    expect(provider.name).toBe('scripted');
    // 七工具的执行体仍是内核对象本身。
    expect(coreTool('read').run).toBeTypeOf('function');
  });
});

describe('扩展点 · 消费方守卫：注册的扩展种类必须真的被消费', () => {
  // 背景：本项目已两次出现「能力注册了但没有消费方」（骨架 CSS 无消费方、组件未挂载 App）。
  // 扩展注册表同样有这类风险：EXTENSION_KINDS 新增类型，但适配层没跟上，
  // 调用 coding_agent_extension 永远看不到它。这里把「注册了就一定有消费方」写成断言。
  async function read(relative: string): Promise<string> {
    return fs.readFile(path.join(REPO_ROOT, relative), 'utf8');
  }

  it('适配层为每个扩展种类都写了分流分支，没有种类被漏掉', async () => {
    const source = await read('dsh-adapter/index.ts');
    // 集合必须完全相等：少了 → 该种类无消费方；多了 → 适配层出现未声明的类型。
    const branches = [...source.matchAll(/kind === '([a-z-]+)'/g)].map((match) => match[1]).sort();
    expect([...new Set(branches)], '适配层的 kind 分支与 EXTENSION_KINDS 不一致').toEqual(
      [...EXTENSION_KINDS].sort(),
    );
  });

  it('适配层真的调用了 listExtensions，而不是只 import', async () => {
    const source = await read('dsh-adapter/index.ts');
    // 无过滤（列出全部）与按 kind 过滤两条路径都要落到消费方。
    expect(source, '缺少无过滤列出全部扩展的路径').toMatch(/listExtensions\(\)/);
    expect(source, '缺少按 kind 过滤的路径').toMatch(/listExtensions\(kind as ExtensionKind\)/);
    expect(source, '适配层未消费七工具清单').toContain('listExtensionTools()');
  });

  it('对外描述表的 kind 枚举覆盖全部扩展种类', async () => {
    const source = await read('dsh-adapter/index.ts');
    const declared = (source.match(/enum: \[[^\]]*\]/g) ?? [])
      .flatMap((item) => [...item.matchAll(/'([a-z-]+)'/g)].map((match) => match[1]))
      .filter((value) => (EXTENSION_KINDS as readonly string[]).includes(value));
    expect([...new Set(declared)].sort(), '对外 kind 枚举漏掉了扩展种类').toEqual(
      [...EXTENSION_KINDS].sort(),
    );
    // manifest 必须暴露扩展工具入口，否则消费方拿不到这个能力。
    const manifest = JSON.parse(await read('dsh-adapter/manifest.json')) as { tools: string[] };
    expect(manifest.tools, 'manifest 缺少扩展工具入口').toContain('coding_agent_extension');
  });

  it('内核 barrel 导出扩展注册表公开入口，外部才能消费', async () => {
    const barrel = await read('backend/src/index.ts');
    for (const api of ['registerExtension', 'unregisterExtension', 'listExtensions', 'getExtension', 'EXTENSION_KINDS']) {
      expect(barrel, 'backend/src/index.ts 未导出 ' + api + '，该能力无法被外部消费').toContain(api);
    }
    expect(barrel).toContain("from './extensions/registry'");
  });

  it('注册入口与消费清单同源：kind 校验直接用 EXTENSION_KINDS', async () => {
    const source = await read('backend/src/extensions/registry.ts');
    expect(source).toMatch(/EXTENSION_KINDS\.includes\(kind/);
    // 反向：除常量定义那行外，不允许出现第二份写死的种类清单，否则新增种类时两边会漂移。
    const literalLists = source
      .split('\n')
      .filter((line) => !line.includes('EXTENSION_KINDS ='))
      .join('\n')
      .match(/\[\s*'tool'\s*,\s*'panel'\s*,\s*'provider'\s*\]/g) ?? [];
    expect(literalLists, 'registry 里出现了第二份写死的种类清单').toHaveLength(0);
  });
});
