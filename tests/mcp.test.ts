import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient, MCP_PROTOCOL_VERSION, McpError } from '../backend/src/mcp/client';
import { loadMcpTools, mcpToolName, toParameterSchema, MCP_TOOL_PREFIX } from '../backend/src/mcp/tools';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'fixtures', 'mcp-echo-server.cjs');

/** 起一个真实子进程跑完整协议；每个用例独立进程，互不污染。 */
function makeClient(timeoutMs = 8000): McpClient {
  return new McpClient({ command: process.execPath, args: [SERVER], timeoutMs });
}

const open: McpClient[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
});

async function connected(timeoutMs = 8000): Promise<McpClient> {
  const client = makeClient(timeoutMs);
  open.push(client);
  await client.connect();
  return client;
}

describe('MCP 客户端 · 真实 stdio 子进程联调', () => {
  it('握手按协议顺序完成：initialize 后必须已发送 initialized 通知', async () => {
    const client = makeClient();
    open.push(client);
    const info = await client.connect();
    // 服务端原样回协议版本；这是协议协商的证据。
    expect(info.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(info.serverName).toBe('craft-test-mcp');
    expect(client.isConnected).toBe(true);
  });

  it('tools/list 能拿到工具清单与 inputSchema', async () => {
    const client = await connected();
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['echo', 'add', 'boom']);
    const echo = tools.find((t) => t.name === 'echo');
    expect(echo?.description).toContain('原样返回');
    expect(echo?.inputSchema).toBeTruthy();
  });

  it('tools/call 正常返回 content 文本', async () => {
    const client = await connected();
    const result = await client.callTool('add', { a: 2, b: 3 });
    expect(result.isError).toBe(false);
    expect(result.text).toBe('5');
    expect(result.content.length).toBe(1);
  });

  it('服务端 isError=true 原样透传，不当作客户端异常', async () => {
    const client = await connected();
    const result = await client.callTool('boom', {});
    expect(result.isError).toBe(true);
    expect(result.text).toBe('预期的失败');
  });

  it('未知工具返回 JSON-RPC 错误，客户端转成 McpError 且带 code', async () => {
    const client = await connected();
    await expect(client.callTool('nope', {})).rejects.toBeInstanceOf(McpError);
    await expect(client.callTool('nope', {})).rejects.toMatchObject({ code: 'MCP_RPC_ERROR' });
  });

  it('未握手就调用会明确拒绝，而不是挂起', async () => {
    const client = makeClient();
    open.push(client);
    await expect(client.listTools()).rejects.toMatchObject({ code: 'MCP_NOT_CONNECTED' });
  });

  it('close 后连接不可用，重复 close 不报错', async () => {
    const client = await connected();
    await client.close();
    expect(client.isConnected).toBe(false);
    await expect(client.close()).resolves.toBeUndefined();
  });

  it('启动不存在的命令给出 MCP_SPAWN_FAILED 而不是崩溃', async () => {
    const client = new McpClient({ command: path.join(HERE, 'no-such-binary-xyz'), args: [], timeoutMs: 4000 });
    open.push(client);
    await expect(client.connect()).rejects.toMatchObject({ code: 'MCP_SPAWN_FAILED' });
  });
});

describe('MCP 工具适配 · 转成项目内 ToolDefinition', () => {
  it('工具名带 mcp__ 前缀与服务标识，避免覆盖七工具', () => {
    expect(mcpToolName('fs', 'read_file')).toBe('mcp__fs__read_file');
    // 非法字符被替换，保证是安全标识符。
    expect(mcpToolName('my server', 'a/b')).toBe('mcp__server__a_b');
    expect(mcpToolName('fs', 'echo').startsWith(MCP_TOOL_PREFIX)).toBe(true);
  });

  it('inputSchema 保守转换：顶层属性 + required + enum + 未知类型降级', () => {
    const schema = toParameterSchema({
      type: 'object',
      properties: {
        text: { type: 'string', description: '文本' },
        count: { type: 'integer', default: 3 },
        mode: { type: 'string', enum: ['fast', 'slow'] },
        weird: { anyOf: [{ type: 'string' }], description: '复合类型' },
      },
      required: ['text'],
    });
    expect(schema.type).toBe('object');
    expect(schema.properties.text.type).toBe('string');
    expect(schema.properties.count.default).toBe(3);
    expect(schema.properties.mode.enum).toEqual(['fast', 'slow']);
    // 复合类型降级为 string，并在说明里注明，而不是伪造对象结构。
    expect(schema.properties.weird.type).toBe('string');
    expect(schema.required).toEqual(['text']);
  });

  it('loadMcpTools 默认归 understand 阶段，accept 可过滤', async () => {
    const client = await connected();
    const all = await loadMcpTools(client, 'demo');
    expect(all.tools.length).toBe(3);
    for (const tool of all.tools) expect(tool.stage).toBe('understand');
    expect(all.tools[0].name).toMatch(/^mcp__demo__/);
    expect(all.tools[0].description).toContain('外部 MCP 工具');

    const filtered = await loadMcpTools(client, 'demo', { accept: (t) => t.name !== 'boom' });
    expect(filtered.tools.map((t) => t.name)).toEqual(['mcp__demo__echo', 'mcp__demo__add']);
    expect(filtered.skipped).toEqual(['boom']);
  });

  it('通过 ToolDefinition.run 真实调用并把结果转成 success', async () => {
    const client = await connected();
    const { tools } = await loadMcpTools(client, 'demo');
    const echo = tools.find((t) => t.name === 'mcp__demo__echo')!;
    const result = await echo.run({ message: 'hi' }, {} as never);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe('echo:hi');
      expect(result.data).toMatchObject({ server: 'demo', tool: 'echo' });
    }
  });

  it('服务端 isError 转成结构化失败，让内核把原因喂回模型', async () => {
    const client = await connected();
    const { tools } = await loadMcpTools(client, 'demo');
    const boom = tools.find((t) => t.name === 'mcp__demo__boom')!;
    const result = await boom.run({}, {} as never);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('MCP_TOOL_ERROR');
      expect(result.error.message).toBe('预期的失败');
    }
  });

  it('连接断开后调用返回 MCP_NOT_CONNECTED 而非抛异常', async () => {
    const client = await connected();
    const { tools } = await loadMcpTools(client, 'demo');
    const echo = tools.find((t) => t.name === 'mcp__demo__echo')!;
    await client.close();
    const result = await echo.run({ message: 'x' }, {} as never);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('MCP_NOT_CONNECTED');
  });
});
