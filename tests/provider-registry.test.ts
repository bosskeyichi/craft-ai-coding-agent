import { afterEach, describe, expect, it } from 'vitest';
import {
  PROVIDER_NAME_PATTERN,
  createRegisteredProvider,
  createSwitchingProviderFactory,
  getProviderFactory,
  listProviders,
  providerBuildHint,
  registerProvider,
  unregisterProvider,
} from '../backend/src/llm/registry';
import { createProviderFactory, parseCliArgs } from '../backend/src/cli';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import { OpenAICompatibleProvider } from '../backend/src/llm/openai-provider';
import { ScriptedProvider, callTool } from '../backend/src/llm/scripted-provider';
import { defaultTools } from '../backend/src/tools/registry';
import { runAgent } from '../backend/src/agent/loop';
import { cleanup, makeWorkspace } from './helpers';

/** 每个用例注册的临时名字，结束后统一注销，避免污染其它测试。 */
const registered: string[] = [];

function registerTemp(name: string, factory: Parameters<typeof registerProvider>[1]): void {
  registerProvider(name, factory);
  registered.push(name);
}

afterEach(() => {
  while (registered.length > 0) {
    const name = registered.pop();
    if (name) unregisterProvider(name);
  }
});

describe('Provider 注册表 · 内置 Provider', () => {
  it('demo/openai/scripted 都已在注册表里，且顺序稳定', () => {
    const names = listProviders();
    expect(names).toContain('demo');
    expect(names).toContain('openai');
    expect(names).toContain('scripted');
    // 字典序，便于 CLI 报错时稳定输出。
    expect(names).toEqual([...names].sort());
  });

  it('demo 工厂产出 DemoProvider，缺参数时报错文案与改造前一致', () => {
    const provider = createRegisteredProvider('demo', {
      target: 'a.js',
      find: 'hello',
      replace: 'hi',
    });
    expect(provider).toBeInstanceOf(DemoProvider);
    expect(provider.name).toBe('demo');

    expect(() => createRegisteredProvider('demo', { target: 'a.js' })).toThrow(
      /demo provider 需要 --target、--find、--replace/,
    );
  });

  it('openai 工厂读取注入的 env，不触碰真实环境变量', () => {
    const provider = createRegisteredProvider('openai', {
      env: { OPENAI_API_KEY: 'test-key', OPENAI_MODEL: 'test-model' },
    });
    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);

    // 没有 Key 时仍由构造函数抛错：行为与改造前一致。
    expect(() => createRegisteredProvider('openai', { env: {} })).toThrow(/apiKey/);
  });

  it('scripted 工厂要求注入 script，注入后按脚本产出决策', async () => {
    expect(() => createRegisteredProvider('scripted')).toThrow(/scripted provider 需要注入 script/);

    const provider = createRegisteredProvider('scripted', {
      script: [{ toolCalls: [callTool('list_dir', { path: '.' })] }, { toolCalls: [], done: true }],
    });
    expect(provider).toBeInstanceOf(ScriptedProvider);
    const first = await provider.next({ system: '', messages: [], tools: [], step: 0 });
    expect(first.toolCalls[0]?.name).toBe('list_dir');
  });
});

