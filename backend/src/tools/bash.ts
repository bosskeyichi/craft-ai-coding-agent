import { exec, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { fail, succeed, type ToolDefinition, type ToolResult } from './types';
import { toPosixRel, WorkspacePathError } from '../workspace/safe-path';
import { resolveRealInside } from '../workspace/real-path';

interface BashArgs {
  command: string;
  cwd?: string;
  timeout_ms?: number;
}

/**
 * 单条命令长度护栏（实测：模型用几百次 echo 'hi' > a.txt 串联成一条超长命令失控）。
 * 超阈值直接拒绝并提示改用 write/edit 工具或拆成多次单条验证，不执行、不落盘。
 */
export const MAX_COMMAND_LENGTH = 2000;

interface ExecOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  spawnFailed: boolean;
  durationMs: number;
}

function runCommandUnix(command: string, cwd: string, timeoutMs: number): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnFailed = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    // detached: true 让 shell 成为新进程组组长；超时后可整组终止，
    // 避免只杀掉 shell、留下 sleep 等孙进程。
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        stdout,
        stderr,
        exitCode,
        timedOut,
        spawnFailed,
        durationMs: Date.now() - startedAt,
      });
    };

    const append = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      if (target === 'stdout') stdout += text;
      else stderr += text;
      if (stdout.length + stderr.length > 10 * 1024 * 1024 && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* 进程可能已退出 */
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => append('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => append('stderr', chunk));

    child.on('error', (error) => {
      spawnFailed = true;
      stderr += error.message;
      finish(1);
    });

    child.on('close', (code, signal) => {
      if (timedOut) finish(124);
      else if (code !== null) finish(code);
      else finish(signal ? 1 : 0);
    });

    timer = setTimeout(() => {
      if (settled || !child.pid) return;
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* 进程可能已经退出 */
        }
      }
    }, timeoutMs);
  });
}

function runCommand(command: string, cwd: string, timeoutMs: number): Promise<ExecOutcome> {
  if (process.platform !== 'win32') {
    return runCommandUnix(command, cwd, timeoutMs);
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let timedOutFlag = false;
    let settled = false;
    let treeKiller: NodeJS.Timeout | undefined;

    const child = exec(
      command,
      {
        cwd,
        // 留出 200ms，让进程树清理先于 exec 自身的超时回调执行。
        timeout: timeoutMs + 200,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (settled) return;
        settled = true;
        if (treeKiller) clearTimeout(treeKiller);

        const durationMs = Date.now() - startedAt;
        const err = error as
          | (Error & { code?: number | string; killed?: boolean; signal?: string })
          | null;
        const numericCode = err && typeof err.code === 'number' ? err.code : undefined;
        const spawnFailed = Boolean(err && typeof err.code === 'string');
        const timedOut =
          timedOutFlag ||
          (Boolean(err && (err.killed || err.signal === 'SIGTERM')) && numericCode === undefined);

        let exitCode = 0;
        if (timedOut) {
          exitCode = 124;
        } else if (err) {
          exitCode = numericCode ?? 1;
        }

        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
          timedOut,
          spawnFailed,
          durationMs,
        });
      },
    );

    treeKiller = setTimeout(() => {
      if (settled) return;
      timedOutFlag = true;
      const pid = child.pid;
      if (!pid) return;
      // Windows：连同 cmd.exe 的子进程一起终止，避免留下孤儿 node 进程。
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      }).on('error', () => {
        /* 进程树清理是尽力而为；exec 自身的 timeout 仍会兜底 */
      });
    }, timeoutMs);

    child.on('close', () => {
      if (treeKiller) clearTimeout(treeKiller);
    });
  });
}

/**
 * Windows 上的 Unix 命令翻译。
 *
 * 问题记录：桌面端里 `rm hsy.txt` 反复 exit 1，
 * 卡片显示命令明明是 `rm hsy.txt`（不是 /usr/bin/rm）。
 *
 * 根因：桌面端从资源管理器启动，继承的是**系统 PATH**，
 * 而 rm/mv/cp/cat/ls 这些都是 Git Bash / MSYS 提供的，系统里根本没有。
 * 实测（纯净 PATH）：
 *   rm a.txt   → 'rm' 不是内部或外部命令，exit 1
 *   del /f /q a.txt → 成功
 *
 * 更隐蔽的是：开发机上测不出来 —— 开发用的 shell 自带这些命令，
 * 所以「开发机能跑」和「用户跑不了」同时成立。
 *
 * 修法：保持 cmd.exe（它支持 && 串联、管道、重定向，模型常用），
 * 但把命令开头的 Unix 文件操作翻译成 cmd 等价命令。
 * 只翻译**命令开头**的简单形态，复杂管道一律不动，宁可原样执行也不猜。
 */
