import EmptyState from './EmptyState';

/**
 * 骨架形态：工作台默认（条 + 侧栏 + 主区）、对话气泡、会话卡片、结果步卡。
 * S16 要求三视图首载各见对应形态，尺寸统一复用 .wb-skeleton-row / -bar，不另立数值。
 */
export type SkeletonVariant = 'chat' | 'sessions' | 'result';

type Props = {
  rows?: number;
  /** 缺省 = 工作台通用骨架；三视图按各自身份传对应形态。 */
  variant?: SkeletonVariant;
};

/** 若干骨架行：宽度按索引错开，避免看起来像表格。 */
function Rows({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="wb-skeleton-row" style={{ width: 62 + ((index * 19) % 32) + '%' }} />
      ))}
    </>
  );
}

export default function Skeleton({ rows = 5, variant }: Props) {
  if (variant === 'chat') {
    return (
      <div className="wb-skeleton-bubble-track" aria-busy="true" aria-label="对话加载中">
        {(['user', 'assistant', 'user'] as const).map((role, index) => (
          <div key={index} className={'wb-skeleton-bubble ' + role}>
            <Rows count={2} />
          </div>
        ))}
      </div>
    );
  }

  if (variant === 'sessions') {
    return (
      <div className="wb-skeleton-card-list" aria-busy="true" aria-label="会话列表加载中">
        {[0, 1].map((index) => (
          <div key={index} className="wb-skeleton-card">
            <div className="wb-skeleton-row" style={{ width: index === 0 ? '54%' : '46%' }} />
            <Rows count={2} />
          </div>
        ))}
      </div>
    );
  }

  if (variant === 'result') {
    return (
      <div className="wb-skeleton-step-list" aria-busy="true" aria-label="运行结果加载中">
        {[0, 1].map((index) => (
          <div key={index} className="wb-skeleton-step">
            <div className="wb-skeleton-row" style={{ width: index === 0 ? '30%' : '26%' }} />
            <Rows count={2} />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="wb-skeleton" aria-busy="true" aria-label="工作台加载中">
      <div className="wb-skeleton-bar" />
      <div className="wb-skeleton-body">
        <div className="wb-skeleton-side" />
        <div className="wb-skeleton-main">
          <Rows count={rows} />
        </div>
      </div>
      <EmptyState title="正在连接本地内核…" hint="读取健康状态、宿主会话与磁盘会话" />
    </div>
  );
}
