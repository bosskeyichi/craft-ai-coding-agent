import type { WebRunPayload } from '../api/client';
import type { ChatMessage } from './chat';

/** 底部终端的一次执行结果：与 /api/terminal 的响应字段一一对应。 */
export interface TerminalViewState {
  command: string;
  cwd: string;
  timeout: string;
  exit: string;
  exitKind: 'idle' | 'ok' | 'bad';
  /** 执行状态行：待执行 / 执行中 / exit 0 · 59ms · cwd . / 失败原因。 */
  status: string;
  stdout: string;
  stderr: string;
}

/** 单个宿主会话在前端保存的界面上下文：切换会话时整体换掉。 */
export interface SessionUiState {
  task: string;
  runStatus: string;
  payload: WebRunPayload | null;
  /** 对话视图的消息历史：按会话隔离，切换会话整体换掉。 */
  chat: ChatMessage[];
  /** 本会话对话是否正在流式生成（控制停止按钮与并发输入）。 */
  chatBusy: boolean;
  /** 本会话所属工作区 root：'.' 或相对工作区根的子目录；文件树/打开文件按它映射请求路径。 */
  workspaceRoot: string;
  terminal: TerminalViewState;
}

export const EMPTY_SESSION_STATE: SessionUiState = {
  task: '',
  runStatus: '空闲',
  payload: null,
  chat: [],
  chatBusy: false,
  workspaceRoot: '.',
  terminal: {
    command: '',
    cwd: '.',
    timeout: '120000',
    exit: '—',
    exitKind: 'idle',
    status: '待执行 · Ctrl+Enter',
    stdout: '',
    stderr: '',
  },
};
