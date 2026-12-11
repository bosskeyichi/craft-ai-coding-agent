import type { ReactNode } from 'react';

export type IconName =
  | 'workspace' | 'run' | 'replay' | 'compare' | 'sessions'
  | 'terminal' | 'command' | 'theme' | 'panel' | 'plus'
  | 'chat'
  | 'chevron' | 'sidebar' | 'refresh' | 'download' | 'close'
  | 'check' | 'error' | 'folder' | 'file'
  | 'clock' | 'send';

const PATHS: Record<IconName, ReactNode> = {
  workspace: <path d="M2.2 4.2h4l1.2 1.6h6.4v6.2a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1z" />,
  run: <path d="M4.8 3.4v9.2l7.2-4.6z" />,
  replay: <path d="M13.2 7.6A5.2 5.2 0 1 1 11.7 4M12.6 2.2v2.8H9.8" />,
  compare: <path d="M8 2.4v11.2M2.6 4h3.2v8H2.6zM10.2 4h3.2v8h-3.2z" />,
  sessions: <path d="M2.4 3.4h11.2v7.2H8.2L4.6 13v-2.4H2.4zM5 6.6h6M5 8.6h4" />,
  chat: <path d="M2.6 3.2h10.8v6.6H6.2L2.6 12.8zM5.4 5.8h5.4M5.4 7.6h3.4" />,
  terminal: <path d="M2.8 4l3.4 4-3.4 4M8 12h5.2" />,
  command: <path d="M5.8 4.4a2 2 0 1 0-2 2h8.4a2 2 0 1 0-2-2v7.2a2 2 0 1 0 2-2H3.8a2 2 0 1 0 2 2z" />,
  theme: <path d="M8 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2zM8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.7 3.7l1 1M11.3 11.3l1 1M12.3 3.7l-1 1M4.7 11.3l-1 1" />,
  panel: <path d="M2.2 3.2h11.6v9.6H2.2zM6.2 3.2v9.6" />,
  plus: <path d="M8 3.2v9.6M3.2 8h9.6" />,
  chevron: <path d="M6 4l4 4-4 4" />,
  sidebar: <path d="M2.2 3.2h11.6v9.6H2.2zM5.6 3.2v9.6" />,
  refresh: <path d="M12.8 6.2A5 5 0 0 0 3.6 5.2M3.4 2.4v2.8H6.2M3.2 9.8a5 5 0 0 0 9.2 1M12.6 13.6v-2.8H9.8" />,
  download: <path d="M8 2.4v8M5 7.4l3 3 3-3M2.8 13.2h10.4" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  check: <path d="M3 8.4l3.2 3.2L13 4.8" />,
  error: <path d="M8 2.2l6 11.2H2zM8 6.2v3.6M8 11.6v.4" />,
  folder: <path d="M2.2 4.2h4l1.2 1.6h6.4v6.2a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1z" />,
  file: <path d="M4 2.4h5l3 3v8.2H4zM9 2.4v3h3" />,
  clock: <path d="M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6zM8 5v3l2.2 1.4" />,
  send: <path d="M13.4 2.6L2.6 7.4l4.2 1.8 1.8 4.2zM6.8 9.2l6.6-6.6" />,
};

/** 图标尺寸常量：镜像 tokens.css 的 --icon-sm/md/lg/xl，供 TSX 的 size 属性引用（CSS 变量不能进 SVG width）。 */
export const ICON_SIZES = { sm: 11, md: 14, lg: 16, xl: 19 } as const;

export default function Icon({ name, size = ICON_SIZES.md }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}
