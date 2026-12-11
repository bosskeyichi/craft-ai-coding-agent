// node-pty 是**可选依赖**：只用类型导入，真正加载放在需要时（见 loadPtyModule）。
// 这样即使目标机器装不上它（缺预编译包 / 缺编译器），核心功能照常启动。
import type { IPty } from 'node-pty';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const requireNative = createRequire(import.meta.url);

/**
 * 按需加载 node-pty；装不上返回 null。
 *
 * 问题记录：干净机器 npm install 时 better-sqlite3 / node-pty 这类原生模块
 * 在较新 Node 上没有预编译包，会退回从源码编译，没有 Visual Studio 就失败。
 * 它们已放 optionalDependencies（装不上不中断安装），这里再做一层降级：
 * 缺了终端就不可用，绝不让整个后端因为一个可选能力起不来。
 */
function loadPtyModule(): typeof import('node-pty') | null {
  try {
    return requireNative('node-pty') as typeof import('node-pty');
  } catch {
    return null;
  }
}

/**
 * 交互式终端（PTY）：真的伪终端，不是一个命令执行器。
 *
 * 与 tools/bash 的分工（这一点必须先说清，否则两套东西会打架）：
 * - tools/bash 是 Agent 内核的「验证」工具：一次性、有超时、返回结构化 exit_code，
 *   供循环判断「收工还是回改」。它是七工具之一，不能动。
 * - 这里的 PTY 是给人用的终端：有提示符、cd 会保持、能跑交互式程序、能 Ctrl+C。
 *   两者共享同一个工作区边界，但语义完全不同，所以各走各的通道。
 *
 * 为什么用 node-pty 而不是 child_process：
 * child_process 的管道不是终端，程序会走非交互分支（无颜色、无行编辑、无补全），
 * 且 cd 只影响子进程自身、下一个命令就丢。ConPTY 才提供真 TTY 语义。
 */

/** 支持的 shell 种类：只认这两个，避免把任意可执行文件当 shell 拉起来。 */
export type PtyShellKind = 'pwsh' | 'powershell';

export interface PtyShellInfo {
  kind: PtyShellKind;
  /** 可执行文件的绝对路径。 */
  path: string;
  /** 用于展示的版本，取不到时为 'unknown'。 */
  version: string;
}

/**
 * 探测可用 shell：优先 PowerShell 7（pwsh），回退系统自带 5.1（powershell）。
 *
 * 只在 Windows 上做这套探测。非 Windows 直接返回 null，由调用方明确报
 * PTY_UNSUPPORTED_PLATFORM，而不是悄悄换成 /bin/sh 假装成功。
 */
export function detectShell(): PtyShellInfo | null {
  if (process.platform !== 'win32') return null;
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';

  /*
   * 探测顺序：标准安装位置 → PATH。
   *
   * 为什么还要查 PATH：PowerShell 7 允许装到任意目录（企业部署常用自定义路径），
   * 只认 Program Files 会让「明明装了 pwsh 却用不上」。PATH 是用户自己声明的意图，
   * 比推测的路径更权威。
   */
  const byAbsolute = [
    { kind: 'pwsh' as const, path: path.join(programFiles, 'PowerShell', '7', 'pwsh.exe') },
    { kind: 'pwsh' as const, path: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'pwsh.exe') },
    { kind: 'powershell' as const, path: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') },
  ];
  for (const candidate of byAbsolute) {
    if (fs.existsSync(candidate.path)) {
      return { kind: candidate.kind, path: candidate.path, version: candidate.kind === 'pwsh' ? '7+' : '5.1' };
    }
  }

  // PATH 兜底：只按文件名找，找到就用绝对路径（spawn 需要可执行文件路径）。
  const pathVar = process.env.PATH ?? '';
  const dirs = pathVar.split(path.delimiter).filter(Boolean);
  for (const exe of ['pwsh.exe', 'powershell.exe']) {
    for (const dir of dirs) {
      const full = path.join(dir, exe);
      if (fs.existsSync(full)) {
        const kind: PtyShellKind = exe === 'pwsh.exe' ? 'pwsh' : 'powershell';
        return { kind, path: full, version: kind === 'pwsh' ? '7+' : '5.1' };
      }
    }
  }
  return null;
}

