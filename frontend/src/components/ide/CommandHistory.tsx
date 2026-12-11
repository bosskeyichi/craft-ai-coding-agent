/**
 * 命令历史（超出对标产品的交互）：在命令面板之上补「用过什么」。
 * VS Code 的命令面板只记「最近使用」的排序，按名字覆盖；这里按「执行过什么」留痕：
 * 每条命令带执行次数与最近一次时间，可只筛高频、可清空，命中高亮沿用模糊匹配。
 *
 * 受控组件：历史数组由上层持久化（本地缓存或会话状态），组件只做筛选、排序与回调；
 * 不发请求、不写存储，也不会自己新增条目。
 */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import '../../styles/ide.css';

export interface CommandHistoryEntry {
  /** 命令 id，去重键。 */
  id: string;
  /** 展示名。 */
  label: string;
  /** 分组/来源，例如「视图」「运行」「终端」。 */
  group?: string;
  /** 执行次数。 */
  count: number;
  /** 最近一次执行时间（毫秒时间戳）。 */
  lastAt: number;
  /** 快捷键提示。 */
  hint?: string;
}

/** 只留命中命令的模糊匹配：按字符顺序命中即算，命中位置用于高亮。 */
export function matchCommand(label: string, query: string): number[] | null {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const text = label.toLowerCase();
  const hits: number[] = [];
  let cursor = 0;
  for (const char of q) {
    const found = text.indexOf(char, cursor);
    if (found < 0) return null;
    hits.push(found);
    cursor = found + 1;
  }
  return hits;
}

/** 相对时间：只给「刚刚 / N 分钟前 / N 小时前 / N 天前」，不引入日期库。 */
export function relativeTime(lastAt: number, now: number): string {
  const diff = Math.max(0, now - lastAt);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return '刚刚';
  if (diff < hour) return Math.floor(diff / minute) + ' 分钟前';
  if (diff < day) return Math.floor(diff / hour) + ' 小时前';
  return Math.floor(diff / day) + ' 天前';
}

interface Props {
  entries: readonly CommandHistoryEntry[];
  /** 点一条：把命令交回上层执行。 */
  onRun?: (entry: CommandHistoryEntry) => void;
  /** 清空历史；不传则不显示清空入口。 */
  onClear?: () => void;
  /** 只显示执行次数不低于该值的条目，默认 1。 */
  minCount?: number;
  /** 最多显示多少条，默认 8。 */
  limit?: number;
  /** 时间基准，便于测试固定「现在」；默认取当前时间。 */
  now?: number;
  title?: string;
  className?: string;
  /** 空态提示。 */
  emptyHint?: string;
}

export function CommandHistory(props: Props) {
  const { entries, onRun, onClear, className } = props;
  const minCount = props.minCount ?? 1;
  const limit = props.limit ?? 8;
  const title = props.title ?? '命令历史';
  const emptyHint = props.emptyHint ?? '执行过的命令会留在这里，按次数与最近时间排序';
  const now = props.now ?? Date.now();
  const [query, setQuery] = useState('');
  const [frequentOnly, setFrequentOnly] = useState(false);

  const rows = useMemo(() => {
    const matched: Array<{ entry: CommandHistoryEntry; hits: number[] }> = [];
    for (const entry of entries) {
      if (entry.count < minCount) continue;
      if (frequentOnly && entry.count < 2) continue;
      const hits = matchCommand(entry.label, query);
      if (hits === null) continue;
      matched.push({ entry, hits });
    }
    matched.sort((a, b) => (b.entry.count - a.entry.count) || (b.entry.lastAt - a.entry.lastAt));
    return matched.slice(0, limit);
  }, [entries, minCount, frequentOnly, query, limit]);

  function highlight(label: string, hits: number[]): ReactNode {
    if (hits.length === 0) return label;
    const set = new Set(hits);
    return [...label].map((char, index) =>
      set.has(index) ? (
        <span key={index} className="ide-cmd-hl">{char}</span>
      ) : (
        <span key={index}>{char}</span>
      ),
    );
  }

  return (
    <section className={'ide-cmdhist' + (className ? ' ' + className : '')} aria-label={title}>
      <header className="ide-cmdhist-head">
        <span className="ide-cmdhist-title">{title}</span>
        <span className="ide-cmdhist-count">{entries.length} 条</span>
        <div className="ide-cmdhist-tools">
          <input
            className="ide-cmdhist-search"
            type="search"
            value={query}
            placeholder="筛选命令"
            aria-label="筛选命令"
            onChange={(event) => setQuery(event.target.value)}
          />
          <button
            type="button"
            className={'ide-cmdhist-toggle' + (frequentOnly ? ' active' : '')}
            aria-pressed={frequentOnly}
            title="只看执行过多次的命令"
            onClick={() => setFrequentOnly((prev) => !prev)}
          >
            高频
          </button>
          {onClear ? (
            <button type="button" className="ide-cmdhist-toggle" title="清空命令历史" onClick={onClear}>
              清空
            </button>
          ) : null}
        </div>
      </header>
      {rows.length === 0 ? (
        <p className="ide-cmdhist-empty">{entries.length === 0 ? emptyHint : '没有命中当前筛选的命令'}</p>
      ) : (
        <ul className="ide-cmdhist-list">
          {rows.map(({ entry, hits }) => (
            <li key={entry.id}>
              <button type="button" className="ide-cmdhist-row" title={entry.label} onClick={() => onRun?.(entry)}>
                <Icon name="command" size={ICON_SIZES.sm} />
                <span className="ide-cmdhist-label">{highlight(entry.label, hits)}</span>
                {entry.group ? <span className="ide-cmdhist-group">{entry.group}</span> : null}
                <span className="ide-cmdhist-count-badge">{entry.count}</span>
                <span className="ide-cmdhist-time">{relativeTime(entry.lastAt, now)}</span>
                {entry.hint ? <span className="ide-cmdhist-hint"><kbd>{entry.hint}</kbd></span> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
