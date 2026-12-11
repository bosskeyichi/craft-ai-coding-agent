/**
 * 状态语义词：界面里「这行字是正常 / 忙碌 / 出错」的判定统一走这里，
 * 组件不再逐字猜测错误文案（S13 收敛，对应差距项 G11）。
 *
 * 设计约定：
 * - 枚举只有四档：idle（无状态/中性）、ok（收工）、busy（过程态）、bad（故障）。
 * - 判定优先级 bad → busy → ok → idle：先认错，再认过程，最后认完成。
 * - 样式映射只输出已有的 `.bad` 修饰类，不新增 CSS（样式文件由样式侧维护）。
 */

/** 四档状态枚举值，顺序即从"中性"到"故障"的展示顺序。 */
export const STATUS_KINDS = ['idle', 'ok', 'busy', 'bad'] as const;

/** 状态枚举：组件与测试都以此为准，不再出现裸字符串比较。 */
export type StatusKind = (typeof STATUS_KINDS)[number];

/** 判为 bad 的关键词：后端错误、运行失败、断链与英文 error/failed 都落在这里。 */
const BAD_WORDS = ['失败', '未连接', '错误', '异常', 'error', 'failed', 'fatal'];

/** 判为 busy 的关键词：生成中 / 运行中 / 执行中等过程态。 */
const BUSY_WORDS = ['运行中', '生成中', '执行中', '连接中', '加载中', '处理中'];

/** 判为 ok 的关键词：收工的完成态。 */
const OK_WORDS = ['就绪', '完成', '成功', 'ok', 'done'];

/** 把任意状态文案归一成枚举值；空文案算 idle，不认识的中性文案也算 idle。 */
export function statusKind(text: string | null | undefined): StatusKind {
  const raw = (text ?? '').trim().toLowerCase();
  if (!raw) return 'idle';
  if (BAD_WORDS.some((word) => raw.includes(word))) return 'bad';
  if (BUSY_WORDS.some((word) => raw.includes(word))) return 'busy';
  if (OK_WORDS.some((word) => raw.includes(word))) return 'ok';
  return 'idle';
}

/** 枚举 → 样式修饰类：目前只有 bad 有专属类，其余走组件默认样式。 */
export function statusClass(kind: StatusKind): string {
  return kind === 'bad' ? ' bad' : '';
}

/** 文案 → 样式修饰类（statusKind + statusClass 的组合入口，组件里最常用）。 */
export function statusBadClass(text: string | null | undefined): string {
  return statusClass(statusKind(text));
}

/** 对话工具卡片的运行状态（与 lib/chat.ts 的 ChatToolMessage.status 同型）。 */
export type ToolRunStatus = 'pending' | 'ok' | 'failed' | 'stopped';

/** 工具状态 → 枚举：pending 是过程态，failed 是故障态，stopped 是中性收尾。 */
export function toolStatusKind(status: ToolRunStatus): StatusKind {
  if (status === 'ok') return 'ok';
  if (status === 'failed') return 'bad';
  if (status === 'pending') return 'busy';
  return 'idle';
}

/** 工具状态 → 中文标签：卡片右上角那一行状态词。 */
export function toolStatusLabel(status: ToolRunStatus): string {
  if (status === 'ok') return '完成';
  if (status === 'failed') return '失败';
  if (status === 'pending') return '运行中';
  return '已中断';
}
