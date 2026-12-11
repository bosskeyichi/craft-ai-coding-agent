import { useCallback, useEffect, useRef, useState } from 'react';
import type { ListFilesResponse, ReadFileResponse } from '../api/client';
import { listFiles, readFile } from '../api/client';
import { messageOf } from '../lib/error';

export interface WorkspacePreview {
  path: string;
  numbered: string;
  note: string;
  noteKind: 'muted' | 'err';
  visible: boolean;
}

const EMPTY_PREVIEW: WorkspacePreview = { path: '', numbered: '', note: '', noteKind: 'muted', visible: false };

/**
 * 工作区文件树：目录按需逐层展开，展开状态与已加载目录分开保存。
 * 渲染阶段只读缓存，避免展开过程中重复请求导致节点顺序错乱。
 */
export function useWorkspace(onFileLoaded: (file: ReadFileResponse) => void, root = '.') {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loaded, setLoaded] = useState<Record<string, ListFilesResponse>>({});
  const [current, setCurrent] = useState<string | null>(null);
  const [preview, setPreview] = useState<WorkspacePreview>(EMPTY_PREVIEW);
  const [status, setStatus] = useState('未加载');
  const [bad, setBad] = useState(false);

  const loadedRef = useRef<Record<string, ListFilesResponse>>({});
  const expandedRef = useRef<Record<string, boolean>>({});
  const onLoaded = useRef(onFileLoaded);
  onLoaded.current = onFileLoaded;

  // 多工作区：当前会话 root（'.' = 工作区根，或子目录）。root 变化时由 App 重建缓存，
  // 这里只同步映射基准：首个 '.' 请求按 root 重映射，树内路径保持后端原样（相对工作区根）。
  const rootRef = useRef<string | null>(root === '.' ? null : root);
  useEffect(() => {
    rootRef.current = root === '.' ? null : root;
  }, [root]);
  /** 首个 '.' 请求按会话 root 重映射。 */
  const mapSub = useCallback(
    (path: string) => (rootRef.current !== null && path === '.' ? rootRef.current : path),
    [],
  );
  /** 后端根行改写成树节点行：根行显示 root 目录名，子目录展开时按去掉 root 前缀的路径挂载。 */
  const prefixRow = useCallback((row: ListFilesResponse) => {
    const currentRoot = rootRef.current;
    if (!currentRoot || row.path !== '.') return row;
    const base = currentRoot.split('/').pop() ?? currentRoot;
    return { ...row, path: '.', entries: [{ path: currentRoot, name: base, type: 'dir' as const }] };
  }, []);

  const setStatusText = useCallback((message: string, isBad = false) => {
    setStatus(message);
    setBad(isBad);
  }, []);

  /** 加载一层目录；force=false 时复用缓存。 */
  const loadDir = useCallback(async (path: string, force = false): Promise<ListFilesResponse> => {
    const cached = loadedRef.current[path];
    // force 时必须绕过缓存：否则 paint() 拿到旧快照，界面上永远看不到新文件。
    if (cached && !force) return cached;
    const data = prefixRow(await listFiles(mapSub(path)));
    loadedRef.current = { ...loadedRef.current, [path]: data };
    setLoaded(loadedRef.current);
    return data;
  }, [mapSub, prefixRow]);

  /**
   * 重绘：强制重新拉取根目录与所有已展开目录，再一次性提交渲染。
   *
   * 真实缺陷（浏览器实测）：这里原先调 loadDir('.') 走缓存分支，
   * 根目录一旦加载过就直接返回旧数据、根本不发请求 —— 于是 Agent 新建文件后
   * 即便调了 paint()，文件树仍显示「还没有文件」。
   * 用户点「刷新」或切回视图都无效，因为走的都是这条缓存路径。
   */
  const paint = useCallback(async () => {
    await loadDir('.', true);
    const pending = Object.keys(expandedRef.current).filter(
      (path) => expandedRef.current[path] && !loadedRef.current[path],
    );
    for (const path of pending) {
      try {
        await loadDir(path, true);
      } catch (error) {
        // 展开失败就把该目录收回，避免树停在半展开状态。
        expandedRef.current = { ...expandedRef.current, [path]: false };
        setExpanded(expandedRef.current);
        setStatusText(`读取 ${path} 失败：${messageOf(error)}`, true);
      }
    }
    setLoaded({ ...loadedRef.current });
    setExpanded({ ...expandedRef.current });
  }, [loadDir, setStatusText]);

  const toggleDir = useCallback(
    async (path: string) => {
      const next = !expandedRef.current[path];
      expandedRef.current = { ...expandedRef.current, [path]: next };
      setExpanded(expandedRef.current);
      try {
        await paint();
        setStatusText(next ? `已展开 ${path}` : `已折叠 ${path}`);
      } catch (error) {
        expandedRef.current = { ...expandedRef.current, [path]: false };
        setExpanded(expandedRef.current);
        setStatusText(`展开失败：${messageOf(error)}`, true);
      }
    },
    [paint, setStatusText],
  );

  const openFile = useCallback(
    async (path: string, silent = false) => {
      setCurrent(path);
      setPreview({ path: `读取中：${path}`, numbered: '', note: '', noteKind: 'muted', visible: false });
      try {
        const data = await readFile(path);
        setPreview({
          path: `${data.path}  ·  行 ${data.start_line}–${data.end_line} / 共 ${data.total_lines} 行`,
          numbered: data.numbered,
          note: data.truncated ? '文件超过 2000 行，只显示前 2000 行；完整内容请分段读取。' : '',
          noteKind: 'muted',
          visible: true,
        });
        // 同一份 read 结果顺带把原文交给编辑器：基线原文与预览不会出现两套来源。
        onLoaded.current(data);
        // silent=true 用于保存后的刷新：保留操作结果提示，不覆盖成「已打开」。
        if (!silent) setStatusText(`已打开 ${data.path}`);
        await paint();
      } catch (error) {
        setPreview({
          path: `打开失败：${path}`,
          numbered: '',
          note: messageOf(error),
          noteKind: 'err',
          visible: false,
        });
        setStatusText(`打开失败：${messageOf(error)}`, true);
      }
    },
    [paint, setStatusText],
  );

  /** 回到根目录：清空展开与缓存，同时清空预览。 */
  const reset = useCallback(async () => {
    expandedRef.current = {};
    loadedRef.current = {};
    setExpanded({});
    setLoaded({});
    setCurrent(null);
    setPreview(EMPTY_PREVIEW);
    try {
      await paint();
      setStatusText('已回到根目录');
    } catch (error) {
      setStatusText(`加载失败：${messageOf(error)}`, true);
    }
  }, [paint, setStatusText]);

  /** 首屏加载根目录：失败只在文件树区报错，不影响其它分区。 */
  const initial = useRef(false);
  useEffect(() => {
    if (initial.current) return;
    initial.current = true;
    paint()
      .then(() => {
        const rootData = loadedRef.current['.'];
        if (rootData) setStatusText(`根目录 ${rootData.entries.length} 项`);
      })
      .catch((error) => setStatusText(`加载失败：${messageOf(error)}`, true));
  }, [paint, setStatusText]);

  return { expanded, loaded, current, preview, status, bad, reset, toggleDir, openFile, paint };
}
