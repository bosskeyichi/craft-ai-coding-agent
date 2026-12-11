/** 对话工具卡的折叠态徽标：只做取数与格式化，不碰 React，便于单测。 */

/** 与 ChatPanel 里 ChatToolMessage 的最小结构对齐（这里只关心 name 与 step.result）。 */
export interface BadgeMessageLike {
  name: string;
  /** 工具调用参数（bash 用它显示命令摘要）。 */
  args?: Record<string, unknown>;
  step?: { result?: { ok?: boolean; data?: unknown } } | null;
}

/**
 * bash 步的退出码徽标：折叠态就能看到这次命令真实的结果。
 *
 * 修过的真实缺陷（实测「为何不执行」）：契约里 bash 的 ok=true 只表示
 * 「命令跑完了」，真实成败由 data.exit_code 表达，循环正是靠它决定要不要回改。
 * 但对话卡片原先只显示「完成」——用户看到「完成」以为删成功了，
 * 去检查发现文件还在，于是问「为何不执行」。
 *
 * 口径与 StepCard 的 stepDurationHint 保持一致：只认真拿到的数字，拿不到就不占位。
 */
export function bashExitBadge(message: BadgeMessageLike): string | null {
  if (message.name !== 'bash' || !message.step?.result?.ok) return null;
  const data = message.step.result.data;
  if (!data || typeof data !== 'object') return null;
  const exit = (data as { exit_code?: unknown }).exit_code;
  if (typeof exit !== 'number') return null;
  return 'exit ' + exit;
}

/**
 * bash 步的命令摘要：折叠态就能看到「到底执行了什么」。
 *
 * 修过的真实缺陷 ：三张卡都只显示「bash 完成 exit 1」，
 * 看不到执行的是 `/usr/bin/rm tB.txt` 还是 `rm tB.txt` ——
 * 用户没法判断错在哪，我也没法从截图定位，只能反复猜测。
 * 命令是这一步最核心的事实，必须折叠态可见。
 */
export function bashCommandLabel(message: BadgeMessageLike): string | null {
  if (message.name !== 'bash') return null;
  const raw = (message.args as { command?: unknown } | undefined)?.command;
  if (typeof raw !== 'string') return null;
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  if (!oneLine) return null;
  return oneLine.length > 42 ? oneLine.slice(0, 42) + '…' : oneLine;
}

/** 非 0 退出码要不要用警示色：只在真正拿到非 0 数字时为 true。 */
export function bashExitIsBad(message: BadgeMessageLike): boolean {
  const badge = bashExitBadge(message);
  return badge !== null && badge !== 'exit 0';
}
