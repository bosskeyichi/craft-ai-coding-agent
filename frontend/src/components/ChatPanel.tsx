import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { chatLiveLine } from '../lib/liveStatus';
import { useLiveAnnouncement } from '../hooks/useLiveAnnouncement';
import type { KeyboardEvent, UIEvent } from 'react';
import EmptyState from './common/EmptyState';
import Skeleton from './common/Skeleton';
import type { ChatAssistantMessage, ChatMessage, ChatToolMessage } from '../lib/chat';
import { statusBadClass, toolStatusKind, toolStatusLabel } from '../lib/statusKind';
import { bashCommandLabel, bashExitBadge, bashExitIsBad } from '../lib/toolBadge';
// 气泡 meta 行与渲染序号：轮次/时间弱信息与稳定 key 的同一来源（Q4/Q7）。
import { messageMeta, sequenceChatMessages, toolCompletedAtLabel } from '../lib/chat';

/** 复制反馈持续时间：与 VS Code 的 CopyFeedback 一致（1200ms 后自动复位）。 */
const COPY_FEEDBACK_MS = 1200;
// 工具卡改动可见性：折叠态摘要行与本轮汇总都只读后端已回的 result.data，不重算差异。
import { changeSummaryLabel, collectRunDiff, fileChangeOf, runDiffLabel, runDiffTotals } from '../lib/diffSummary';
import { parsePatchRows } from './ide/diffRows';
// 处理中锁定输入（aider-webui / Cline 语义）：生成中锁住输入区，只留「停止」。
import { LockedComposer } from './ide/StepApproval';
import { ModeBar, PlanConfirm } from './mode';
// 对话区常驻模型切换（Trae / CodeBuddy 位置）：当前模型名与下拉都在输入框旁，不用钻命令面板。
import { ModelSwitcher } from './settings/ModelSwitcher';
import type { ModelChoice } from './settings/ModelSwitcher';
import type { ProviderState } from '../api/client';
import type { ChatMode, PlanDraft, PlanPhase } from './mode';

/** 展开后最多渲染多少行补丁：与后端返回给模型的 40 行摘录同一量级，避免长补丁撑爆卡片。 */
const CHAT_PATCH_ROWS = 40;

/**
 * 工具卡 / 汇总区共用的补丁行渲染：只画后端已给的 unified diff 原文，
 * 前端不做行级重算；行分类复用 ide/diffRows 的 parsePatchRows，与落盘预览同一套判定。
 */
function ChatPatchRows({ patch, maxRows }: { patch: string; maxRows: number }) {
  const rows = parsePatchRows(patch);
  if (rows.length === 0) return null;
  const shown = rows.slice(0, maxRows);
  return (
    <ol className="chat-tool-diff">
      {shown.map((row, index) => (
        <li key={index} className={'chat-tool-diff-row ' + row.kind}>
          <code className="chat-tool-diff-text">{row.text}</code>
        </li>
      ))}
      {rows.length > shown.length ? (
        <li className="chat-tool-diff-more">还有 {rows.length - shown.length} 行未展开</li>
      ) : null}
    </ol>
  );
}

/**
 * bash 步的退出码徽标：折叠态就能看到这次命令真实的结果。
 *
 * 修过的真实缺陷（实测「为何不执行」）：契约里 bash 的 ok=true 只表示
 * 「命令跑完了」，真实成败由 data.exit_code 表达，循环正是靠它决定要不要回改。
 * 但对话卡片原先只显示「完成」——用户看到「完成」以为删成功了，
 * 去检查发现文件还在，于是问「为何不执行」。
 * 徽标口径与 StepCard 的 stepDurationHint 保持一致，不另造一套判断。
 * 只有真拿到数字才显示；拿不到就不占位（不伪造）。
 */
/* 取数逻辑抽在 lib/toolBadge.ts（纯函数，可单测，不依赖 React）。 */

