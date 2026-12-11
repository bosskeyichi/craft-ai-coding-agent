import { useId } from 'react';
import Icon, { ICON_SIZES } from './common/icons';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { cn } from '@/lib/utils';

/** 帮助页的一行：分组标题行只有 title，快捷键行提供三列表格的三列。 */
export type HelpRow =
  | { kind: 'group'; title: string }
  | { kind: 'shortcut'; action: string; keys: string[]; description: string };

/** 快捷键清单：只登记外壳与输入区真实注册过的键位，未接线的键位不写进来。 */
export const HELP_ROWS: HelpRow[] = [
  { kind: 'group', title: '全局' },
  { kind: 'shortcut', action: '命令面板', keys: ['Ctrl', 'K'], description: '打开或关闭命令面板，检索命令与文件' },
  { kind: 'shortcut', action: '切换视图', keys: ['Ctrl', '1…7'], description: '依次切到对话、工作区、运行、回放、对比、会话、历史' },
  { kind: 'shortcut', action: '显示/隐藏终端', keys: ['Ctrl', '`'], description: '底部终端面板展开或收起' },
  { kind: 'shortcut', action: '打开帮助', keys: ['?'], description: 'Shift+/ 输入问号；焦点在输入框内时不触发' },
  { kind: 'shortcut', action: '关闭浮层', keys: ['Esc'], description: '关闭帮助、命令面板与删除确认卡' },
  { kind: 'group', title: '任务与对话' },
  { kind: 'shortcut', action: '运行当前任务', keys: ['Ctrl', 'Enter'], description: '任务输入框内直接运行，等同点「运行」' },
  { kind: 'shortcut', action: '发送消息', keys: ['Enter'], description: '对话输入框发送；输入法组合中的回车不发送' },
  { kind: 'shortcut', action: '换行', keys: ['Shift', 'Enter'], description: '对话输入框内换行，不发送' },
  { kind: 'group', title: '命令面板' },
  { kind: 'shortcut', action: '选择命令', keys: ['↑', '↓'], description: '在命令列表中上下移动高亮项' },
  { kind: 'shortcut', action: '执行命令', keys: ['Enter'], description: '运行当前高亮命令并关闭面板' },
  { kind: 'shortcut', action: '关闭面板', keys: ['Esc'], description: '收起面板，焦点回到打开它的控件' },
  { kind: 'group', title: '确认与开关' },
  { kind: 'shortcut', action: '循环焦点', keys: ['Tab', 'Shift+Tab'], description: '删除确认卡的两个按钮之间循环，不会跑到卡片背后' },
  { kind: 'shortcut', action: '切换开关', keys: ['空格'], description: '聚焦「实时流式（SSE）」等开关后切换状态' },
];

/** 帮助页热键：Shift+/ 即问号。接线方先判焦点不在输入框，再调用本函数。 */
export function isHelpShortcut(event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): boolean {
  return event.key === '?' && !event.ctrlKey && !event.metaKey && !event.altKey;
}

export interface HelpDialogProps {
  open: boolean;
  onClose: () => void;
}

/** 把扁平的 HELP_ROWS 按 group 拆成分组：Tabs 的一个标签页对应一组快捷键。 */
function groupRows(rows: HelpRow[]): { title: string; shortcuts: Extract<HelpRow, { kind: 'shortcut' }>[] }[] {
  const groups: { title: string; shortcuts: Extract<HelpRow, { kind: 'shortcut' }>[] }[] = [];
  for (const row of rows) {
    if (row.kind === 'group') groups.push({ title: row.title, shortcuts: [] });
    else groups[groups.length - 1]?.shortcuts.push(row);
  }
  return groups.filter((group) => group.shortcuts.length > 0);
}

/**
 * 快捷键帮助页：分组用 Tabs 承载，每组一张三列表（操作 / 键位 / 说明）。
 * 浮层本体交给 shadcn 的 Dialog：焦点陷阱、Esc 关闭、关闭后焦点归还都是内置行为，
 * 不再手写 keydown 循环。视觉仍走本项目令牌（globals.css 的 --ui-* 映射到 tokens.css）。
 */
export default function HelpDialog({ open, onClose }: HelpDialogProps) {
  const titleId = useId() + '-title';
  const groups = groupRows(HELP_ROWS);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent
        id="help-dialog"
        role="dialog"
        aria-labelledby={titleId}
        className="flex max-h-[72vh] w-[min(560px,100%)] max-w-[min(560px,100%)] flex-col gap-0 overflow-hidden p-0"
        style={{ boxShadow: '0 12px 40px rgba(0, 0, 0, 0.18)' }}
      >
        <DialogHeader className="flex-row items-center gap-2 border-b border-border px-3 py-2.5 text-left sm:text-left">
          <Icon name="command" size={ICON_SIZES.md} />
          <DialogTitle id={titleId} className="flex-1 text-[var(--font-title)] tracking-[var(--tracking-tight)]">
            快捷键帮助
          </DialogTitle>
        </DialogHeader>

        <Tabs defaultValue={groups[0]?.title} className="flex min-h-0 flex-1 flex-col gap-0">
          <TabsList className="mx-3 mt-2 h-auto flex-wrap justify-start gap-1 rounded-md bg-transparent p-0">
            {groups.map((group) => (
              <TabsTrigger
                key={group.title}
                value={group.title}
                className="h-7 rounded-sm px-2.5 text-[var(--font-xs)] data-[state=active]:bg-[var(--surface-active)] data-[state=active]:text-[var(--text)] data-[state=active]:shadow-none"
              >
                {group.title}
              </TabsTrigger>
            ))}
          </TabsList>
          {groups.map((group) => (
            <TabsContent key={group.title} value={group.title} className="mt-0 min-h-0 overflow-y-auto px-3 pb-2.5 pt-1">
              <table id="help-shortcuts" className="w-full border-collapse text-[var(--font-sm)]">
                <thead>
                  <tr>
                    {['操作', '键位', '说明'].map((label) => (
                      <th
                        key={label}
                        scope="col"
                        className={cn(
                          'border-b border-border px-2 py-1.5 text-left font-semibold',
                          'text-[var(--font-xs)] tracking-[0.04em] text-[var(--muted)]',
                        )}
                      >
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {group.shortcuts.map((row, index) => (
                    <tr key={row.action + '-' + index}>
                      <td className="border-b border-[var(--border-faint)] px-2 py-1.5 text-[var(--text-body)]">{row.action}</td>
                      <td className="border-b border-[var(--border-faint)] px-2 py-1.5">
                        <span className="inline-flex items-center gap-[3px] whitespace-nowrap">
                          {row.keys.map((key) => <kbd key={key}>{key}</kbd>)}
                        </span>
                      </td>
                      <td className="border-b border-[var(--border-faint)] px-2 py-1.5 text-[var(--text-body)]">{row.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TabsContent>
          ))}
        </Tabs>

        <DialogFooter className="flex-row items-center justify-between gap-3 border-t border-border px-3 py-1.5 text-[var(--font-xs)] text-[var(--muted)] sm:justify-between">
          <span>Windows / Linux 用 Ctrl，macOS 用 ⌘</span>
          <span className="inline-flex items-center gap-[3px]">
            <kbd>Esc</kbd> 关闭
            <Button variant="ghost" size="sm" className="ml-2 h-6 px-2 text-[var(--font-xs)]" onClick={onClose}>
              知道了
            </Button>
          </span>
        </DialogFooter>
        <DialogDescription className="sr-only">本项目全部快捷键，按分组切换查看。</DialogDescription>
      </DialogContent>
    </Dialog>
  );
}