describe('Provider 注册表 · 第三方插件', () => {
  it('registerProvider 注册后可被 get/list/create 使用', () => {
    const factory = () => new ScriptedProvider([{ toolCalls: [], done: true }]);
    registerTemp('plugin-x', factory);

    expect(getProviderFactory('plugin-x')).toBe(factory);
    expect(listProviders()).toContain('plugin-x');
    expect(createRegisteredProvider('plugin-x').name).toBe('scripted');
  });

  it('同一名字重复注册报错，显式 override 才允许覆盖', () => {
    const first = () => new ScriptedProvider([]);
    const second = () => new ScriptedProvider([{ toolCalls: [], done: true }]);
    registerTemp('plugin-dup', first);

    expect(() => registerProvider('plugin-dup', second)).toThrow(/Provider 已注册：plugin-dup/);
    // 未覆盖前仍是原工厂。
    expect(getProviderFactory('plugin-dup')).toBe(first);

    registerProvider('plugin-dup', second, { override: true });
    expect(getProviderFactory('plugin-dup')).toBe(second);
  });

  it('未知名字创建时立即报错并列出可用项，不静默回退', () => {
    expect(() => createRegisteredProvider('nope')).toThrow(/未知 Provider：nope（可用：/);
    expect(() => createRegisteredProvider('nope')).toThrow(/demo/);
    expect(getProviderFactory('nope')).toBeUndefined();
  });

  it('名字必须匹配规范：大写、空格、空串、以符号开头都拒绝', () => {
    expect(PROVIDER_NAME_PATTERN.test('my-plugin_2.0')).toBe(true);
    for (const bad of ['MyPlugin', 'my plugin', '', '-lead', '_lead', '插件']) {
      expect(() => registerProvider(bad, () => new ScriptedProvider([]))).toThrow(/名字不合法/);
    }
    // 工厂必须是函数。
    expect(() => registerProvider('not-fn', 'x' as never)).toThrow(/工厂必须是函数/);
  });

  it('unregisterProvider 删除后不可再创建', () => {
    registerTemp('plugin-temp', () => new ScriptedProvider([]));
    expect(unregisterProvider('plugin-temp')).toBe(true);
    expect(unregisterProvider('plugin-temp')).toBe(false);
    expect(() => createRegisteredProvider('plugin-temp')).toThrow(/未知 Provider/);
    registered.length = 0;
  });
});