/** 工具调用卡片：折叠时一行工具名、状态与改动摘要，展开后显示补丁、参数与步骤结果。 */
function ChatToolCard({ message }: { message: ChatToolMessage }) {
  // S13：状态词与配色都按 statusKind 枚举取，不在组件里另立一套字符串判定。
  const kind = toolStatusKind(message.status);
  const label = toolStatusLabel(message.status);
  const stateClass = kind === 'ok' ? ' ok' : kind === 'bad' ? ' bad' : '';
  // 只有 edit / write 的成功步骤才有改动摘要；其它工具与失败步骤返回 null，卡片保持原样。
  const change = fileChangeOf(message.name, message.step?.result);
  const exitBadge = bashExitBadge(message);
  const exitBad = bashExitIsBad(message);
  const commandLabel = bashCommandLabel(message);
  return (
    <details className={'chat-tool' + (message.status === 'failed' ? ' failed' : '')}>
      <summary>
        <span className="chat-tool-name">{message.name}</span>
        <span className={'chat-tool-state' + stateClass}>{label}</span>
        {/* 命令是 bash 步骤最核心的事实：折叠态就要能看见执行了什么。 */}
        {commandLabel ? (
          <span className="chat-tool-command" title={String((message.args as { command?: unknown } | undefined)?.command ?? '')}>
            {commandLabel}
          </span>
        ) : null}
        {/* 非 0 退出码用警示色：这是「命令跑完了但没成功」的唯一可见信号。 */}
        {exitBadge ? (
          <span
            className={'chat-tool-change' + (exitBad ? ' bad' : '')}
            title={'真实退出码（0 表示成功，非 0 表示这次执行没有成功）'}
          >
            {exitBadge}
          </span>
        ) : null}
        {/* 工具卡完成时刻：只在有真实完成时间戳时显示，pending 卡不占位（Q6；时长字段后端未提供，不伪造）。 */}
        {/* 折叠态就能看到「改了哪个文件、加了几行、删了几行」：这是实测卡住的地方。 */}
        {change ? (
          <span className="chat-tool-change" title={change.path + '  +' + change.additions + ' -' + change.deletions}>
            {changeSummaryLabel(change)}
          </span>
        ) : null}
        {toolCompletedAtLabel(message) ? <span className="chat-tool-at" title={'完成时刻 ' + message.step?.at}>{toolCompletedAtLabel(message)}</span> : null}
      </summary>
      {/* 展开后先看补丁，再看原始参数与文本：补丁是「改了什么」的直接证据。 */}
      {change && change.patch ? <ChatPatchRows patch={change.patch} maxRows={CHAT_PATCH_ROWS} /> : null}
      <pre className="chat-tool-block">args: {JSON.stringify(message.args, null, 2)}</pre>
      {message.step ? (
        message.step.result.ok ? (
          <pre className="chat-tool-block">{message.step.result.text}</pre>
        ) : (
          <pre className="chat-tool-block bad">
            {message.step.result.error?.code}: {message.step.result.error?.message}
          </pre>
        )
      ) : null}
    </details>
  );
}

/**
 * 复制反馈：复制成功后按钮短暂变成「已复制」，1.2 秒后自动复位。
 *
 * 时长与做法对齐 VS Code 的 CopyFeedback（基类里用 RunOnceScheduler 排 1200ms 的 clear），
 * 目的相同：给一个确定的成功信号，但不留常驻状态污染界面。
 * 组件卸载时清掉定时器，避免对已卸载组件 setState。
 */
function useCopyFeedback(): { copied: boolean; run: (text: string) => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const run = useCallback((text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    });
  }, []);
  return { copied, run };
}

/**
 * user / assistant 气泡：紧凑内边距，文本保留换行；生成中与停止都有一行状态说明。
 *
 * 每条气泡都带「复制」与「删除」：
 * - 复制：用户经常要拿走结论去贴到别处；VS Code 的对话项同样提供复制动作。
 * - 删除：删掉这一条消息（连同它在磁盘会话文件里的记录），用于清理误答或敏感内容。
 * 按钮平时不显示，悬停或键盘聚焦时才出现——常驻会盖住正文、也显得吵。
 */
