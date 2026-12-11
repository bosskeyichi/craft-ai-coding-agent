import { useMemo, useState } from 'react';
import EmptyState from './EmptyState';

interface ErrorDoc {
  code: string;
  meaning: string;
  next: string;
}

/** 与后端 src/tools、src/web 的错误码一一对应：含义与下一步建议，前端不造新码。 */
const ERROR_CODES: ErrorDoc[] = [
  { code: 'PATH_OUTSIDE_WORKSPACE', meaning: '路径越界：目标不在工作区内', next: '改用工作区内相对路径，不要以 / 或 .. 开头' },
  { code: 'INVALID_ARGS', meaning: '工具参数不合法', next: '按提示补齐必填字段（如 path / command / pattern）' },
  { code: 'NOT_FOUND', meaning: '文件或目录不存在', next: '用工作区文件树确认路径拼写' },
  { code: 'IS_DIRECTORY', meaning: '目标是目录，不能按文件读写', next: '在文件树里展开目录，或换成具体文件' },
  { code: 'NOT_A_DIRECTORY', meaning: '目标不是目录', next: '把 cwd 换成目录路径' },
  { code: 'WRITE_EXISTS', meaning: 'write 只新建，文件已存在', next: '改用编辑器保存（edit），或换新路径' },
  { code: 'EDIT_NO_MATCH', meaning: 'old_content 与文件当前内容不匹配', next: '重新打开文件取最新原文再编辑' },
  { code: 'EDIT_AMBIGUOUS', meaning: 'old_content 在文件中出现多次', next: '扩大替换范围到唯一片段' },
  { code: 'RANGE_OUT_OF_BOUNDS', meaning: 'read 的行号范围超出文件长度', next: '把 offset/limit 缩到 1–2000 行内' },
  { code: 'UNKNOWN_TOOL', meaning: '未注册的工具名', next: '只用七个注册工具：list_dir / glob / grep / read / write / edit / bash' },
  { code: 'TOOL_CRASH', meaning: '工具执行抛出异常', next: '查看该步骤 stderr；必要时缩小输入重试' },
  { code: 'BASH_SPAWN_FAILED', meaning: 'bash 进程启动失败', next: '确认本机 bash 可用后重试' },
  { code: 'INVALID_SESSION_NAME', meaning: '会话名不是合法的 URL 编码', next: '使用列表返回的原始会话名' },
  { code: 'INVALID_SESSION_ID', meaning: '会话 ID 不是合法的 URL 编码', next: '从会话列表选择，不要手工拼 ID' },
  { code: 'SESSION_NOT_FOUND', meaning: '会话不存在或已删除', next: '刷新会话列表' },
  { code: 'SESSIONS_DIR_OUTSIDE_WORKSPACE', meaning: '会话目录配置越界', next: '检查后端 .sessions 目录配置' },
  { code: 'BODY_TOO_LARGE', meaning: '请求体超过大小上限', next: '拆小任务或减少一次性内容' },
  { code: 'METHOD_NOT_ALLOWED', meaning: 'HTTP 方法与该端点不符', next: '按接口文档使用 GET / POST / DELETE' },
  { code: 'RUN_FAILED', meaning: '任务运行失败', next: '查看 SSE error 帧与该轮 trace 的失败步' },
  { code: 'NETWORK_ERROR', meaning: '请求发不出去（后端未连接）', next: '确认后端进程仍在运行；断网期间可查看本地缓存的历史结果' },
  { code: 'STREAM_INTERRUPTED', meaning: 'SSE 在 done 帧之前断开', next: '检查服务端是否退出，再重新运行' },
  { code: 'STREAM_UNSUPPORTED', meaning: '浏览器不支持流式读取', next: '取消勾选「实时流式（SSE）」后重试' },
  { code: 'FRONTEND_NOT_BUILT', meaning: '前端产物未构建', next: '在 frontend/ 执行 npm run build 后重启服务' },
];

const TOOL_CODES = new Set(['PATH_OUTSIDE_WORKSPACE', 'INVALID_ARGS', 'NOT_FOUND', 'IS_DIRECTORY', 'NOT_A_DIRECTORY', 'WRITE_EXISTS', 'EDIT_NO_MATCH', 'EDIT_AMBIGUOUS', 'RANGE_OUT_OF_BOUNDS', 'UNKNOWN_TOOL', 'TOOL_CRASH', 'BASH_SPAWN_FAILED']);
const SESSION_CODES = new Set(['INVALID_SESSION_NAME', 'INVALID_SESSION_ID', 'SESSION_NOT_FOUND', 'SESSIONS_DIR_OUTSIDE_WORKSPACE']);
const STREAM_CODES = new Set(['BODY_TOO_LARGE', 'METHOD_NOT_ALLOWED', 'RUN_FAILED', 'NETWORK_ERROR', 'STREAM_INTERRUPTED', 'STREAM_UNSUPPORTED', 'FRONTEND_NOT_BUILT']);

const FILTERS = ['全部', '工具', '会话', '传输'] as const;

/** 错误码速查：内置本地速查表，按分组过滤，不发请求。 */
export default function ErrorCodes() {
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('全部');
  const rows = useMemo(() => {
    if (filter === '全部') return ERROR_CODES;
    if (filter === '工具') return ERROR_CODES.filter((row) => TOOL_CODES.has(row.code));
    if (filter === '会话') return ERROR_CODES.filter((row) => SESSION_CODES.has(row.code));
    return ERROR_CODES.filter((row) => STREAM_CODES.has(row.code));
  }, [filter]);

  return (
    <section id="section-error-codes" className="error-codes">
      <h2>错误码速查</h2>
      <div className="section-bar">
        <div className="row" role="group" aria-label="错误码分组">
          {FILTERS.map((item) => (
            <button
              key={item}
              type="button"
              className={'chip' + (filter === item ? ' on' : '')}
              aria-pressed={filter === item}
              onClick={() => setFilter(item)}
            >
              {item}
            </button>
          ))}
        </div>
        <span className="muted">共 {rows.length} 条 · 与后端 src/tools、src/web 的错误码同源</span>
      </div>
      {rows.length === 0 ? (
        <EmptyState title="该分组没有错误码" hint="切换到「全部」查看完整清单。" />
      ) : (
        <table className="evt-table err-table">
          <thead>
            <tr>
              <th>错误码</th>
              <th>含义</th>
              <th>下一步</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.code}>
                <td className="mono idx">{row.code}</td>
                <td>{row.meaning}</td>
                <td className="muted">{row.next}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