const UNIX_TO_CMD: Record<string, (args: string[]) => string | null> = {
  rm: (args) => {
    const hasRecursive = args.some((a) => /^-[a-zA-Z]*[rf]/i.test(a));
    const targets = args.filter((a) => !a.startsWith('-'));
    if (targets.length === 0) return null;
    const quoted = targets.map(quoteCmdArg).join(' ');
    return hasRecursive ? `rmdir /s /q ${quoted}` : `del /f /q ${quoted}`;
  },
  mv: (args) => {
    const targets = args.filter((a) => !a.startsWith('-'));
    if (targets.length !== 2) return null;
    return `move /y ${quoteCmdArg(targets[0])} ${quoteCmdArg(targets[1])}`;
  },
  cp: (args) => {
    const targets = args.filter((a) => !a.startsWith('-'));
    if (targets.length !== 2) return null;
    return `copy /y ${quoteCmdArg(targets[0])} ${quoteCmdArg(targets[1])}`;
  },
  cat: (args) => {
    const targets = args.filter((a) => !a.startsWith('-'));
    if (targets.length !== 1) return null;
    return `type ${quoteCmdArg(targets[0])}`;
  },
  ls: (args) => {
    const targets = args.filter((a) => !a.startsWith('-'));
    return targets.length === 0 ? 'dir' : `dir ${targets.map(quoteCmdArg).join(' ')}`;
  },
};

/** cmd 下含空格/中文的路径要加引号。 */
function quoteCmdArg(value: string): string {
  const raw = value.trim();
  if (!raw) return raw;
  if (/^".*"$/.test(raw)) return raw;
  return /\s/.test(raw) ? '"' + raw + '"' : raw;
}

