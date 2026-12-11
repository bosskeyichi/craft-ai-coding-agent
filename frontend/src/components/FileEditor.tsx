import { useState } from 'react';
import type { useEditor } from '../hooks/useEditor';
import CodeMirrorEditor from './editor/CodeMirrorEditor';

type Editor = ReturnType<typeof useEditor>;

/** 新建文件的路径输入：不使用 window.prompt，避免原生弹窗打断工具式交互。 */
function SaveAsField({ onSaveAs, disabled }: { onSaveAs: (path: string) => void; disabled: boolean }) {
  const [target, setTarget] = useState('');
  return (
    <div className="ed-bar">
      <input
        type="text"
        className="ed-target"
        value={target}
        placeholder="新文件路径，例如 src/new-file.ts"
        aria-label="新文件路径"
        onChange={(event) => setTarget(event.target.value)}
        disabled={disabled}
      />
      <button
        type="button"
        onClick={() => {
          onSaveAs(target);
          setTarget('');
        }}
        disabled={disabled || !target.trim()}
      >
        另存为新文件
      </button>
    </div>
  );
}

/** 编辑器：基线原文保存走 edit，新路径走 write，截断文件禁存；内核是 CodeMirror 6。 */
export default function FileEditor({ editor, onReload }: { editor: Editor; onReload: () => void }) {
  const disabled = editor.truncated || editor.busy;
  /** Ctrl/Cmd+S 保存：拦住浏览器默认行为后仍按内核契约提交，截断文件不提交。 */
  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if ((event.ctrlKey || event.metaKey) && event.key === 's') {
      event.preventDefault();
      if (!editor.truncated && editor.path) void editor.save();
      return true;
    }
    return false;
  };
  return (
    <section id="section-editor">
      <h2>编辑器</h2>
      <div className="section-bar">
        <label>
          打开工作区里的文件后在下方编辑，保存按内核契约提交：已有文件走 edit（整篇原文替换），新路径走 write（只新建）
        </label>
        <div className="row">
          <span className="ed-path">{editor.path ?? '未打开文件'}</span>
          <button type="button" onClick={editor.startNew}>
            新建文件
          </button>
          <button type="button" onClick={onReload} disabled={!editor.path || editor.busy}>
            重新载入
          </button>
          <span className={`ed-status ${editor.statusKind === 'idle' ? '' : editor.statusKind}`}>{editor.status}</span>
        </div>
      </div>
      <div className="ed">
        <div className="ed-body">
          <CodeMirrorEditor
            id="ed-text"
            value={editor.text}
            fileName={editor.path}
            disabled={editor.truncated}
            placeholder="在上方「工作区」点一个文件，这里显示它的原文；也可以直接输入新内容再点「另存为新文件」。"
            tabSize={editor.tabSize}
            onCursorChange={editor.setCursor}
            onChange={(next) => editor.setText(next)}
            onKeyDown={handleKeyDown}
          />
        </div>
        <div className="ed-bar">
          <button
            id="ed-save"
            type="button"
            className="primary"
            onClick={() => void editor.save()}
            disabled={disabled || !editor.path}
          >
            保存
          </button>
          <span className="spacer" />
          <span className="ed-status">{editor.meta}</span>
        </div>
        <SaveAsField onSaveAs={(path) => void editor.saveAs(path)} disabled={disabled} />
        <div className="ed-code">{editor.code}</div>
      </div>
    </section>
  );
}
