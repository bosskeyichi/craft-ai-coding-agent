/**
 * 终端 feature 出口。
 *
 * 两个标签，两条通道，都保留：
 * - PowerShell：xterm.js 渲染 + 后端 PTY（WebSocket /api/pty，ConPTY）。
 *   有提示符、cd 保持、能跑交互式程序、Ctrl+C 能中断。
 * - 命令执行：复用内核 bash（POST /api/terminal），返回结构化 exit_code。
 *   适合「跑一条命令看成败」，也是 Agent 验证语义的手动入口。
 *
 * 两者输出形态不同（字节流 vs 结构化结果），不能互相替代。
 * 装配入口是 TerminalPanel；单用 PtyTerminal 时不要传 embedded。
 */
export { default as PtyTerminal } from './PtyTerminal';
export { default as TerminalPanel } from './TerminalPanel';
