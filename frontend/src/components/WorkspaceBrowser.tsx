import type { ListFilesResponse, WorkspaceEntry } from '../api/client';
import type { WorkspacePreview } from '../hooks/useWorkspace';

interface Props {
  loaded: Record<string, ListFilesResponse>;
  /** 当前会话工作区 root：'.' 或相对工作区根的子目录。 */
  root: string;
  expanded: Record<string, boolean>;
  current: string | null;
  preview: WorkspacePreview;
  status: string;
  bad: boolean;
  onReset: () => void;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
}

/** 一层目录：只读缓存；已展开的子目录递归渲染，未展开的只画一行。 */
function Level({
  listed,
  depth,
  expanded,
  loaded,
  current,
  onToggleDir,
  onOpenFile,
}: {
  listed: ListFilesResponse | undefined;
  depth: number;
  expanded: Record<string, boolean>;
  loaded: Record<string, ListFilesResponse>;
  current: string | null;
  onToggleDir: (path: string) => void;
  onOpenFile: (path: string) => void;
}) {
  if (!listed || listed.entries.length === 0) {
    return (
      <div className="tree-empty" style={{ paddingLeft: `${6 + depth * 14 + 20}px` }}>
        （空目录）
      </div>
    );
  }
  return (
    <>
      {listed.entries.map((entry: WorkspaceEntry) => {
        const isDir = entry.type === 'dir';
        const isOpen = expanded[entry.path] === true;
        const active = current === entry.path;
        return (
          <div key={entry.path}>
            <div
              className={`tree-item${active ? ' active' : ''}`}
              role="treeitem"
              aria-expanded={isDir ? isOpen : undefined}
              tabIndex={0}
              style={{ paddingLeft: `${6 + depth * 14}px` }}
              onClick={() => (isDir ? onToggleDir(entry.path) : onOpenFile(entry.path))}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                if (isDir) onToggleDir(entry.path);
                else onOpenFile(entry.path);
              }}
            >
              <span className={`caret${!isDir ? ' leaf' : isOpen ? ' open' : ''}`} />
              <span className="name">{entry.name}</span>
              {entry.type === 'file' && entry.size !== undefined ? (
                <span className="sz">{entry.size} B</span>
              ) : null}
            </div>
            {isDir && isOpen ? (
              <Level
                listed={loaded[entry.path]}
                depth={depth + 1}
                expanded={expanded}
                loaded={loaded}
                current={current}
                onToggleDir={onToggleDir}
                onOpenFile={onOpenFile}
              />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

/** 工作区：左侧目录树、右侧带行号原文，只用细边框分区。 */
export default function WorkspaceBrowser(props: Props) {
  // root 行：root='.' 时后端直接返回根目录；子目录 root 时由 useWorkspace 合成「root 目录」单行节点。
  const row = props.loaded['.'];
  const label = row ? (row.path === '.' ? (props.root === '.' ? '/' : props.root + '/') : `${row.path}/`) : '未加载';
  return (
    <section id="section-workspace">
      <h2>工作区</h2>
      <div className="section-bar">
        <label>
          浏览工作区目录，点文件在右侧查看带行号原文（只读，写文件仍由 Agent 的 write / edit 完成）
        </label>
        <div className="row">
          <span className="ws-root">root {props.root}</span>
          <button type="button" onClick={props.onReset}>
            回到根目录
          </button>
          <span className={props.bad ? 'err' : 'muted'}>{props.status}</span>
        </div>
      </div>
      <div className="ws">
        <div className="ws-tree">
          <div className="ws-tree-head">
            <span className="ws-meta">
              {label}
              {row ? `  ·  ${row.dirs} 个目录 / ${row.files} 个文件` : ''}
            </span>
          </div>
          <div className="tree">
            <Level
              listed={row}
              depth={0}
              expanded={props.expanded}
              loaded={props.loaded}
              current={props.current}
              onToggleDir={props.onToggleDir}
              onOpenFile={props.onOpenFile}
            />
          </div>
        </div>
        <div className="ws-view">
          <div className="ws-meta">{props.preview.visible || props.preview.path ? props.preview.path : '未选择文件'}</div>
          <div className={props.preview.noteKind === 'err' ? 'ws-note err' : 'ws-note'}>{props.preview.note}</div>
          {props.preview.visible ? <pre className="ws-code">{props.preview.numbered}</pre> : null}
        </div>
      </div>
    </section>
  );
}