function ChatMessageRow({
  message,
  index,
  onCopy,
  onDelete,
  onEdit,
  canOperate,
}: {
  message: ChatMessage;
  index: number;
  onCopy?: (text: string) => void;
  onDelete?: (index: number) => void;
  onEdit?: (index: number, nextText: string) => void;
  /** 生成中不允许删除/复制单条：此时气泡还在被追加，操作会切到半截内容。 */
  canOperate: boolean;
}) {
  const { copied, run } = useCopyFeedback();
  /**
   * 就地编辑用户提问（对齐同类工具的「编辑并重新发送」）。
   * 只有用户消息可编辑：改写助手回复没有语义——那是模型产出，不是用户输入。
   */
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  if (message.role === 'tool') return <ChatToolCard message={message} />;
  const copyText = message.role === 'user' ? message.text : (message as ChatAssistantMessage).text;
  const actions = (
    <span className="chat-msg-actions">
      <button
        type="button"
        className="chat-msg-action"
        disabled={!canOperate || !copyText}
        onClick={() => {
          if (onCopy) onCopy(copyText);
          else run(copyText);
        }}
        title="复制这条消息"
        aria-label="复制这条消息"
      >
        {copied ? '已复制' : '复制'}
      </button>
      {message.role === 'user' && onEdit ? (
        <button
          type="button"
          className="chat-msg-action"
          disabled={!canOperate}
          onClick={() => {
            setDraft(message.text);
            setEditing(true);
          }}
          title="编辑这条提问并重新发送"
          aria-label="编辑这条提问"
        >
          编辑
        </button>
      ) : null}
      <button
        type="button"
        className="chat-msg-action danger"
        disabled={!canOperate}
        onClick={() => onDelete?.(index)}
        title="删除这条消息"
        aria-label="删除这条消息"
      >
        删除
      </button>
    </span>
  );
  if (message.role === 'user') {
    if (editing) {
      const submit = () => {
        const next = draft.trim();
        if (!next || next === message.text) {
          setEditing(false);
          return;
        }
        setEditing(false);
        onEdit?.(index, next);
      };
      return (
        <div className="chat-msg user editing">
          <textarea
            className="chat-msg-edit"
            aria-label="编辑提问内容"
            value={draft}
            autoFocus
            rows={Math.min(6, Math.max(1, draft.split('\n').length))}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setEditing(false);
                return;
              }
              // Enter 提交、Shift+Enter 换行：与输入框同一套手感。
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <span className="chat-msg-actions">
            <button type="button" className="chat-msg-action" onClick={submit}>发送</button>
            <button type="button" className="chat-msg-action" onClick={() => setEditing(false)}>取消</button>
          </span>
        </div>
      );
    }
    return (
      <div className="chat-msg user">
        <span>{message.text}</span>
        {messageMeta(message) ? <span className="chat-msg-meta">{messageMeta(message)}</span> : null}
        {actions}
      </div>
    );
  }
  const body = message as ChatAssistantMessage;
  const notes: string[] = [];
  if (body.streaming) notes.push('生成中…');
  if (body.stopped) notes.push(body.text ? '已停止' : '已停止，没有收到文本');
  if (body.error) notes.push(body.error);
  if (!body.text && notes.length === 0) notes.push('（无文本回复）');
  const meta = messageMeta(message);
  // 最终回答是用户真正要看的东西：给它一个「结论」标签，避免被上方的工具过程淹没。
  // 只在「非生成中、非错误、有文本」时打标——生成中的半截文本不该冒充结论。
  const isAnswer = !body.streaming && !body.error && Boolean(body.text);
  return (
    <div className={'chat-msg assistant' + (isAnswer ? ' answer' : '')}>
      {isAnswer ? <span className="chat-answer-tag">结论</span> : null}
      {body.text ? <span className="chat-msg-text">{body.text}</span> : null}
      {notes.map((note) => (
        <span key={note} className={'chat-state-note' + (body.error ? ' bad' : '')}>{note}</span>
      ))}
      {meta ? <span className="chat-msg-meta">{meta}</span> : null}
      {actions}
    </div>
  );
}

/**
 * 本轮改动汇总：聚合本轮（最后一次提问之后）所有 edit / write，每文件一行路径与行数变化，
 * 展开看该文件的 unified diff。没有改动时返回 null——不渲染、也不占位。
 */
