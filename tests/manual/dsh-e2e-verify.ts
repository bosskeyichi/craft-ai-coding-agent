/**
 * DSH adapter 真实环境端到端验证脚本（进程内 MCP 客户端）。
 * 真实性：接线 backend/src/host/api.ts 真实宿主端口 + 真实 defaultTools 注册表；
 * ScriptedProvider 只负责"决定调哪个工具"，list_dir 由真实内核工具在真实工作区执行。
 * 运行：npx tsx tests/manual/dsh-e2e-verify.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDshAdapter } from '../../dsh-adapter';
import type { DshHostPort } from '../../dsh-adapter';
import { handleMcpRequest, type JsonRpcResponse } from '../../dsh-adapter/mcp';
import * as hostApi from '../../backend/src/host/api';
import type { CreateAgentSessionOptions, HostTaskResult } from '../../backend/src/host/api';
import { ScriptedProvider, callTool } from '../../backend/src/llm/scripted-provider';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
// 真实沙盒工作区：临时目录里放一个真实文件，list_dir 真的去读它。
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-'));
fs.writeFileSync(path.join(sandbox, 'hello-dsh.txt'), 'hello from dsh adapter verify\n');

// 真实宿主端口：直接接 host/api.ts 的模块级实现。
const host: DshHostPort = {
  createAgentSession: (options: CreateAgentSessionOptions) => hostApi.createAgentSession(options),
  runTask: (sessionId: string, task: string, options?: { maxSteps?: number }): Promise<HostTaskResult> => hostApi.runTask(sessionId, task, options),
  listSessions: () => hostApi.listSessions(),
  closeSession: (id: string) => hostApi.closeSession(id),
};

// scripted 步骤：第0步决定调 list_dir（真实内核工具），随后收尾。
const provider = new ScriptedProvider([
  { toolCalls: [callTool('list_dir', { path: '' })] },
  { toolCalls: [], done: true, content: 'DSH 验证：list_dir 已由真实内核执行' },
]);

const adapter = createDshAdapter({ host, createProvider: () => provider, defaultRoot: sandbox, defaultMaxSteps: 6 });

async function rpc(message: unknown): Promise<{ wire: string; response: JsonRpcResponse | null }> {
  const wire = JSON.stringify(message);
  const response = await handleMcpRequest(adapter, message);
  return { wire, response };
}

const out: { sandbox: string; steps: { name: string; request: unknown; response: unknown }[] } = { sandbox, steps: [] };

// 1) initialize
const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
out.steps.push({ name: 'initialize', request: JSON.parse(init.wire), response: init.response });

// 2) tools/list
const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
out.steps.push({ name: 'tools/list', request: JSON.parse(list.wire), response: list.response });

// 3) tools/call coding_agent_session list（真实宿主会话表）
const sess = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'coding_agent_session', arguments: { action: 'list' } } });
out.steps.push({ name: 'tools/call session list', request: JSON.parse(sess.wire), response: sess.response });

// 4) tools/call coding_agent_run：真实跑一轮（list_dir 由内核在 sandbox 真实执行）
const run = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'coding_agent_run', arguments: { task: '列出工作区里有哪些文件' } } });
out.steps.push({ name: 'tools/call run (list_dir real)', request: JSON.parse(run.wire), response: run.response });

fs.writeFileSync(path.join(ROOT, 'docs', 'dsh-e2e-verify-result.json'), JSON.stringify(out, null, 2));
console.log('SANDBOX=' + sandbox);
for (const step of out.steps) {
  console.log('===== ' + step.name + ' =====');
  console.log('REQUEST : ' + JSON.stringify(step.request));
  console.log('RESPONSE: ' + JSON.stringify(step.response).slice(0, 1500));
}
console.log('RESULT_FILE=docs/dsh-e2e-verify-result.json');
