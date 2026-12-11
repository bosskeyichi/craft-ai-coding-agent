import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DSH_ADAPTER_VERSION,
  DSH_TOOL_NAMES,
  DshAdapterError,
  createDshAdapter,
  type DshHostPort,
  type DshStreamPort,
} from '../dsh-adapter';
import {
  MCP_ERROR_CODES,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  handleMcpRequest,
} from '../dsh-adapter/mcp';
import { defaultTools, STAGE_TOOLS } from '../backend/src/tools/registry';
import { ScriptedProvider } from '../backend/src/llm/scripted-provider';
import type { HostSessionInfo, HostTaskResult } from '../backend/src/host/api';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 假宿主：记录调用、按需返回固定结果，不碰真实内核。 */
function makeHost(): DshHostPort & {
  calls: string[];
  created: Array<{ root: string; maxSteps?: number; id?: string }>;
  closed: string[];
} {
  const calls: string[] = [];
  const created: Array<{ root: string; maxSteps?: number; id?: string }> = [];
  const closed: string[] = [];
  let seq = 0;
  const sessions: HostSessionInfo[] = [];

  return {
    calls,
    created,
    closed,
    createAgentSession(options) {
      calls.push('createAgentSession');
      seq += 1;
      const id = options.id ?? `fake-session-${seq}`;
      created.push({ root: options.root, ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }) });
      sessions.push({
        id,
        root: options.root,
        turns: 0,
        running: false,
        toolNames: ['read'],
        createdAt: '2026-11-29T00:00:00.000Z',
        historyMessages: 0,
        approvals: 0,
      });
      return id;
    },
    async runTask(sessionId, task, options): Promise<HostTaskResult> {
      calls.push('runTask');
      return {
        sessionId,
        turn: 1,
        status: 'completed',
        steps: [
          {
            index: 0,
            stage: 'understand',
            tool: 'read',
            args: { path: 'a.ts' },
            result: { ok: true, stage: 'understand', tool: 'read', data: {}, text: 'ok' },
          },
        ],
        finalMessage: `完成：${task}`,
        ...(options?.maxSteps === undefined ? {} : {}),
      };
    },
    listSessions() {
      calls.push('listSessions');
      return sessions.map((item) => ({ ...item }));
    },
    closeSession(sessionId) {
      calls.push('closeSession');
      closed.push(sessionId);
      return sessionId.startsWith('fake-session-');
    },
  };
}

describe('DSH 适配 · 工具清单', () => {
  it('恰好暴露四个工具，名字与 manifest 一致', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    expect(adapter.version).toBe(DSH_ADAPTER_VERSION);
    expect(adapter.listTools().map((tool) => tool.name)).toEqual([...DSH_TOOL_NAMES]);
    expect(DSH_TOOL_NAMES).toEqual([
      'coding_agent_run',
      'coding_agent_stream',
      'coding_agent_session',
      'coding_agent_extension',
    ]);

    const raw = await fs.readFile(path.join(REPO_ROOT, 'dsh-adapter', 'manifest.json'), 'utf8');
    const manifest = JSON.parse(raw) as { tools: string[]; capabilities: Record<string, boolean> };
    expect(manifest.tools).toEqual([...DSH_TOOL_NAMES]);
    expect(manifest.capabilities).toEqual({ tools: true, resources: false, prompts: false });
  });

  it('每个工具都有 JSON Schema 且 listTools 返回副本', () => {
    const adapter = createDshAdapter({ host: makeHost() });
    for (const tool of adapter.listTools()) {
      expect(tool.inputSchema.type).toBe('object');
      expect(typeof tool.description).toBe('string');
      expect(tool.description.length).toBeGreaterThan(0);
    }
    const first = adapter.listTools();
    first[0]!.description = '被改掉';
    expect(adapter.listTools()[0]!.description).not.toBe('被改掉');
    // run 的 task 是必填。
    expect(adapter.listTools()[0]!.inputSchema.required).toEqual(['task']);
  });

  it('未知工具名返回 UNKNOWN_TOOL，不抛异常', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    const result = await adapter.callTool('open_file', {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('UNKNOWN_TOOL');
      expect(result.message).toContain('可用');
    }
  });
});

