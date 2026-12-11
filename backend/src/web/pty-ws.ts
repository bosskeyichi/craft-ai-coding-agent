import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { PtyError, type PtyManager } from './pty';
import { WorkspacePathError, resolveInside } from '../workspace/safe-path';

/**
 * PTY 的 WebSocket 通道。
 *
 * 为什么必须用 WebSocket 而不是普通 HTTP：
 * 真终端是双向持续流 —— 后端随时可能吐字节（程序输出、提示符重绘），前端随时可能
 * 发按键。HTTP 请求-响应模型无法表达「服务器主动推」，SSE 只能单向。
 *
 * 协议（客户端 → 服务端，JSON 行）：
 *   { type: 'init', cwd?, cols?, rows? }   建会话，回 { type:'ready', id, shell, cwd }
 *   { type: 'input', data }                 按键原样写入
 *   { type: 'resize', cols, rows }          改尺寸
 *   { type: 'close' }                       主动关闭
 * 服务端 → 客户端：
 *   { type: 'ready' | 'error' | 'exit' }    JSON 控制帧
 *   { type: 'data', data }                  终端字节（base64 不必要，JSON 字符串足够）
 */

/** 单条 WebSocket 消息上限：终端按键不会很大，超了就是异常客户端。 */
const MAX_MESSAGE_BYTES = 256 * 1024;

export interface PtyWebSocketOptions {
  manager: PtyManager;
  /** 工作区根：cwd 必须落在它内部。 */
  root: string;
}

/** 把客户端发来的 cwd 解析成工作区内的绝对路径；越界或不存在都拒绝。 */
function resolveCwd(root: string, requested: unknown): string {
  if (requested === undefined || requested === null || requested === '') return root;
  if (typeof requested !== 'string') {
    throw new PtyError('INVALID_CWD', 'cwd 必须是字符串（相对工作区的目录）', 400);
  }
  try {
    const abs = resolveInside(root, requested);
    return abs;
  } catch (error) {
    if (error instanceof WorkspacePathError) {
      throw new PtyError('PTY_CWD_OUTSIDE_WORKSPACE', 'cwd 必须位于工作区内：' + requested, 400);
    }
    throw error;
  }
}

function send(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // 对端已断，忽略。
  }
}

/**
 * 在已有的 http.Server 上挂 WebSocket 服务。
 *
 * 用 noServer + 手动 upgrade：只接管 /api/pty 路径，其余 upgrade 请求原样拒绝，
 * 避免与未来可能加的其它 WebSocket 端点抢连接。
 */
export function attachPtyWebSocket(server: Server, options: PtyWebSocketOptions): { close: () => Promise<void> } {
  const { manager, root } = options;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/api/pty') {
      // 不是本服务的路径：明确回 404 并断开，而不是留着一个悬挂连接。
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  };

  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws: WebSocket) => {
    let sessionId: string | null = null;
    let unsubscribe: (() => void) | null = null;

    const cleanup = (): void => {
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      // 连接断开就关会话：终端语义是「页面在才活着」，不做后台保活。
      if (sessionId) {
        manager.close(sessionId);
        sessionId = null;
      }
    };

    ws.on('message', (raw: Buffer) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        send(ws, { type: 'error', code: 'INVALID_JSON', message: '消息不是合法 JSON' });
        return;
      }
      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'init') {
        if (sessionId) {
          send(ws, { type: 'error', code: 'PTY_ALREADY_INIT', message: '该连接已绑定终端，请勿重复 init' });
          return;
        }
        try {
          const cwd = resolveCwd(root, msg.cwd);
          const cols = typeof msg.cols === 'number' ? msg.cols : undefined;
          const rows = typeof msg.rows === 'number' ? msg.rows : undefined;
          const created = manager.create(cwd, { cols, rows });
          sessionId = created.id;
          unsubscribe = manager.subscribe(created.id, (data) => send(ws, { type: 'data', data }));
          send(ws, { type: 'ready', id: created.id, shell: created.shell.kind, cwd });
        } catch (error) {
          const ptyError = error instanceof PtyError ? error : null;
          send(ws, {
            type: 'error',
            code: ptyError?.code ?? 'PTY_INIT_FAILED',
            message: ptyError?.message ?? (error instanceof Error ? error.message : String(error)),
          });
        }
        return;
      }

      if (!sessionId) {
        send(ws, { type: 'error', code: 'PTY_NOT_INIT', message: '请先发送 init 建立终端' });
        return;
      }

      if (type === 'input') {
        if (typeof msg.data !== 'string') {
          send(ws, { type: 'error', code: 'INVALID_INPUT', message: 'input.data 必须是字符串' });
          return;
        }
        if (!manager.write(sessionId, msg.data)) {
          send(ws, { type: 'error', code: 'PTY_WRITE_FAILED', message: '终端已结束，无法写入' });
        }
        return;
      }

      if (type === 'resize') {
        const cols = Number(msg.cols);
        const rows = Number(msg.rows);
        // 尺寸非法就静默忽略：错尺寸会让终端花屏，比不改更糟。
        manager.resize(sessionId, cols, rows);
        return;
      }

      if (type === 'close') {
        cleanup();
        send(ws, { type: 'exit', code: 0 });
        return;
      }

      send(ws, { type: 'error', code: 'UNKNOWN_MESSAGE', message: '未知消息类型：' + type });
    });

    /*
     * error 必须先于 close 兜住：WebSocket 的 'error' 事件若没有监听器，
     * Node 会把它当成未捕获异常抛出，**整个服务进程会崩**（不是只断这一个终端）。
     * 典型触发：网络中断、对端进程被杀、TLS 握手失败。
     * 这里只做清理，不上报——断线是终端语义的一部分，前端会自己显示断线提示。
     */
    ws.on('error', cleanup);
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.removeListener('upgrade', onUpgrade);
        for (const client of wss.clients) {
          try {
            client.close();
          } catch {
            // 忽略。
          }
        }
        wss.close(() => resolve());
      }),
  };
}
