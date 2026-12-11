import type { ReactNode } from 'react';

export default function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="wb-empty">
      <div className="wb-empty-title">{title}</div>
      {hint ? <div className="wb-empty-hint">{hint}</div> : null}
      {action ? <div className="wb-empty-action">{action}</div> : null}
    </div>
  );
}