describe('DSH 适配 · runTask', () => {
  it('不传 sessionId 时新建会话并跑一轮', async () => {
    const host = makeHost();
    const adapter = createDshAdapter({
      host,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
      defaultRoot: '/workspace',
    });
    const result = await adapter.callTool('coding_agent_run', { task: '改个名字' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.sessionId).toBe('fake-session-1');
      expect(result.data.status).toBe('completed');
      expect(result.data.finalMessage).toBe('完成：改个名字');
      expect(JSON.parse(result.text)).toEqual(result.data);
    }
    expect(host.created).toEqual([{ root: '/workspace', maxSteps: 20 }]);
    expect(host.calls).toEqual(['createAgentSession', 'runTask']);
  });

  it('传 sessionId 时复用会话，不透传 root', async () => {
    const host = makeHost();
    const adapter = createDshAdapter({ host });
    const result = await adapter.callTool('coding_agent_run', {
      task: '再跑一次',
      sessionId: 'host-session-9',
      maxSteps: 5,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.sessionId).toBe('host-session-9');
    expect(host.calls).toEqual(['runTask']);
    expect(host.created).toEqual([]);
  });

  it('新建会话但没注入 createProvider → PROVIDER_REQUIRED，且不调用宿主', async () => {
    const host = makeHost();
    const adapter = createDshAdapter({ host });
    const result = await adapter.callTool('coding_agent_run', { task: '跑一下' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PROVIDER_REQUIRED');
    expect(host.calls).toEqual([]);
  });

  it('缺 task 或 task 非字符串 → INVALID_ARGUMENTS', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    for (const args of [{}, { task: '' }, { task: 42 }, { task: '  ' }]) {
      const result = await adapter.callTool('coding_agent_run', args);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('INVALID_ARGUMENTS');
    }
  });

  it('maxSteps 非正整数 → INVALID_ARGUMENTS', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    for (const maxSteps of [0, -1, 1.5, '3']) {
      const result = await adapter.callTool('coding_agent_run', { task: 'x', maxSteps });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('INVALID_ARGUMENTS');
    }
  });

  it('宿主抛错收敛为 HOST_ERROR，保留原始 message', async () => {
    const host = makeHost();
    host.runTask = async () => {
      throw new Error('会话不存在或已关闭：x');
    };
    const adapter = createDshAdapter({ host });
    const result = await adapter.callTool('coding_agent_run', { task: 'x', sessionId: 's1' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('HOST_ERROR');
      expect(result.message).toContain('会话不存在或已关闭');
    }
  });

  it('arguments 不是对象 → INVALID_ARGUMENTS', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    const result = await adapter.callTool('coding_agent_run', ['task']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_ARGUMENTS');
  });
});

describe('DSH 适配 · stream', () => {
  const streamPort: DshStreamPort = {
    async stream(task, options) {
      return {
        run: { status: 'completed', task, maxSteps: options?.maxSteps },
        events: [
          { type: 'start', task },
          { type: 'done', status: 'completed' },
        ],
      };
    },
  };

  it('注入 stream 端口后原样透传 run 与 events', async () => {
    const adapter = createDshAdapter({ host: makeHost(), stream: streamPort });
    const result = await adapter.callTool('coding_agent_stream', { task: '跑流式', maxSteps: 3 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.events).toHaveLength(2);
      expect(result.data.run).toEqual({ status: 'completed', task: '跑流式', maxSteps: 3 });
    }
  });

  it('transport 抛出客户端异常 → HOST_ERROR（不吞错误）', async () => {
    const adapter = createDshAdapter({
      host: makeHost(),
      stream: {
        async stream() {
          throw new Error('HTTP_CLIENT_ABORTED：已取消');
        },
      },
    });
    const result = await adapter.callTool('coding_agent_stream', { task: 'x' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('HOST_ERROR');
  });

  it('未注入 stream 端口 → HTTP_CLIENT_REQUIRED', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    const result = await adapter.callTool('coding_agent_stream', { task: 'x' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('HTTP_CLIENT_REQUIRED');
  });
});

describe('DSH 适配 · session', () => {
  it('list 返回会话摘要；close 关闭并返回 closed', async () => {
    const host = makeHost();
    const adapter = createDshAdapter({
      host,
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
    });
    await adapter.callTool('coding_agent_run', { task: '建会话' });

    const listed = await adapter.callTool('coding_agent_session', { action: 'list' });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const sessions = listed.data.sessions as HostSessionInfo[];
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.id).toBe('fake-session-1');
      // 不泄露绝对路径字段。
      expect(JSON.stringify(listed.data)).not.toContain('D:\\');
    }

    const closed = await adapter.callTool('coding_agent_session', {
      action: 'close',
      sessionId: 'fake-session-1',
    });
    expect(closed.ok).toBe(true);
    if (closed.ok) expect(closed.data).toEqual({ sessionId: 'fake-session-1', closed: true });
    expect(host.closed).toEqual(['fake-session-1']);
  });

  it('非法 action / close 缺 sessionId 都报 INVALID_ARGUMENTS', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    for (const args of [{ action: 'reset' }, { action: 'close' }, {}]) {
      const result = await adapter.callTool('coding_agent_session', args);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('INVALID_ARGUMENTS');
    }
  });
});

describe('DSH 适配 · extension（只读）', () => {
  afterEach(async () => {
    const { unregisterExtension } = await import('../backend/src/extensions/registry');
    unregisterExtension('dsh-panel');
  });

  it('返回七工具与已注册扩展描述，不注册也不派发钩子', async () => {
    const { registerExtension } = await import('../backend/src/extensions/registry');
    registerExtension({
      name: 'dsh-panel',
      kind: 'panel',
      panel: { id: 'dsh', title: 'DSH 面板' },
    });

    const adapter = createDshAdapter({ host: makeHost() });
    const result = await adapter.callTool('coding_agent_extension', {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.tools).toEqual(
        ['bash', 'edit', 'glob', 'grep', 'list_dir', 'read', 'write'],
      );
      const extensions = result.data.extensions as Array<{ name: string; kind: string }>;
      expect(extensions.map((item) => item.name)).toContain('dsh-panel');
      expect(extensions.find((item) => item.name === 'dsh-panel')?.kind).toBe('panel');
    }

    const filtered = await adapter.callTool('coding_agent_extension', { kind: 'tool' });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect((filtered.data.extensions as Array<{ kind: string }>).every((item) => item.kind === 'tool')).toBe(true);
    }
  });

  it('kind 非法 → INVALID_ARGUMENTS', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    const result = await adapter.callTool('coding_agent_extension', { kind: 'widget' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_ARGUMENTS');
  });

  it('适配层不改七工具与五阶段映射', async () => {
    const adapter = createDshAdapter({ host: makeHost() });
    await adapter.callTool('coding_agent_extension', {});
    expect(defaultTools.map((tool) => tool.name).sort()).toEqual([
      'bash',
      'edit',
      'glob',
      'grep',
      'list_dir',
      'read',
      'write',
    ]);
    expect(Object.keys(STAGE_TOOLS).sort()).toEqual([
      'locate',
      'modify',
      'survey',
      'understand',
      'verify',
    ]);
  });
});

describe('DSH 适配 · MCP 子集', () => {
  function adapterWithHost() {
    return createDshAdapter({
      host: makeHost(),
      createProvider: () => new ScriptedProvider([{ toolCalls: [], done: true }]),
    });
  }

  it('initialize 返回协议版本与 serverInfo', async () => {
    const response = await handleMcpRequest(adapterWithHost(), {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
    });
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        serverInfo: { name: MCP_SERVER_NAME, version: DSH_ADAPTER_VERSION },
        capabilities: { tools: {} },
      },
    });
  });

  it('tools/list 返回四个工具，ping 返回空对象', async () => {
    const adapter = adapterWithHost();
    const list = await handleMcpRequest(adapter, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list && 'result' in list && list.result).toBeTruthy();
    const tools = (list!.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([...DSH_TOOL_NAMES]);

    const ping = await handleMcpRequest(adapter, { jsonrpc: '2.0', id: 3, method: 'ping' });
    expect(ping?.result).toEqual({});
  });

  it('tools/call 成功返回 content + structuredContent + isError=false', async () => {
    const response = await handleMcpRequest(adapterWithHost(), {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'coding_agent_run', arguments: { task: '跑一下' } },
    });
    const result = response!.result as {
      content: Array<{ type: string; text: string }>;
      structuredContent: Record<string, unknown>;
      isError: boolean;
    };
    expect(result.isError).toBe(false);
    expect(result.content[0]!.type).toBe('text');
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent);
    expect(result.structuredContent.status).toBe('completed');
  });

  it('未知工具映射 -32602，执行失败映射 -32000 且带 code', async () => {
    const adapter = adapterWithHost();
    const unknown = await handleMcpRequest(adapter, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    });
    expect(unknown!.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);

    const needsProvider = await handleMcpRequest(createDshAdapter({ host: makeHost() }), {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'coding_agent_run', arguments: { task: 'x' } },
    });
    expect(needsProvider!.error?.code).toBe(MCP_ERROR_CODES.ADAPTER_FAILED);
    expect(needsProvider!.error?.data?.code).toBe('PROVIDER_REQUIRED');
  });

  it('非法消息与未知 method 分别报 -32600 / -32601', async () => {
    const adapter = adapterWithHost();
    expect((await handleMcpRequest(adapter, null))!.error?.code).toBe(MCP_ERROR_CODES.INVALID_REQUEST);
    expect((await handleMcpRequest(adapter, { jsonrpc: '2.0', id: 7 }))!.error?.code).toBe(
      MCP_ERROR_CODES.INVALID_REQUEST,
    );
    expect(
      (await handleMcpRequest(adapter, { jsonrpc: '2.0', id: 8, method: 'resources/list' }))!.error?.code,
    ).toBe(MCP_ERROR_CODES.METHOD_NOT_FOUND);
  });

  it('通知（无 id）返回 null，不回包', async () => {
    const adapter = adapterWithHost();
    expect(await handleMcpRequest(adapter, { jsonrpc: '2.0', method: 'ping' })).toBeNull();
    expect(
      await handleMcpRequest(adapter, {
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'coding_agent_session', arguments: { action: 'list' } },
      }),
    ).toBeNull();
  });
});

