import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import Icon, { ICON_SIZES } from './common/icons';

interface Props {
  sessionId: string | null;
  viewLabel: string;
  running: boolean;
  onCommand: () => void;
  children?: ReactNode;
}

/** 右侧实时时钟：状态条的实时反馈之一，每 30 秒对齐一次系统时间。 */
function useClock(): string {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(timer);
  }, []);
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 状态条：左分区（运行状态 / 视图 / 会话）+ 右分区（children / 时钟 / 命令面板），VS Code 式分区排布。 */
export default function StatusBar(props: Props) {
  const clock = useClock();
  return (
    <footer className="wb-statusbar">
      <span className="wb-status-seg" data-kind="state">
        <span className={'wb-status-dot' + (props.running ? ' busy' : '')} />
        {props.running ? '运行中' : '就绪'}
      </span>
      <span className="wb-status-seg">视图：{props.viewLabel}</span>
      <span className="wb-status-seg">会话：{props.sessionId ?? '—'}</span>
      <span className="wb-status-spacer" />
      {props.children}
      <span className="wb-status-seg" title="本机时间">
        <Icon name="clock" size={ICON_SIZES.sm} /> {clock}
      </span>
      <button type="button" className="wb-status-btn" onClick={props.onCommand}>
        <Icon name="command" size={ICON_SIZES.sm} /> 命令面板
      </button>
      <span className="wb-status-seg" title="内核固定为五阶段七工具">五阶段 · 七工具</span>
    </footer>
  );
}

