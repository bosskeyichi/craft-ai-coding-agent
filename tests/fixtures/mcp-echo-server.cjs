#!/usr/bin/env node
/**
 * 测试用最小 MCP server（stdio JSON-RPC 2.0）。
 * 只实现协议必需的三件事：initialize / tools/list / tools/call。
 * 用途：给 Craft 的 MCP 客户端做真实联调，不进入产品代码。
 */
const readline = require('node:readline');

const TOOLS = [
  {
    name: 'echo',
    title: '回显',
    description: '把 message 原样返回，用于验证工具调用链路。',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: '要回显的内容' } },
      required: ['message'],
    },
  },
  {
    name: 'add',
    title: '加法',
    description: '返回 a + b 的结果。',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
  },
  {
    name: 'boom',
    title: '总是失败',
    description: '总是返回 isError，用于验证错误路径。',
    inputSchema: { type: 'object', properties: {} },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let req;
  try { req = JSON.parse(text); } catch { return; }
  const { id, method, params } = req;

  // 通知没有 id，不回包。
  if (id === undefined) return;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'craft-test-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    if (name === 'echo') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'echo:' + String(args.message) }], isError: false } });
      return;
    }
    if (name === 'add') {
      const sum = Number(args.a) + Number(args.b);
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(sum) }], isError: false } });
      return;
    }
    if (name === 'boom') {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '预期的失败' }], isError: true } });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32602, message: '未知工具：' + name } });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: '方法不支持：' + method } });
});
