/**
 * 编辑器内核：CodeMirror 6。
 *
 * 文档铁律 1 要求「编辑器内核绝不自己写」，因此行号、语法高亮、撤销栈、
 * 选区绘制与快捷键全部交给 CodeMirror；本文件只做三件事：
 * 1. 受控桥接：value 进、onChange 出，不让编辑器内部状态与 React 状态分叉；
 * 2. 令牌化主题：颜色一律取 tokens.css 的语义变量，随深浅色档一起切换；
 * 3. 快捷键直通：domEventHandlers 把键盘事件交给宿主，保存语义留在宿主一侧。
 */
import { useEffect, useRef } from 'react';
import type { Extension } from '@codemirror/state';
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as placeholderExtension,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { tags } from '@lezer/highlight';
import { css as cssLanguage } from '@codemirror/lang-css';
import { html as htmlLanguage } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json as jsonLanguage } from '@codemirror/lang-json';
import { markdown as markdownLanguage } from '@codemirror/lang-markdown';
import { python as pythonLanguage } from '@codemirror/lang-python';

/** 按文件后缀选语言解析器；新建文件（无路径）走纯文本，仍有行号与编辑能力。 */
function languageFor(fileName: string | null): Extension {
  const ext = fileName && fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase() : '';
  switch (ext) {
    case 'ts':
    case 'mts':
    case 'cts':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'jsx':
      return javascript({ jsx: true });
    case 'js':
    case 'mjs':
    case 'cjs':
      return javascript();
    case 'json':
      return jsonLanguage();
    case 'css':
      return cssLanguage();
    case 'html':
    case 'htm':
      return htmlLanguage();
    case 'md':
    case 'markdown':
      return markdownLanguage();
    case 'py':
      return pythonLanguage();
    default:
      return [];
  }
}

/** 只读与禁用：截断文件禁止改写，但仍可滚动查看原样内容。 */
function readonlyExtensions(disabled: boolean): Extension {
  return disabled ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [];
}

/** 主题只引用语义令牌，不写死颜色，浅色档自动跟随。 */
const editorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--surface-code)',
    color: 'var(--text-body)',
    fontFamily: 'var(--mono)',
    fontSize: '12px',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.6' },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--text)' },
  '.cm-gutters': {
    backgroundColor: 'var(--surface-code)',
    color: 'var(--faint)',
    border: 'none',
    borderRight: '1px solid var(--border)',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 12px' },
  '.cm-activeLine': { backgroundColor: 'var(--surface-hover)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--surface-hover)', color: 'var(--text-body)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--surface-active)' },
  '.cm-cursor': { borderLeftColor: 'var(--text)' },
  '.cm-placeholder': { color: 'var(--muted)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--accent-soft)' },
});

/** 语法高亮：只复用既有三种语义色（accent / ok / 灰阶），不新增调色板。 */
const editorHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--accent)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--muted)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--ok)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--faint)', fontStyle: 'italic' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--muted)' },
  { tag: [tags.typeName, tags.className, tags.propertyName, tags.attributeName], color: 'var(--text)' },
  { tag: [tags.variableName, tags.definition(tags.variableName)], color: 'var(--text-body)' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: 'var(--text)' },
  { tag: [tags.tagName, tags.angleBracket], color: 'var(--accent)' },
  { tag: [tags.heading, tags.strong], color: 'var(--text)', fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: tags.invalid, color: 'var(--danger)' },
]);

export default function CodeMirrorEditor(props: {
  id: string;
  value: string;
  fileName: string | null;
  disabled: boolean;
  placeholder: string;
  /** 缩进宽度（状态条 show 的就是这个值）：2 / 4 由宿主决定，这里只如实应用。 */
  tabSize?: number;
  onChange: (next: string) => void;
  /** 光标真实位（1 基行列）上报：只移动光标也算，状态条 pos 分区读它。 */
  onCursorChange?: (pos: { line: number; col: number }) => void;
  /** 宿主快捷键：返回 true 表示已消费，内核不再继续派发。 */
  onKeyDown?: (event: KeyboardEvent) => boolean;
}) {
  const { id, value, fileName, disabled, tabSize = 2 } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readonlyCompartment = useRef(new Compartment());
  const tabCompartment = useRef(new Compartment());
  const languageCompartment = useRef(new Compartment());
  // 编辑器实例只创建一次：回调与初值都放 ref，避免重渲染重建实例丢光标与撤销栈。
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          // 缩进宽度由宿主给：状态条分区显示的就是这个值，改它编辑器就真的变，不是装饰文字。
          tabCompartment.current.of(EditorState.tabSize.of(tabSize)),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          EditorView.domEventHandlers({
            keydown(event) {
              return latest.current.onKeyDown?.(event) ?? false;
            },
          }),
          placeholderExtension(latest.current.placeholder),
          editorTheme,
          syntaxHighlighting(editorHighlight),
          languageCompartment.current.of(languageFor(latest.current.fileName)),
          readonlyCompartment.current.of(readonlyExtensions(latest.current.disabled)),
          EditorView.updateListener.of((update) => {
            // 光标位与文档变化分开上报：只移动光标也要刷新状态条，不等下一次输入。
            if (update.selectionSet || update.docChanged) {
              const head = update.state.selection.main.head;
              const line = update.state.doc.lineAt(head);
              latest.current.onCursorChange?.({ line: line.number, col: head - line.from + 1 });
            }
            if (!update.docChanged) return;
            latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
      parent: host,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // 外部内容替换（载入 / 保存 / 清空）才回灌，用户输入不回灌，避免光标跳动。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: languageCompartment.current.reconfigure(languageFor(fileName)) });
  }, [fileName]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: readonlyCompartment.current.reconfigure(readonlyExtensions(disabled)) });
  }, [disabled]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: tabCompartment.current.reconfigure(EditorState.tabSize.of(tabSize)) });
  }, [tabSize]);

  return <div id={id} ref={hostRef} className="ed-cm" />;
}