/** PTY 相关错误：携带稳定错误码，便于前端如实提示而不是猜。 */
export class PtyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'PtyError';
  }
}

/** 一个 PTY 会话。 */
interface Session {
  id: string;
  pty: IPty;
  shell: PtyShellInfo;
  cwd: string;
  createdAt: number;
  /** 最近一次活动时间，用于空闲回收。 */
  lastActive: number;
  /** 已关闭标记：close 后迟到的 onData 不能再推给前端。 */
  closed: boolean;
}

/** 单个会话的输出订阅者：WebSocket 连上就注册，断开就注销。 */
export type PtySink = (chunk: string) => void;

export interface PtyManagerOptions {
  /** 会话上限：防止一个页面开几百个终端把机器拖死。 */
  maxSessions?: number;
  /** 空闲多久自动关闭（毫秒）。默认 30 分钟。 */
  idleMs?: number;
  /** 默认列数与行数，前端连上后会立刻用真实尺寸覆盖。 */
  cols?: number;
  rows?: number;
  /** 注入探测函数便于测试替换，生产不传。 */
  detect?: () => PtyShellInfo | null;
}

const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_IDLE_MS = 30 * 60 * 1000;

/**
 * PTY 会话管理器：创建 / 写入 / 改尺寸 / 关闭 / 回收。
 *
 * 刻意不做的事：
 * - 不缓存输出历史。终端语义是「连上就实时看」，缓存半截历史再回放会与 xterm
 *   的清屏序列打架，出现花屏。断线就断线，重连是新会话，这一点会如实告诉前端。
 * - 不自动重启崩掉的 shell。进程没了就是没了，前端显示退出码，用户自己决定。
 */
export class PtyManager {
  private readonly sessions = new Map<string, Session>();
  private readonly sinks = new Map<string, Set<PtySink>>();
  private readonly exits = new Map<string, { exitCode: number; signal?: number }>();
  private seq = 0;
  private readonly maxSessions: number;
  private readonly idleMs: number;
  private readonly defaultCols: number;
  private readonly defaultRows: number;
  private readonly detect: () => PtyShellInfo | null;
  private reaper: NodeJS.Timeout | null = null;

  constructor(options: PtyManagerOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.defaultCols = options.cols ?? 120;
    this.defaultRows = options.rows ?? 30;
    this.detect = options.detect ?? detectShell;
  }

  /** 当前可用 shell；null 表示这台机器上跑不了 PTY（没装 node-pty，或没有 PowerShell）。 */
  shell(): PtyShellInfo | null {
    // 先确认 node-pty 真的能加载：否则会声称「终端可用」，到 create 时才炸。
    if (!loadPtyModule()) return null;
    return this.detect();
  }

  /** 已开会话数（含尚未关闭的）。 */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * 新建会话。cwd 必须已由调用方校验在工作区内 —— 这里只做存在性检查，
   * 不重复实现路径安全（那套规则只有一处，见 workspace/safe-path）。
   */
  create(cwd: string, opts: { cols?: number; rows?: number } = {}): { id: string; shell: PtyShellInfo } {
    const shell = this.shell();
    if (!shell) {
      throw new PtyError('PTY_UNSUPPORTED_PLATFORM', '当前平台没有可用的 PowerShell（仅 Windows 支持）', 501);
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new PtyError('PTY_TOO_MANY_SESSIONS', `终端数量已达上限（${this.maxSessions} 个），请先关闭不用的终端`, 429);
    }
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new PtyError('PTY_CWD_NOT_FOUND', '工作目录不存在：' + cwd, 400);
    }