/** 把一段（&& 拆分后）Unix 文件命令翻译成 cmd 等价；不认识的返回 null。 */
function translateSegment(segment: string): string | null {
  const trimmed = segment.trim();
  if (!trimmed) return null;
  // 允许无参数形态（`ls` 单独出现时也要能翻译成 dir）。
  const match = trimmed.match(/^([a-zA-Z]+)(?:\s+(.*))?$/);
  if (!match) return null;
  const [, name, rest] = match;
  const handler = UNIX_TO_CMD[name.toLowerCase()];
  if (!handler) return null;
  // 简单分词：按空白切，保留引号内的内容不切。
  const args = (rest ?? '').match(/(?:"[^"]*"|\S+)/g) ?? [];
  return handler(args);
}

/**
 * Windows 下把命令里的 Unix 文件操作翻译成 cmd 等价命令。
 * 用 && / ; 串联时逐段翻译；任一段不认识就整体原样返回（绝不猜）。
 */
export function translateForCmd(command: string): string {
  if (process.platform !== 'win32') return command;
  const raw = command.trim();
  if (!raw) return command;
  // 已明显是 cmd 命令（del/move/copy/type/dir/rmdir）时不动。
  if (/^(del|erase|move|copy|type|dir|rmdir|md|mkdir|cd|set|echo)\b/i.test(raw)) return command;
  const parts = raw.split(/(&&)/);
  let changed = false;
  const out = parts.map((part) => {
    if (part === '&&') return part;
    const translated = translateSegment(part);
    if (translated) {
      changed = true;
      return translated;
    }
    return part;
  });
  return changed ? out.join('') : command;
}

/** 标准 Linux 命令目录前缀：这些前缀在 Windows 上不存在，去掉后语义不变。 */
const LINUX_BIN_PREFIX = /^\/(?:usr\/)?s?bin\/(?=[A-Za-z0-9_.-]+(?:\s|$))/;

/**
 * 把 `/usr/bin/rm x` 这类命令去掉标准前缀，变成 `rm x`。
 * 只在命令**开头**命中四个标准目录时改写；其余原样返回，绝不猜测。
 */
export function rewriteLinuxPrefix(command: string): string {
  const raw = (command ?? '').trim();
  if (!raw) return command;
  if (!LINUX_BIN_PREFIX.test(raw)) return command;
  return raw.replace(LINUX_BIN_PREFIX, '');
}

export const bashTool: ToolDefinition<BashArgs> = {
  name: 'bash',
  stage: 'verify',
  description:
    '在工作区执行 shell 命令。两种用途：① 文件操作（重命名 mv、复制 cp、删除 rm、建目录 mkdir——这些没有专用工具，必须用 bash）；② 验证（跑测试/构建，输出含 exit code：0 通过，非 0 需回改）。',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的命令' },
      cwd: { type: 'string', description: '工作目录（相对工作区），默认 "."', default: '.' },
      timeout_ms: { type: 'number', description: '超时毫秒，默认 120000', default: 120000 },
    },
    required: ['command'],
    additionalProperties: false,
  },
  async run(args, ctx): Promise<ToolResult> {
    try {
      if (!args.command || typeof args.command !== 'string') {
        return fail('verify', 'bash', { code: 'INVALID_ARGS', message: 'command 必填' });
      }
      if (args.command.length > MAX_COMMAND_LENGTH) {
        return fail('verify', 'bash', {
          code: 'COMMAND_TOO_LONG',
          message: `命令长度 ${args.command.length} 超过上限 ${MAX_COMMAND_LENGTH} 字符，已拒绝执行`,
          hint: '写文件请用 write / edit 工具；验证请用项目既有命令（如 npm run test）或单条简短命令，不要用 echo > 文件 或 && 串联批量操作',
        });
      }

      /*
       * 自动改写 Linux 绝对路径命令。
       *
       * 问题记录：模型输出 /usr/bin/rm tB.txt，执行器是 cmd.exe，
       * 该路径不存在 → exit 1 → 文件没删，并且连续重复三次。
       * 只给一句「请改用裸命令名」不足以让 7B 模型自我纠正。
       *
       * /usr/bin/rm tB.txt 与 rm tB.txt 语义完全一致，去掉标准前缀是安全的：
       * 只处理 /bin /sbin /usr/bin /usr/sbin 这四个前缀后紧跟命令名的形态，
       * 其余原样执行，绝不猜测。
       */
      // 先去掉 Linux 绝对路径前缀，再把 Unix 文件命令翻译成 cmd 等价命令。
      const stripped = rewriteLinuxPrefix(args.command);
      const command = translateForCmd(stripped);
      const rewriteNote = command === args.command
        ? ''
        : '\n[已自动改写] ' + JSON.stringify(args.command) + ' → ' + JSON.stringify(command)
          + '（Windows 的 cmd 里没有 rm/mv/cp/cat/ls 这些 Unix 命令，已翻译成等价写法；语义一致）';

      const absCwd = await resolveRealInside(ctx.root, args.cwd ?? '.');
      const stat = await fs.stat(absCwd).catch(() => null);
      if (!stat) {
        return fail('verify', 'bash', {
          code: 'NOT_FOUND',
          message: `工作目录不存在：${args.cwd ?? '.'}`,
        });
      }
      if (!stat.isDirectory()) {
        return fail('verify', 'bash', {
          code: 'NOT_A_DIRECTORY',
          message: `cwd 不是目录：${args.cwd ?? '.'}`,
        });
      }

      const timeoutMs = Math.min(Math.max(args.timeout_ms ?? 120000, 1000), 600000);
      const outcome = await runCommand(command, absCwd, timeoutMs);
      const rel = toPosixRel(ctx.root, absCwd);

      if (outcome.spawnFailed) {
        return fail('verify', 'bash', {
          code: 'BASH_SPAWN_FAILED',
          message: `命令无法启动：${outcome.stderr || args.command}`,
        });
      }

      const data = {
        command,
        ...(command === args.command ? {} : { requested_command: args.command }),
        cwd: rel,
        exit_code: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        duration_ms: outcome.durationMs,
        timed_out: outcome.timedOut,
      };
      const body = [outcome.stdout.trimEnd(), outcome.stderr.trimEnd()]
        .filter((part) => part !== '')
        .join('\n');
      const text = [
        `$ ${command}`,
        body,
        `exit code: ${outcome.exitCode}${outcome.timedOut ? '（超时终止）' : ''}`,
        `duration: ${outcome.durationMs}ms`,
      ]
        .filter((line) => line !== '')
        .join('\n');

      // exit code 非 0 就是失败：不能把「命令报错」当成成功交回去，
      // 否则模型（和用户）会把一次真实的 mv/测试失败当成「已完成」。
      // data 原样保留，data.exit_code 仍是唯一验证依据。
      // exit code 非 0 仍是「命令执行成功、但结果非 0」：既有契约靠 data.exit_code 判定，
      // 循环与终端都依赖这一点，不能改成工具失败。这里只在提示里补一条可操作建议。
      const isSameFile = /are the same file/i.test(outcome.stderr ?? '');

      /*
       * Windows 上把命令写成了 Linux 绝对路径。
       *
       * 案例（实测 + 真机复现）：模型输出 `/usr/bin/rm hsy.txt`，
       * 执行器是 cmd.exe，该路径不存在 → exit 1 → 文件没删。
       * 用户看到「完成」却发现问题依旧。只报 exit 1 不足以让模型自己纠正，
       * 这里直接点明原因并给出正确写法。
       */
      const linuxAbsPath = /(^|[\s"'])\/(usr\/)?(bin|sbin|etc|opt|var)\//.test(args.command)
        || /(^|[\s"'])~\//.test(args.command);
      const linuxHint = linuxAbsPath
        ? '\n提示：这条命令用了 Linux 绝对路径，但执行器是 Windows 的 cmd.exe，该路径不存在。'
          + '请改用裸命令名（如 rm hsy.txt），不要写 /usr/bin/rm 这类前缀。'
        : '';

      const textWithHint = (isSameFile
        // Windows 文件系统大小写不敏感：只改大小写会被判成同一个文件，模型需要知道怎么绕。
        ? text + '\n提示：源与目标被当成同一个文件（Windows 路径不区分大小写）。'
          + '只改大小写请分两步：mv "旧名" "旧名.tmp" 再 mv "旧名.tmp" "新名"'
        : text) + linuxHint + rewriteNote;
      return succeed('verify', 'bash', data, textWithHint);
    } catch (e) {
      if (e instanceof WorkspacePathError) {
        return fail('verify', 'bash', { code: e.code, message: e.message });
      }
      throw e;
    }
  },
};
