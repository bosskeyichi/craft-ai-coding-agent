import { useCallback, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';

/**
 * 可拖拽的上下分栏（纵向），与 useResizableSplit（左右）成对。
 *
 * 为什么需要它：对话视图上方有阶段引导 / 快速开始 / 最近任务三块，它们内容多少不定。
 * 只靠固定比例或 auto 高度，用户遇到「对话区太窄」时无从调整；同类工具
 * （VS Code 的 panel、Trae 的对话栏）都允许拖拽分界。这里给同一套交互语义：
 * - 拖把手改比例；方向键上下微调（键盘可达）；
 * - Home / End 直接跳到最小 / 最大，避免必须精确拖；
 * - 双击把手恢复初始比例（和 VS Code 双击分隔条一致的心智）；
 * - 拖拽期间给 body 挂 wb-resizing，统一改光标并禁用文本选中。
 *
 * 返回的 topPercent 是「上方区域占容器的百分比」，钳制在 [min, max]。
 */
export function useResizableRows(initial = 30, min = 0, max = 70) {
  const [topPercent, setTopPercent] = useState(initial);
  const dragging = useRef(false);
  const container = useRef<HTMLDivElement | null>(null);

  const clamp = useCallback(
    (value: number) => Math.min(max, Math.max(min, value)),
    [min, max],
  );

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    document.body.classList.add('wb-resizing');
    event.preventDefault();
  }, []);

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragging.current || !container.current) return;
      const rect = container.current.getBoundingClientRect();
      if (rect.height <= 0) return;
      setTopPercent(clamp(((event.clientY - rect.top) / rect.height) * 100));
    },
    [clamp],
  );

  const stop = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = false;
    document.body.classList.remove('wb-resizing');
  }, []);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setTopPercent((p) => clamp(p - 2));
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setTopPercent((p) => clamp(p + 2));
      }
      if (event.key === 'Home') {
        event.preventDefault();
        setTopPercent(min);
      }
      if (event.key === 'End') {
        event.preventDefault();
        setTopPercent(max);
      }
    },
    [clamp, min, max],
  );

  const onDoubleClick = useCallback(() => setTopPercent(initial), [initial]);

  return {
    topPercent,
    container,
    setTopPercent,
    reset: () => setTopPercent(initial),
    handleProps: {
      role: 'separator' as const,
      tabIndex: 0,
      'aria-orientation': 'horizontal' as const,
      'aria-label': '上下拖动调整对话区高度',
      'aria-valuemin': min,
      'aria-valuemax': max,
      'aria-valuenow': Math.round(topPercent),
      'aria-valuetext': '上方区域 ' + Math.round(topPercent) + '%',
      onPointerDown,
      onPointerMove,
      onPointerUp: stop,
      onPointerCancel: stop,
      onKeyDown,
      onDoubleClick,
    },
  };
}
