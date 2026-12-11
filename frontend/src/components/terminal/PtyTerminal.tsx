import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

/**
 * 真终端：xterm.js + 后端 PTY（WebSocket /api/pty）。
 *
 * 与旧的「命令输入 + 运行 + 退出码」完全不是一回事：
 * 这里有真提示符、cd 会保持、Ctrl+C 能中断、程序能跑交互式界面（vim 之类），
 * 因为后端给它的是一个 ConPTY 伪终端，而不是一条被管道接住的命令。
 *
 * 断线处理：不做「静默重连并假装没断」。连接一断就把原因写到终端里，
 * 用户看得见，也知道接下来该按重连。
 */

/** 服务端控制帧。数据帧的 data 是原始字节串，直接喂给 xterm。 */
type ServerFrame =
  | { type: 'ready'; id: string; shell: string; cwd: string }
  | { type: 'data'; data: string }
  | { type: 'error'; code: string; message: string }
  | { type: 'exit'; code: number };

export interface PtyTerminalProps {
  /** 起始目录（工作区相对路径）；空串即工作区根。 */
  cwd?: string;
  /** 重连键：变化时重建连接（例如切换工作区）。 */
  resetKey?: string;
  /** 关闭整个终端面板。 */
  onClose?: () => void;
  /**
   * 嵌入模式：由外层（TerminalPanel）提供标签行与关闭按钮，
   * 这里不再画自己的标题行 —— 否则「终端」标题和「关闭」会各出现两次。
   */
  embedded?: boolean;
  /** 连接状态回报：嵌进面板后，徽标由面板的标签行显示。 */
  onStatus?: (status: 'connecting' | 'ready' | 'closed' | 'failed', shell: string) => void;
}

/** 由 http(s) 页面地址推出 ws(s) 地址；同源，不需要额外配置。 */
function wsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return proto + '//' + window.location.host + '/api/pty';
}

export default function PtyTerminal({ cwd, resetKey, onClose, embedded = false, onStatus }: PtyTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [status, setStatus] = useState<'connecting' | 'ready' | 'closed' | 'failed'>('connecting');
  const [shellLabel, setShellLabel] = useState('');
  const [reconnectSeq, setReconnectSeq] = useState(0);

  /** 把一条系统提示写进终端：用灰色，和真实输出区分开。 */
  const note = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    const term = termRef.current;
    if (!term) return;
    const color = tone === 'error' ? '\x1b[31m' : '\x1b[90m';
    term.write('\r\n' + color + text + '\x1b[0m\r\n');
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new XTerm({
      // 字体与主题跟随应用：深色底 + 等宽字体，避免与全局配色打架。
      fontFamily: 'Consolas, "Cascadia Mono", "Courier New", monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      convertEol: false,
      scrollback: 5000,
      theme: {
        background: '#0b0d10',
        foreground: '#e6e8ec',
        cursor: '#e6e8ec',
        selectionBackground: '#2a3340',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    let disposed = false;
    const ws = new WebSocket(wsUrl());
    wsRef.current = ws;

    ws.onopen = () => {
      if (disposed) return;
      ws.send(JSON.stringify({ type: 'init', cwd: cwd ?? '', cols: term.cols, rows: term.rows }));
    };

    ws.onmessage = (event) => {
      if (disposed) return;
      let frame: ServerFrame;
      try {
        frame = JSON.parse(String(event.data)) as ServerFrame;
      } catch {
        return;
      }
      if (frame.type === 'ready') {
        setStatus('ready');
        setShellLabel(frame.shell);
        term.focus();
        return;
      }
      if (frame.type === 'data') {
        term.write(frame.data);
        return;
      }
      if (frame.type === 'error') {
        setStatus('failed');
        // 错误码与原文都写出来：用户要能据此判断是「没有 PowerShell」还是「目录越界」。
        note('[终端错误 ' + frame.code + '] ' + frame.message, 'error');
        return;
      }
      if (frame.type === 'exit') {
        setStatus('closed');
        note('[终端已关闭]');
      }
    };

    ws.onerror = () => {
      if (disposed) return;
      setStatus('failed');
      note('[无法连接终端] 后端 WebSocket 不可用（可能未启用 PTY）', 'error');
    };

    ws.onclose = () => {
      if (disposed) return;
      setStatus((prev) => (prev === 'failed' ? 'failed' : 'closed'));
    };

    // 按键 → 原样写入 PTY。xterm 已经处理好方向键、Ctrl 组合、粘贴。
    const dataSub = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data }));
    });

    // 尺寸同步：容器变化时重新 fit，并把新尺寸告诉 PTY，否则换行会错位。
    const resize = () => {
      if (disposed) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);

    return () => {
      disposed = true;
      observer.disconnect();
      dataSub.dispose();
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'close' }));
      } catch {
        // 已断开时忽略。
      }
      ws.close();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
    // resetKey 变化要重建整个连接：旧会话的 PTY 已被后端关闭。
  }, [cwd, resetKey, reconnectSeq, note]);

  const badge =
    status === 'ready'
      ? { text: (shellLabel === 'pwsh' ? 'PowerShell 7' : 'PowerShell 5.1') + ' · 已连接', tone: 'ok' }
      : status === 'connecting'
        ? { text: '连接中…', tone: 'idle' }
        : status === 'failed'
          ? { text: '连接失败', tone: 'bad' }
          : { text: '已关闭', tone: 'idle' };

  // 把状态回报给外层：嵌入模式下徽标由面板标签行渲染。
  useEffect(() => {
    onStatus?.(status, shellLabel);
  }, [status, shellLabel, onStatus]);

  return (
    // id 与活动栏的 aria-controls 对应，是面板的锚点，不能省。
    <div className="pty-dock" id={embedded ? undefined : 'section-terminal'}>
      {embedded ? null : (
        <div className="pty-head">
          <span className="pty-title">终端</span>
          <span className={'pty-badge ' + badge.tone}>{badge.text}</span>
          <span className="pty-spacer" />
          <button
            type="button"
            className="ide-btn"
            title="重新连接终端（当前会话会结束）"
            onClick={() => setReconnectSeq((n) => n + 1)}
          >
            重连
          </button>
          {onClose ? (
            <button type="button" className="ide-btn" title="关闭终端面板" onClick={onClose}>
              关闭
            </button>
          ) : null}
        </div>
      )}
      <div className="pty-body" ref={hostRef} />
    </div>
  );
}