describe('DSH 适配 · 解耦与无副作用', () => {
  it('适配层源码不 import dsh-* 包、不读 env、不联网、不起进程', async () => {
    for (const file of ['index.ts', 'mcp.ts']) {
      const source = await fs.readFile(path.join(REPO_ROOT, 'dsh-adapter', file), 'utf8');
      expect(source).not.toMatch(/from 'dsh-/);
      expect(source).not.toMatch(/from "dsh-/);
      expect(source).not.toMatch(/from 'node:(child_process|net|http|https|fs)'/);
      expect(source).not.toMatch(/fetch\(/);
    }
    const index = await fs.readFile(path.join(REPO_ROOT, 'dsh-adapter', 'index.ts'), 'utf8');
    // 默认工作区会读一次 cwd，但不读环境变量与密钥。
    expect(index).not.toMatch(/process\.env/);
  });

  it('createDshAdapter 缺 host 时抛 INVALID_ARGUMENTS，不静默降级', () => {
    expect(() => createDshAdapter({} as never)).toThrow(DshAdapterError);
    try {
      createDshAdapter({} as never);
    } catch (error) {
      expect((error as DshAdapterError).code).toBe('INVALID_ARGUMENTS');
    }
  });

  it('适配器本身不持有可变全局状态：两个实例互不影响', async () => {
    const a = createDshAdapter({ host: makeHost(), defaultRoot: '/a' });
    const b = createDshAdapter({ host: makeHost(), defaultRoot: '/b' });
    expect(a.listTools()).toEqual(b.listTools());
    a.listTools()[0]!.name = 'coding_agent_run';
    expect(b.listTools()[0]!.name).toBe('coding_agent_run');
  });
});