function RunDiffSummary({ messages }: { messages: ChatMessage[] }) {
  const files = collectRunDiff(messages);
  if (files.length === 0) return null;
  return (
    <details className="chat-run-diff">
      <summary>
        <span className="chat-run-diff-title">本轮改动</span>
        <span className="chat-run-diff-total">{runDiffTotals(files)}</span>
      </summary>
      <ul className="chat-run-diff-list">
        {files.map((file) => (
          <li key={file.path} className="chat-run-diff-item">
            <details>
              <summary>
                <code className="chat-run-diff-path">{runDiffLabel(file)}</code>
              </summary>
              <ChatPatchRows patch={file.patch} maxRows={CHAT_PATCH_ROWS} />
            </details>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** 消息列表：贴底时自动滚动到最新消息，向上翻阅时不打断。 */
/**
 * 对话内搜索（对齐 VS Code 的 chatFindActions）。
 *
 * 长对话里找「刚才那句结论在哪」是个高频需求，靠肉眼滚动不现实。
 * 只过滤显示、不改数据：搜索是观察动作，不能影响会话内容。
 */
function ChatSearchBar({
  value,
  onChange,
  matches,
}: {
  value: string;
  onChange: (next: string) => void;
  matches: number;
}) {
  return (
    <div className="chat-search">
      <input
        type="search"
        className="chat-search-input"
        aria-label="在对话中搜索"
        placeholder="在对话中搜索…"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value ? (
        <span className="chat-search-count" role="status">
          {matches > 0 ? matches + ' 条匹配' : '无匹配'}
        </span>
      ) : null}
      {value ? (
        <button type="button" className="chat-msg-action" onClick={() => onChange('')} title="清除搜索">
          清除
        </button>
      ) : null}
    </div>
  );
}

function ChatMessageList({
  messages,
  busy,
  onDeleteMessage,
  onEditMessage,
}: {
  messages: ChatMessage[];
  busy: boolean;
  /** 删除单条消息；由上层写回会话状态并落盘。 */
  onDeleteMessage?: (index: number) => void;
  /** 编辑用户提问并重发。 */
  onEditMessage?: (index: number, nextText: string) => void;
}) {
  const tail = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /*
   * 搜索只在「有消息且不在生成中」时生效：生成中列表还在追加，
   * 过滤会让用户以为消息丢了。生成结束自然可用。
   */
  const [query, setQuery] = useState('');
  const keyword = query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!keyword) return messages;
    return messages.filter((message) => {
      if (message.role === 'tool') return message.name.toLowerCase().includes(keyword);
      return message.text.toLowerCase().includes(keyword);
    });
  }, [messages, keyword]);
  useEffect(() => {
    if (stick.current) tail.current?.scrollIntoView({ block: 'end' });
  }, [messages]);
  function onScroll(event: UIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }
  return (
    <div className="chat-scroll" onScroll={onScroll}>
      {/* 消息列表本身不做 live region：逐 token 追加会让读屏持续被强行朗读。
          播报改由下方单行 role=status 承担（只报阶段变化）。 */}
      <ChatSearchBar value={query} onChange={setQuery} matches={keyword ? visible.length : 0} />
      {keyword && visible.length === 0 ? (
        <p className="chat-search-empty">没有消息包含「{query.trim()}」</p>
      ) : null}
      <div className="chat-list" aria-live="off">
        {/* key 用会话流里的稳定渲染序号：流式中途停止只改尾部字段，展开的工具卡不会错位复用。 */}
        {sequenceChatMessages(visible).map(({ message, seq }, renderIndex) => (
          <ChatMessageRow
            key={seq}
            message={message}
            index={renderIndex}
            canOperate={!busy}
            onDelete={onDeleteMessage}
            onEdit={onEditMessage}
          />
        ))}
        <RunDiffSummary messages={messages} />
        <div ref={tail} />
      </div>
    </div>
  );
}

/** 输入区：Enter 发送、Shift+Enter 换行、组合输入中的 Enter 不发送；生成中锁定输入并只留「停止」。 */
function ChatComposer({
  busy,
  blocked,
  disabled,
  onSend,
  onStop,
  mode,
  onModeChange,
  planPhase,
  planDraft,
  onPlanApprove,
  onPlanReplan,
  onPlanDiscard,
  providerState,
  modelBusy,
  onModelSelect,
}: {
  busy: boolean;
  blocked: boolean;
  disabled: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  /** 当前后端 Provider / 模型状态；不传则不渲染模型切换器（其它调用点行为不变）。 */
  providerState?: ProviderState | null;
  /** 切换进行中：下拉禁用，避免连点造成两次真实切换。 */
  modelBusy?: boolean;
  /** 选中模型：上层调 POST /api/provider，失败要如实提示。 */
  onModelSelect?: (choice: ModelChoice) => void;
  /** 不传则整条模式栏不渲染：其它调用点保持原样。 */
  mode?: ChatMode;
  onModeChange?: (mode: ChatMode) => void;
  planPhase?: PlanPhase;
  planDraft?: PlanDraft | null;
  onPlanApprove?: (answers: Record<string, string>) => void;
  onPlanReplan?: () => void;
  onPlanDiscard?: () => void;
}) {
  const [draft, setDraft] = useState('');
  function submit() {
    const value = draft.trim();
    if (!value || busy || blocked) return;
    onSend(value);
    setDraft('');
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  }
  return (
    <div className="chat-composer">
      <div className="chat-composer-inner">
        {/* 生成中真锁输入：textarea 置 disabled，锁定条给出原因与唯一出口「停止」。 */}
        <LockedComposer locked={busy} onStop={onStop}>
          <textarea
            aria-label="对话输入框"
            value={draft}
            disabled={disabled || busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={
              disabled
                ? '先新建或选择一个会话，再输入任务'
                : busy
                  ? '处理中：停止或等这一步结束后再追加需求'
                  : '描述任务，例如：把 hello 改成 hi 并运行验证'
            }
          />
        </LockedComposer>
        <div className="chat-composer-row">
          <span className="chat-hint">Enter 发送 · Shift+Enter 换行</span>
          <span className="chat-composer-spacer" />
          {busy ? (
            <span className="chat-hint">处理中：输入已锁定，用上方「停止」中断本轮</span>
          ) : (
            <button type="button" className="primary" onClick={submit} disabled={disabled || blocked || draft.trim() === ''}>
              发送
            </button>
          )}
        </div>
        {/* CodeBuddy 位置：模式切换在输入框正下方，生成中不可切换，避免半途换模式。 */}
        {mode && onModeChange ? (
          <ModeBar mode={mode} onChange={onModeChange} disabled={busy || blocked || disabled} />
        ) : null}
        {/* 模型切换与模式条同排常驻：当前模型名写在按钮上，点选即真实切换后端 Provider。 */}
        {onModelSelect ? (
          <ModelSwitcher
            state={providerState ?? null}
            busy={modelBusy === true || busy}
            onSelect={onModelSelect}
          />
        ) : null}
        {planPhase && planDraft && onPlanApprove ? (
          <PlanConfirm
            phase={planPhase}
            draft={planDraft}
            onApprove={onPlanApprove}
            onReplan={onPlanReplan}
            onDiscard={onPlanDiscard}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * 对话视图：消息列表 + 工具卡片 + 输入区。
 * 历史按会话保存在 states[id].chat：切会话整体换掉，刷新后从本地快照恢复。
 */
export default function ChatPanel({
  sessionId,
  messages,
  status,
  busy,
  blocked,
  onSend,
  onStop,
  onNewSession,
  onDeleteMessage,
  onClearChat,
  onRetryLast,
  onExportChat,
  onRenameSession,
  onEditMessage,
  sessions,
  onSelectSession,
  onDeleteSession,
  mode,
  onModeChange,
  planPhase,
  planDraft,
  onPlanApprove,
  onPlanReplan,
  onPlanDiscard,
  providerState,
  modelBusy,
  onModelSelect,
}: {
  sessionId: string | null;
  messages: ChatMessage[];
  /** 模型状态与切换回调：两处 ChatPanel（主区 + 侧栏）都接同一份，切换结果全局一致。 */
  providerState?: ProviderState | null;
  modelBusy?: boolean;
  onModelSelect?: (choice: ModelChoice) => void;
  status: string;
  /** 本会话对话生成中：显示停止按钮。 */
  busy: boolean;
  /** 全局有运行占用（终端 / 运行视图）：发送暂不可用。 */
  blocked: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  onNewSession: () => void;
  /** 可切换的会话列表；不传则头部只显示当前 id（旧调用点外观不变）。 */
  sessions?: { id: string; turns: number; title?: string }[];
  /** 切换到指定会话；与左侧「会话」视图里的下拉是同一个动作。 */
  onSelectSession?: (id: string) => void;
  /** 删除当前会话（内部会确认后再删）。 */
  onDeleteSession?: () => void;
  /** 删除某一条消息：由上层改会话状态并落盘，组件只上报下标。 */
  onDeleteMessage?: (index: number) => void;
  /** 清空对话消息（保留会话本身）。 */
  onClearChat?: () => void;
  /** 重试上一条提问（截断其后的旧回复并重发）。 */
  onRetryLast?: () => void;
  /** 导出当前对话为 Markdown 文件。 */
  onExportChat?: () => void;
  /** 重命名当前会话（只改展示名）。 */
  onRenameSession?: () => void;
  /** 编辑一条用户提问并重发；由上层截断后续消息后重新提交。 */
  onEditMessage?: (index: number, nextText: string) => void;
  /** Ask/Plan/Craft：不传则不渲染模式栏，向后兼容旧调用点。 */
  mode?: ChatMode;
  onModeChange?: (mode: ChatMode) => void;
  /** Plan 模式相位与草稿：review 时在输入框下方出确认卡。 */
  planPhase?: PlanPhase;
  planDraft?: PlanDraft | null;
  onPlanApprove?: (answers: Record<string, string>) => void;
  onPlanReplan?: () => void;
  onPlanDiscard?: () => void;
}) {
  const hasSession = sessionId !== null;
  // 单行播报：生成中 / 已完成 / 失败 / 已停止，节流后进 live region；列表本身 aria-live=off。
  const liveLine = useLiveAnnouncement(chatLiveLine(messages));
  // 首帧未到达：本轮已发出、但还没有任何助手文本或工具卡，用气泡骨架代替空白等待。
  /*
   * 「等首帧」的判据必须同时满足：本轮确实在跑，且确实还没有任何可展示内容。
   *
   * 之前只看 busy，于是任何让 busy 为真的动作（切换模式、切模型等）都会把对话区
   * 换成骨架屏——用户只是改了个模式，整段对话却消失了，只剩几个骨架色块。
   * 现在再加一条：列表末尾必须是一条还在 streaming 且没有任何文本的 assistant 气泡，
   * 也就是「刚发出提问、模型还没吐第一个字」这个真实状态。
   */
  const lastMessage = messages[messages.length - 1];
  const awaitingFirstFrame =
    busy &&
    lastMessage !== undefined &&
    lastMessage.role === 'assistant' &&
    lastMessage.streaming === true &&
    lastMessage.text === '' &&
    !messages.some((message) => message.role === 'tool');
  return (
    <section className="chat-shell" aria-label="对话视图">
      <div className="chat-head">
        <span className="chat-head-title">对话</span>
        {/*
          会话切换必须能在对话面板内完成。
          之前只有「会话」视图里有个下拉框，用户开完新对话就回不到旧的——
          这正是「开新会话后怎么切回原会话」的根因。同类工具（VS Code Copilot Chat、
          Cursor、Cline）都在对话面板头部放会话选择器：切会话不该离开当前视图。
          没有会话列表时退回只显示 id，保持旧外观。
        */}
        {sessions && sessions.length > 0 ? (
          <select
            className="chat-session-select"
            aria-label="切换会话"
            value={sessionId ?? ''}
            onChange={(event) => onSelectSession?.(event.target.value)}
          >
            {sessions.map((item) => (
              <option key={item.id} value={item.id}>
                {/* 有自定义名就显示名字（并保留 id 便于核对），否则退回 id。 */}
                {item.title ? item.title + ' · ' + item.id : item.id}
                {item.turns > 0 ? `（${item.turns} 轮）` : ''}
              </option>
            ))}
          </select>
        ) : sessionId ? (
          <span className="chat-session">{sessionId}</span>
        ) : null}
        <span className={'chat-status' + statusBadClass(status)}>
          {hasSession ? status : '未连接'}
        </span>
        {/*
          新对话按钮必须常驻在头部。
          之前它只在 !hasSession 时出现在空态里，于是「开过一次对话后就再也找不到新建入口」——
          用户想开新对话只能去别的视图绕路。同类工具（VS Code Copilot Chat / Cursor / Cline）
          都把「新对话」固定在面板头，随时可点。生成中不拦：开新对话不影响正在跑的这轮。
        */}
        {/*
          删除按钮常驻：之前删除只在「会话」视图里，且只有一个「关闭会话」作用于当前项，
          用户想清理旧会话得先切过去再删，绕两圈。
          这里直接删当前会话，删除前在 App 侧做确认（避免误删对话历史）。
        */}
        {/*
          清空对话：只清消息，保留会话（对齐 VS Code 的 chatClear）。
          和「删除会话」是两件事：前者重新开始聊，后者把会话连同历史一起丢掉。
          有消息才显示——空对话上放一个清空按钮没有意义。
        */}
        {/*
          重试上一轮（对齐 VS Code 的 RetryChatAction）：模型答偏或请求失败时，
          用户想的是「再跑一次」而不是重新打字。有用户提问、且不在生成中才显示。
        */}
        {hasSession && !busy && messages.some((m) => m.role === 'user') && onRetryLast ? (
          <button
            type="button"
            className="chat-new"
            onClick={onRetryLast}
            title="重新执行上一条提问"
            aria-label="重试上一轮"
          >
            重试
          </button>
        ) : null}
        {/* 重命名会话：一堆 host-session-N 无法辨认，名字要能改（对齐会话标题能力）。 */}
        {hasSession && onRenameSession ? (
          <button
            type="button"
            className="chat-new"
            onClick={onRenameSession}
            title="给当前会话起个名字"
            aria-label="重命名会话"
          >
            重命名
          </button>
        ) : null}
        {/* 导出对话为 Markdown：可贴进文档/发给同事留档（对齐 chatExportImport）。 */}
        {hasSession && messages.length > 0 && onExportChat ? (
          <button
            type="button"
            className="chat-new"
            onClick={onExportChat}
            title="导出对话为 Markdown 文件"
            aria-label="导出对话"
          >
            导出
          </button>
        ) : null}
        {hasSession && messages.length > 0 && onClearChat ? (
          <button
            type="button"
            className="chat-del"
            onClick={onClearChat}
            title="清空对话消息（会话保留）"
            aria-label="清空对话"
          >
            清空
          </button>
        ) : null}
        {hasSession && onDeleteSession ? (
          <button
            type="button"
            className="chat-del"
            onClick={onDeleteSession}
            title="删除当前会话（含对话历史）"
            aria-label="删除当前会话"
          >
            删除
          </button>
        ) : null}
        <button
          type="button"
          className="chat-new"
          onClick={onNewSession}
          title="新建对话（当前对话保留在历史里）"
          aria-label="新建对话"
        >
          新对话
        </button>
      </div>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveLine}
      </p>
      {hasSession && messages.length > 0 ? (
        awaitingFirstFrame ? (
          /* S16：等待首个 token 时用气泡骨架（×3），首帧到达即换成真实气泡。
             必须套 .chat-scroll（flex:1）：否则骨架是自高度元素，flex 列里输入框上方
             没有可伸展的弹性区，composer 被顶到中间、下方留一大片空白。 */
          <div className="chat-scroll"><Skeleton variant="chat" /></div>
        ) : (
          <ChatMessageList
            messages={messages}
            busy={busy}
            onDeleteMessage={onDeleteMessage}
            onEditMessage={onEditMessage}
          />
        )
      ) : (
        <div className="chat-scroll">
          {hasSession ? (
            <EmptyState
              title="开始对话"
              hint="输入任务描述；回复、工具调用与步骤会实时显示在这里，切换会话时历史保留。"
            />
          ) : (
            <EmptyState
              title="没有打开的会话"
              hint="对话按会话隔离：每个会话保留自己的消息历史。"
              action={<button type="button" className="primary" onClick={onNewSession}>新建会话</button>}
            />
          )}
        </div>
      )}
      <ChatComposer
        busy={busy}
        blocked={blocked}
        disabled={!hasSession}
        onSend={onSend}
        onStop={onStop}
        mode={mode}
        onModeChange={onModeChange}
        planPhase={planPhase}
        planDraft={planDraft}
        onPlanApprove={onPlanApprove}
        onPlanReplan={onPlanReplan}
        onPlanDiscard={onPlanDiscard}
        providerState={providerState}
        modelBusy={modelBusy}
        onModelSelect={onModelSelect}
      />
    </section>
  );
}
