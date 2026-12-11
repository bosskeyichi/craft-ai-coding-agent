import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrastRatio, readToken } from '../frontend/src/lib/contrast';
import { chatLiveLine, LIVE_MIN_INTERVAL_MS, shouldPublishLive, timelineLiveLine } from '../frontend/src/lib/liveStatus';
import type { ChatMessage } from '../frontend/src/lib/chat';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND = path.resolve(HERE, '..', 'frontend');

function read(relative: string): string {
  return fs.readFileSync(path.join(FRONTEND, relative), 'utf8');
}

/** 列出前端 src 下全部 CSS（含子目录）。 */
function listCss(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.css')) out.push(full);
    }
  };
  walk(path.join(FRONTEND, 'src'));
  return out;
}

/** 按花括号平衡切出规则块，返回 { sel, body }：只用于「某条声明是否落在同一条规则里」这种判断。 */
function ruleBlocks(css: string): { sel: string; body: string }[] {
  const blocks: { sel: string; body: string }[] = [];
  const stack: number[] = [];
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] === '{') stack.push(i);
    else if (css[i] === '}') {
      const open = stack.pop();
      if (open === undefined) continue;
      let back = open - 1;
      while (back >= 0 && css[back] !== '{' && css[back] !== '}' && css[back] !== ';') back -= 1;
      blocks.push({ sel: css.slice(back + 1, open).replace(/\s+/g, ' ').trim(), body: css.slice(open + 1, i) });
    }
  }
  return blocks;
}

const TOKENS = read('src/styles/tokens.css');

