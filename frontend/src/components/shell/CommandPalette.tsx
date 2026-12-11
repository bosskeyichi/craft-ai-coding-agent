import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import Icon, { ICON_SIZES } from '../common/icons';
import type { IconName } from '../common/icons';
import { fuzzyMatch } from '../../lib/fuzzy';

export interface Command {
  id: string;
  title: string;
  group: string;
  hint?: string;
  icon: IconName;
  run: () => void;
}

interface Props {
  open: boolean;
  commands: Command[];
  onClose: () => void;
}

/** 最近使用的持久化 key 与容量：Linear 式「最近使用」置顶分组。 */
const RECENT_KEY = 'coding-agent-palette-recent';
const RECENT_LIMIT = 5;

function loadRecent(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveRecent(ids: string[]): void {
  try { window.localStorage.setItem(RECENT_KEY, JSON.stringify(ids.slice(0, RECENT_LIMIT))); } catch { /* 隐私模式静默 */ }
}

/** 命中字符高亮：子串按位置分段，命中的字重加重（不做色块，保持 Linear 的克制）。 */
function Highlight({ text, positions }: { text: string; positions: number[] }) {
  if (positions.length === 0) return <>{text}</>;
  const parts: Array<{ hit: boolean; text: string }> = [];
  const set = new Set(positions);
  let buffer = '';
  let hit = set.has(0);
  for (let i = 0; i < text.length; i += 1) {
    const current = set.has(i);
    if (current !== hit && buffer) {
      parts.push({ hit, text: buffer });
      buffer = '';
    }
    hit = current;
    buffer += text[i];
  }
  if (buffer) parts.push({ hit, text: buffer });
  return (
    <>
      {parts.map((part, index) =>
        part.hit ? <mark key={index} className="wb-cmd-hl">{part.text}</mark> : <span key={index}>{part.text}</span>,
      )}
    </>
  );
}

/** ⌘K 命令面板：过滤、上下键导航、Enter 执行、Escape 关闭，完整 aria 语义。 */
export default function CommandPalette({ open, commands, onClose }: Props) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    restoreRef.current = document.activeElement;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      // 关闭后焦点回到打开它的控件，键盘用户不会掉回页面开头。
      const back = restoreRef.current;
      if (back instanceof HTMLElement && document.contains(back)) back.focus();
    };
  }, [open]);

  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    if (!open) return;
    setRecent(loadRecent());
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) {
      // 无查询：最近使用置顶分组，其余保持注册顺序；去重避免同一命令出现两次。
      const top = recent
        .map((id) => commands.find((command) => command.id === id))
        .filter((command): command is Command => command !== undefined);
      const rest = commands.filter((command) => !recent.includes(command.id));
      return [...top, ...rest];
    }
    const scored = commands
      .map((command) => {
        const titleHit = fuzzyMatch(command.title, q);
        if (titleHit) return { command, score: titleHit.score + 10, positions: titleHit.positions, field: 'title' as const };
        const groupHit = fuzzyMatch(command.group, q);
        if (groupHit) return { command, score: groupHit.score, positions: [] as number[], field: 'group' as const };
        return null;
      })
      .filter((hit): hit is NonNullable<typeof hit> => hit !== null)
      .sort((a, b) => b.score - a.score);
    return scored.map((hit) => hit.command);
  }, [commands, query, recent]);

  // 命中的标题字符位置：分组命中不标注（列表按标题渲染）。
  const hitPositions = useMemo(() => {
    const q = query.trim();
    if (!q) return new Map<string, number[]>();
    const map = new Map<string, number[]>();
    for (const command of filtered) {
      const hit = fuzzyMatch(command.title, q);
      if (hit) map.set(command.id, hit.positions);
    }
    return map;
  }, [filtered, query]);

  useEffect(() => { setActive((prev) => Math.min(prev, Math.max(0, filtered.length - 1))); }, [filtered.length]);

  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // Ctrl+N / Ctrl+P 与上下键等价，兼容不用方向键的键盘习惯。
    const down = event.key === 'ArrowDown' || (event.ctrlKey && event.key.toLowerCase() === 'n');
    const up = event.key === 'ArrowUp' || (event.ctrlKey && event.key.toLowerCase() === 'p');
    if (down) { event.preventDefault(); setActive((i) => Math.min(filtered.length - 1, i + 1)); }
    if (up) { event.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    if (event.key === 'Enter') {
      event.preventDefault();
      const command = filtered[active];
      if (command) {
        saveRecent([command.id, ...loadRecent().filter((id) => id !== command.id)]);
        onClose();
        command.run();
      }
    }
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
  }

  if (!open) return null;

  let lastGroup = '';
  const showRecentLabel = query.trim() === '' && recent.length > 0;
  return (
    <div className="wb-palette-backdrop" onPointerDown={onClose}>
      <div className="wb-palette" role="dialog" aria-modal="true" aria-label="命令面板"
        onPointerDown={(event) => event.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="wb-palette-input-row">
          <Icon name="command" size={ICON_SIZES.lg} />
          <input
            ref={inputRef}
            value={query}
            placeholder="输入命令名或分组…"
            aria-label="搜索命令"
            aria-controls="wb-palette-list"
            aria-activedescendant={filtered[active] ? 'wb-cmd-' + filtered[active].id : undefined}
            onChange={(event) => setQuery(event.target.value)}
          />
          <kbd>Esc</kbd>
        </div>
        <div
          className="wb-palette-list"
          id="wb-palette-list"
          ref={listRef}
          role="listbox"
          aria-label="命令列表"
        >
          {filtered.length === 0 ? (
            <div className="wb-palette-empty">没有匹配的命令</div>
          ) : filtered.map((command, index) => {
            const showGroup = command.group !== lastGroup;
            lastGroup = command.group;
            const positions = hitPositions.get(command.id) ?? [];
            return (
              <div key={command.id}>
                {showGroup ? (
                  <div className="wb-palette-group" role="presentation" aria-hidden="true">
                    {showRecentLabel && index === 0 ? '最近使用' : command.group}
                  </div>
                ) : null}
                <div
                  id={'wb-cmd-' + command.id}
                  role="option"
                  aria-selected={index === active}
                  data-active={index === active}
                  className={'wb-palette-item' + (index === active ? ' active' : '')}
                  onPointerEnter={() => setActive(index)}
                  onClick={() => {
                    saveRecent([command.id, ...recent.filter((id) => id !== command.id)]);
                    onClose();
                    command.run();
                  }}
                >
                  <Icon name={command.icon} size={ICON_SIZES.lg} />
                  <span className="wb-cmd-title"><Highlight text={command.title} positions={positions} /></span>
                  {command.hint ? <span className="wb-cmd-hint">{command.hint}</span> : null}
                </div>
              </div>
            );
          })}
        </div>
        <div className="wb-palette-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 执行</span>
          <span><kbd>Esc</kbd> 关闭</span>
          <span><kbd>?</kbd> 帮助</span>
          <span className="wb-palette-count">{filtered.length} / {commands.length}</span>
        </div>
      </div>
    </div>
  );
}