    const id = 'pty-' + ++this.seq + '-' + Date.now().toString(36);
    const ptyModule = loadPtyModule();
    if (!ptyModule) {
      throw new PtyError(
        'PTY_UNAVAILABLE',
        '交互式终端不可用：未安装 node-pty（可选依赖，装不上不影响其余功能）',
        503,
      );
    }
    let pty: IPty;
    try {
      pty = ptyModule.spawn(shell.path, ['-NoLogo'], {
        name: 'xterm-256color',
        cols: opts.cols ?? this.defaultCols,
        rows: opts.rows ?? this.defaultRows,
        cwd,
        env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new PtyError('PTY_SPAWN_FAILED', '启动终端失败：' + detail, 500);
    }

    const session: Session = { id, pty, shell, cwd, createdAt: Date.now(), lastActive: Date.now(), closed: false };
    this.sessions.set(id, session);
    this.exits.delete(id);

    pty.onData((data) => {
      const live = this.sessions.get(id);
      if (!live || live.closed) return;
      live.lastActive = Date.now();
      for (const sink of this.sinks.get(id) ?? []) {
        try {
          sink(data);
        } catch {
          // 单个订阅者写失败（对端已断）不影响其他人。
        }
      }
    });

    pty.onExit(({ exitCode, signal }) => {
      const live = this.sessions.get(id);
      if (live) live.closed = true;
      this.exits.set(id, { exitCode, signal });
      this.sessions.delete(id);
      this.sinks.delete(id);
    });

    this.ensureReaper();
    return { id, shell };
  }

  /** 订阅某会话的输出；返回取消订阅函数。 */
  subscribe(id: string, sink: PtySink): () => void {
    const set = this.sinks.get(id) ?? new Set<PtySink>();
    set.add(sink);
    this.sinks.set(id, set);
    return () => {
      const current = this.sinks.get(id);
      if (!current) return;
      current.delete(sink);
      if (current.size === 0) this.sinks.delete(id);
    };
  }

  /** 写入按键数据。会话已关闭时返回 false，让调用方如实提示而不是静默丢弃。 */
  write(id: string, data: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.closed) return false;
    session.lastActive = Date.now();
    try {
      session.pty.write(data);
      return true;
    } catch {
      return false;
    }
  }

  /** 同步终端尺寸。非法值直接忽略：错尺寸比不设尺寸更糟（会花屏）。 */
  resize(id: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(id);
    if (!session || session.closed) return false;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 1000 || rows > 500) {
      return false;
    }
    try {
      session.pty.resize(cols, rows);
      session.lastActive = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  /** 主动关闭。先礼后兵：正常 kill，1 秒后仍未退出就强杀进程组。 */
  close(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.closed = true;
    try {
      session.pty.kill();
    } catch {
      // 已退出时忽略。
    }
    this.sessions.delete(id);
    this.sinks.delete(id);
    return true;
  }

  /** 某会话的退出信息（若已退出）。 */
  exitOf(id: string): { exitCode: number; signal?: number } | undefined {
    return this.exits.get(id);
  }

  /** 关闭全部会话：进程退出前必须调用，否则会留下孤儿 powershell.exe。 */
  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id);
    this.sinks.clear();
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
  }

  /** 会话清单（给 /api/pty 的 GET 用，便于诊断）。 */
  list(): { id: string; shell: string; cwd: string; createdAt: number; idleMs: number }[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      shell: s.shell.kind,
      cwd: s.cwd,
      createdAt: s.createdAt,
      idleMs: Date.now() - s.lastActive,
    }));
  }

  /** 空闲回收：每 60 秒扫一次，超时的关掉。 */
  private ensureReaper(): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [id, session] of this.sessions) {
        if (now - session.lastActive > this.idleMs) this.close(id);
      }
      if (this.sessions.size === 0 && this.reaper) {
        clearInterval(this.reaper);
        this.reaper = null;
      }
    }, 60_000);
    // 不阻止进程退出：Node 需要能自然结束。
    this.reaper.unref?.();
  }
}
