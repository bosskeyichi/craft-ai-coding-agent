import { useCallback, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';

/** 可拖拽左右分栏：返回容器 ref、左栏百分比、把手事件与重置。 */
export function useResizableSplit(initial = 46, min = 22, max = 78) {
  const [percent, setPercent] = useState(initial);
  const dragging = useRef(false);
  const container = useRef<HTMLDivElement | null>(null);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    document.body.classList.add('wb-resizing');
    event.preventDefault();
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging.current || !container.current) return;
    const rect = container.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const next = ((event.clientX - rect.left) / rect.width) * 100;
    setPercent(Math.min(max, Math.max(min, next)));
  }, [min, max]);

  const stop = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = false;
    document.body.classList.remove('wb-resizing');
  }, []);

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); setPercent((p) => Math.max(min, p - 2)); }
    if (event.key === 'ArrowRight') { event.preventDefault(); setPercent((p) => Math.min(max, p + 2)); }
  }, [min, max]);

  return {
    percent,
    container,
    setPercent,
    reset: () => setPercent(initial),
    handleProps: {
      role: 'separator',
      tabIndex: 0,
      'aria-orientation': 'vertical' as const,
      'aria-valuemin': min,
      'aria-valuemax': max,
      'aria-valuenow': Math.round(percent),
      onPointerDown,
      onPointerMove,
      onPointerUp: stop,
      onPointerCancel: stop,
      onKeyDown,
    },
  };
}