describe('H4 对比度：信息性文案达 WCAG AA，--faint 只做装饰', () => {
  it('纯函数自检：黑底白字 21:1，同色 1:1', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBe(21);
    expect(contrastRatio('#8b919c', '#8b919c')).toBe(1);
  });

  it('深色档 --muted 在三种底色上都 ≥ 4.5（11.5px 信息性文案的落点）', () => {
    const muted = readToken(TOKENS, '--muted', 'dark');
    for (const bg of ['--bg', '--surface', '--surface-sunken', '--surface-code'] as const) {
      const ratio = contrastRatio(muted, readToken(TOKENS, bg, 'dark'));
      expect(ratio, '深色 ' + muted + ' / ' + bg).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('浅色档 --muted 在三种底色上都 ≥ 4.5', () => {
    const muted = readToken(TOKENS, '--muted', 'light');
    for (const bg of ['--bg', '--surface', '--surface-sunken', '--surface-code'] as const) {
      const ratio = contrastRatio(muted, readToken(TOKENS, bg, 'light'));
      expect(ratio, '浅色 ' + muted + ' / ' + bg).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('--faint 实测确实不达 4.5：所以它只能出现在装饰位置（这条断言锁住这个前提）', () => {
    const faint = readToken(TOKENS, '--faint', 'dark');
    expect(contrastRatio(faint, readToken(TOKENS, '--surface', 'dark'))).toBeLessThan(4.5);
    const faintLight = readToken(TOKENS, '--faint', 'light');
    expect(contrastRatio(faintLight, readToken(TOKENS, '--bg', 'light'))).toBeLessThan(4.5);
  });

  it('语义色前景达标：danger / ok 在各自底色上 ≥ 4.5', () => {
    expect(contrastRatio(readToken(TOKENS, '--danger', 'dark'), readToken(TOKENS, '--danger-bg', 'dark'))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(readToken(TOKENS, '--ok', 'dark'), readToken(TOKENS, '--surface', 'dark'))).toBeGreaterThanOrEqual(4.5);
  });

  it('小字规则块（font-xs / font-micro）不得再用 --faint 承载信息', () => {
    const offenders: string[] = [];
    for (const file of listCss()) {
      const css = fs.readFileSync(file, 'utf8');
      for (const block of ruleBlocks(css)) {
        const small = /font-size:\s*var\(--font-(?:xs|micro)\)/.test(block.body) || /font:\s*[^;]*var\(--font-(?:xs|micro)\)/.test(block.body);
        if (!small) continue;
        if (!/color:\s*var\(--faint\)/.test(block.body)) continue;
        offenders.push(path.basename(file) + ' ' + block.sel);
      }
    }
    expect(offenders, '这些 11.5px/10.5px 规则仍用 --faint：' + offenders.join(' | ')).toEqual([]);
  });
});

describe('H5 aria-live：整块列表不再播报，只播单行状态', () => {
  it('对话列表 aria-live=off，单行 role=status 承担播报', () => {
    const panel = read('src/components/ChatPanel.tsx');
    expect(panel).toContain('<div className="chat-list" aria-live="off">');
    expect(panel).not.toContain('<div className="chat-list" aria-live="polite">');
    expect(panel).toMatch(/<p className="sr-only" role="status" aria-live="polite" aria-atomic="true">/);
    expect(panel).toContain('useLiveAnnouncement(chatLiveLine(messages))');
  });

  it('实时时间线 aria-live=off，单行 role=status 承担播报', () => {
    const run = read('src/components/RunResult.tsx');
    expect(run).toContain('<div className="timeline" aria-live="off">');
    expect(run).not.toContain('<div className="timeline" aria-live="polite">');
    expect(run).toMatch(/<p className="sr-only" role="status" aria-live="polite" aria-atomic="true">/);
    expect(run).toContain('useLiveAnnouncement(timelineLiveLine(timeline, streaming))');
  });

  it('chatLiveLine 只报阶段，不随 token 变化', () => {
    const streaming: ChatMessage = { role: 'assistant', text: '生成', streaming: true };
    const done: ChatMessage = { role: 'assistant', text: '生成完成', streaming: false };
    expect(chatLiveLine([streaming])).toBe('生成中…');
    // 文本再长、再变，播报文案也不变——这正是「不打断读屏」的判据。
    expect(chatLiveLine([{ role: 'assistant', text: '生成中'.repeat(200), streaming: true }])).toBe('生成中…');
    expect(chatLiveLine([done])).toBe('已完成');
    expect(chatLiveLine([{ role: 'assistant', text: '', streaming: false, error: 'BOOM' }])).toBe('失败：BOOM');
    expect(chatLiveLine([{ role: 'assistant', text: 'x', streaming: false, stopped: true }])).toBe('已停止');
    expect(chatLiveLine([])).toBe('');
  });

  it('timelineLiveLine 只报两态，不随事件条数逐条播报', () => {
    expect(timelineLiveLine([], false)).toBe('');
    expect(timelineLiveLine([{ kind: 'note' }], true)).toBe('实时事件接收中…');
    expect(timelineLiveLine(new Array(50).fill({ kind: 'note' }), true)).toBe('实时事件接收中…');
    expect(timelineLiveLine([{ kind: 'note' }, { kind: 'text' }], false)).toBe('实时事件已结束，共 2 条');
  });

  it('节流：同文案不重复播报，窗口内不播报，超窗才播报', () => {
    expect(shouldPublishLive('生成中…', '生成中…', 99999)).toBe(false);
    expect(shouldPublishLive('', '生成中…', 0)).toBe(false);
    expect(shouldPublishLive('', '生成中…', LIVE_MIN_INTERVAL_MS)).toBe(true);
    expect(shouldPublishLive('生成中…', '已完成', LIVE_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(shouldPublishLive('生成中…', '已完成', LIVE_MIN_INTERVAL_MS)).toBe(true);
    expect(shouldPublishLive('已完成', '', 99999)).toBe(false);
  });
});

describe('H3 状态条：编码 / 缩进 / EOL / 光标接真实数据，不留假值', () => {
  const app = read('src/App.tsx');

  it('不再写死 Ln 1, Col 1，也不再弹光标 toast 占位', () => {
    expect(app).not.toContain('Ln 1, Col 1');
    expect(app).not.toContain("toast('光标位置：");
    expect(app).toContain("label: 'Ln ' + editor.cursor.line + ', Col ' + editor.cursor.col");
  });

  it('缩进落到编辑器内核（tabSize），不是只改本地 state', () => {
    expect(app).not.toContain('indentSize');
    expect(app).toContain('editor.setTabSize(next)');
    expect(app).toContain("label: '空格 ' + editor.tabSize");
    const kernel = read('src/components/editor/CodeMirrorEditor.tsx');
    expect(kernel).toContain('tabCompartment.current.of(EditorState.tabSize.of(tabSize))');
    expect(kernel).toContain('tabCompartment.current.reconfigure(EditorState.tabSize.of(tabSize))');
  });

  it('光标由编辑器内核上报真实行列', () => {
    const kernel = read('src/components/editor/CodeMirrorEditor.tsx');
    expect(kernel).toContain('onCursorChange?: (pos: { line: number; col: number }) => void;');
    expect(kernel).toContain('latest.current.onCursorChange?.({ line: line.number, col: head - line.from + 1 })');
    const hook = read('src/hooks/useEditor.ts');
    expect(hook).toContain('const [cursor, setCursor] = useState<{ line: number; col: number }>');
    const editor = read('src/components/FileEditor.tsx');
    expect(editor).toContain('onCursorChange={editor.setCursor}');
    expect(editor).toContain('tabSize={editor.tabSize}');
  });

  it('换行符由保存响应回填真实值（edit 响应的 eol）', () => {
    const hook = read('src/hooks/useEditor.ts');
    expect(hook).toContain("setEol(data.eol === 'crlf' ? 'CRLF' : 'LF')");
    expect(app).toContain("label: editor.eol");
    // 没有「点一下改 CRLF」的假切换：换行符不是前端能单方面改的设置。
    expect(app).not.toContain("换行符：点一下在 LF / CRLF 之间切换");
  });

  it('编码分区只陈述真实实现，且不再用 toast 占位', () => {
    expect(app).not.toContain("toast('编码：UTF-8（读文件按 UTF-8 解码）'");
    expect(app).not.toContain('编码：点一下查看');
    expect(app).toContain("title: '读文件按 UTF-8 解码（后端 /api/files/read）'");
  });

  it('五阶段状态由真实 trace 推导，不再恒 idle / 恒 blocked', () => {
    expect(app).toContain('buildPipeline(stageSteps, { live: running })');
    expect(app).not.toContain("state: running ? 'blocked' : 'idle'");
    const agents = read('src/App.tsx');
    expect(agents).toContain('toPipelineSteps(');
    expect(agents).toContain('stageSteps');
  });
});