describe('Provider 注册表 · 与 CLI 的衔接', () => {
  it('内置 --provider demo/openai 解析结果与改造前完全一致', () => {
    const demo = parseCliArgs([
      '--task',
      'x',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(demo.provider).toBe('demo');

    const openai = parseCliArgs(['--task', 'x', '--provider', 'openai']);
    expect(openai.provider).toBe('openai');

    // 未显式传 --provider 时默认仍是 demo。
    const byDefault = parseCliArgs([
      '--task',
      'x',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    expect(byDefault.provider).toBe('demo');
  });

  it('第三方注册后 CLI --provider <name> 可直接选用', () => {
    registerTemp('plugin-cli', () => new ScriptedProvider([{ toolCalls: [], done: true }]));

    const options = parseCliArgs(['--task', 'x', '--provider', 'plugin-cli']);
    expect(options.provider).toBe('plugin-cli');
    expect(createProviderFactory(options)()).toBeInstanceOf(ScriptedProvider);
  });

  it('未知 --provider 在解析阶段报错并列出可用 Provider', () => {
    expect(() => parseCliArgs(['--task', 'x', '--provider', 'nope'])).toThrow(/--provider 只能是已注册的 Provider/);
    expect(() => parseCliArgs(['--task', 'x', '--provider', 'nope'])).toThrow(/demo, openai, scripted/);
  });

  it('createProviderFactory 每次调用都新建实例（保持原语义）', () => {
    const options = parseCliArgs([
      '--task',
      'x',
      '--target',
      'a.txt',
      '--find',
      'a',
      '--replace',
      'b',
    ]);
    const factory = createProviderFactory(options);
    expect(factory()).not.toBe(factory());
  });
});

describe('Provider 注册表 · 边界不变', () => {
  it('自定义 Provider 能驱动 runAgent，但工具集合仍是七工具', async () => {
    // 注册一个只做一次 list_dir 就收工的 Provider。
    registerTemp(
      'plugin-run',
      () => new ScriptedProvider([{ toolCalls: [callTool('list_dir', { path: '.' })] }, { toolCalls: [], done: true }]),
    );

    const root = await makeWorkspace({ 'a.txt': 'hello\n' });
    try {
      const run = await runAgent({
        provider: createRegisteredProvider('plugin-run'),
        tools: defaultTools,
        root,
        task: '看一下目录',
      });
      expect(run.status).toBe('completed');
      expect(run.steps.map((step) => step.tool)).toEqual(['list_dir']);
      // 插件只提供决策，工具注册表一点没变。
      expect(defaultTools).toHaveLength(7);
      expect(defaultTools.map((tool) => tool.name).sort()).toEqual([
        'bash',
        'edit',
        'glob',
        'grep',
        'list_dir',
        'read',
        'write',
      ]);
    } finally {
      await cleanup(root);
    }
  });

  it('注册表不暴露任何工具相关信息', () => {
    // 工厂入参契约里没有 tools 字段：插件拿不到、也改不了工具列表。
    // 这里故意多传一个 tools 字段（经变量传入以绕过多余属性检查），Provider 侧完全忽略它。
    const extra = {
      target: 'a.js',
      find: 'a',
      replace: 'b',
      tools: ['delete_file'],
    };
    const provider = createRegisteredProvider('demo', extra);
    expect(provider.name).toBe('demo');
    expect(defaultTools).toHaveLength(7);
  });
});

describe('Provider 运行时切换 · 按 provider 分参（t15）', () => {
  it('demo 专属参数不泄漏给 openai：带 target/find/replace 的 live 切 openai 缺 apiKey 仍失败但保留原选择', () => {
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    expect(() => switcher.switchTo('openai')).toThrow(/apiKey/);
    expect(switcher.current()).toBe('demo');
  });

  it('openai 连接参数不误导 demo：切 openai 后再切回 demo，demo 参数仍原样可用', () => {
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    // openai 需要完整连接参数才能切换成功。
    switcher.configure({
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b',
      apiKey: 'ollama',
    });
    expect(switcher.current()).toBe('openai');
    // 切回 demo 成功：live 保留全量参数池，demo 的 target/find/replace 没有被 openai 参数冲掉。
    switcher.switchTo('demo');
    expect(switcher.current()).toBe('demo');
    expect(switcher.create()).toBeInstanceOf(DemoProvider);
  });

  it('create() 按「当前 provider 自己的参数」新建：openai 态下 create 不吃 demo 演示参数', () => {
    const switcher = createSwitchingProviderFactory('demo', {
      buildOptions: { target: 'a.js', find: 'a', replace: 'b' },
    });
    switcher.configure({
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b',
      apiKey: 'ollama',
    });
    const provider = switcher.create();
    expect(provider).toBeInstanceOf(OpenAICompatibleProvider);
    expect(provider.name).toBe('openai-compatible');
  });

  it('configure 失败时不改 live / current：demo 缺参数切换保持原选择', () => {
    const switcher = createSwitchingProviderFactory('openai', {
      buildOptions: { apiKey: 'k', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm' },
    });
    // live 里只有 openai 三项，没有 demo 的 target/find/replace：切 demo 必失败。
    expect(() => switcher.configure({ provider: 'demo' })).toThrow(/demo/);
    expect(switcher.current()).toBe('openai');
    // 失败后 create 仍产出 openai 兼容实例（原配置未动）。
    expect(switcher.create()).toBeInstanceOf(OpenAICompatibleProvider);
  });

  it('providerBuildHint：demo/openai/scripted 各给出可操作提示，未知 provider 原样透传', () => {
    const demoHint = providerBuildHint('demo', new Error('demo provider 需要 --target、--find、--replace'));
    expect(demoHint).toContain('demo 是本地演示 Provider');
    expect(demoHint).toContain('选 openai');
    expect(demoHint).toContain('--target、--find、--replace');
    const openaiHint = providerBuildHint('openai', new Error('OpenAICompatibleProvider 需要 apiKey'));
    expect(openaiHint).toContain('OPENAI_API_KEY');
    expect(openaiHint).toContain('本地 Ollama');
    const scriptedHint = providerBuildHint('scripted', new Error('scripted provider 需要注入 script'));
    expect(scriptedHint).toContain('script');
    expect(providerBuildHint('mystery', new Error('boom'))).toBe('boom');
  });
});
