import { useCallback, useState } from 'react';
import type { ReadFileResponse } from '../api/client';
import { ApiError, editFile, writeFile } from '../api/client';
import { lineCountLabel } from '../lib/format';
import { messageOf } from '../lib/error';

export type EditorStatusKind = 'idle' | 'bad' | 'good';

export interface EditorState {
  path: string | null;
  baseline: string;
  truncated: boolean;
}

/**
 * 编辑器：已有文件整篇保存走 edit（old_content = 打开时读到的基线原文），
 * 新路径走 write（只新建），两种情况都把内核错误码原样显示。
 */
export function useEditor(onSaved: (path: string) => void) {
  const [state, setState] = useState<EditorState>({ path: null, baseline: '', truncated: false });
  const [text, setText] = useState('');
  const [status, setStatus] = useState('未打开文件');
  const [statusKind, setStatusKind] = useState<EditorStatusKind>('idle');
  const [meta, setMeta] = useState('—');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  // 光标真实位（1 基行列）：编辑器内核上报，状态条 pos 分区读这里，不再写死 Ln 1, Col 1。
  const [cursor, setCursor] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  // 缩进宽度与换行符：真实作用到编辑器内核（tabSize 走 compartment），不是状态条上的装饰文字。
  const [tabSize, setTabSize] = useState(2);
  const [eol, setEol] = useState<'LF' | 'CRLF'>('LF');

  const setStatusText = useCallback((message: string, kind: EditorStatusKind = 'idle') => {
    setStatus(message);
    setStatusKind(kind);
  }, []);

  /** 打开文件后把原文载入编辑器：保存的基线原文就是后续 edit 的 old_content。 */
  const load = useCallback(
    (file: ReadFileResponse, silent = false) => {
      setState({ path: file.path, baseline: file.content, truncated: file.truncated });
      setText(file.content);
      setCode('');
      setCursor({ line: 1, col: 1 });
      if (file.truncated) {
        setStatusText('文件超过 2000 行，已截断，不提供整篇保存', 'bad');
        setMeta('截断文件只读');
        return;
      }
      setMeta(lineCountLabel(file.content));
      // 保存后的刷新只更新内容与行数，保留「已保存」这类操作结果提示。
      if (!silent) setStatusText(`已载入 ${file.path}`, 'good');
    },
    [setStatusText],
  );

  const reset = useCallback(() => {
    setState({ path: null, baseline: '', truncated: false });
    setText('');
    setStatusText('未打开文件');
    setMeta('—');
    setCode('');
    setCursor({ line: 1, col: 1 });
  }, [setStatusText]);

  const startNew = useCallback(() => {
    setState({ path: null, baseline: '', truncated: false });
    setText('');
    setStatusText('输入内容后点「另存为新文件」');
    setMeta('—');
    setCode('');
    setCursor({ line: 1, col: 1 });
  }, [setStatusText]);

  const save = useCallback(async () => {
    const { path, baseline, truncated } = state;
    if (!path || truncated) return;
    if (text === baseline) {
      setStatusText('内容没有变化，未提交', 'bad');
      setCode('');
      return;
    }
    setBusy(true);
    setStatusText('保存中…');
    try {
      const data = await editFile(path, baseline, text);
      setState({ path: data.path, baseline: text, truncated: false });
      // 后端回填真实换行符：状态条 eol 分区显示的就是文件里真实的那一个。
      setEol(data.eol === 'crlf' ? 'CRLF' : 'LF');
      setStatusText(`已保存 ${data.path}（替换 ${data.replacements} 处，${data.lines_after} 行）`, 'good');
      setMeta(`${data.lines_after} 行`);
      setCode('');
      onSaved(data.path);
    } catch (error) {
      setStatusText(`保存失败：${messageOf(error)}`, 'bad');
      setCode(`错误码：${error instanceof ApiError ? error.code : 'UNKNOWN'}`);
    } finally {
      setBusy(false);
    }
  }, [onSaved, setStatusText, state, text]);

  const saveAs = useCallback(
    async (target: string) => {
      const path = target.trim();
      if (!path) return;
      setBusy(true);
      setStatusText('新建中…');
      try {
        const data = await writeFile(path, text);
        setState({ path: data.path, baseline: text, truncated: false });
        setStatusText(`已创建 ${data.path}（${data.lines} 行，${data.bytes} 字节）`, 'good');
        setMeta(`${data.lines} 行`);
        setCode('');
        onSaved(data.path);
      } catch (error) {
        setStatusText(`新建失败：${messageOf(error)}`, 'bad');
        setCode(`错误码：${error instanceof ApiError ? error.code : 'UNKNOWN'}`);
      } finally {
        setBusy(false);
      }
    },
    [onSaved, setStatusText, text],
  );

  return {
    path: state.path,
    text,
    setText,
    truncated: state.truncated,
    status,
    statusKind,
    meta,
    code,
    busy,
    /** 当前光标位（1 基）。编辑器未上报前是 1,1；空编辑器也至少是 1,1。 */
    cursor,
    setCursor,
    /** 缩进宽度：状态条切 2 / 4 时同步进编辑器内核。 */
    tabSize,
    setTabSize,
    /** 换行符：保存后由后端回填真实值（edit 响应带 eol），状态条读同一个值。 */
    eol,
    setEol,
    load,
    reset,
    startNew,
    save,
    saveAs,
  };
}
