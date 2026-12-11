import { fuzzyMatch } from './fuzzy';
import type { SessionSummary } from '../api/client';

/** 打分：命中会话名额外 +10（名字优先），只命中最近任务时不加成；同分保持原有顺序。 */
const NAME_BONUS = 10;

/**
 * 按会话名与最近任务模糊过滤会话列表（复用 lib/fuzzy.ts 的 fuzzyMatch）。
 * 查询为空时原样返回（不复制、不重排），列表顺序与过滤前一致；
 * 命中会话名的排在只命中最近任务的前面，其余保持输入顺序（Array#sort 稳定）。
 * 纯函数：不发请求、不读 DOM。
 */
export function searchSessions(sessions: SessionSummary[], query: string): SessionSummary[] {
  const needle = query.trim();
  if (!needle) return sessions;

  const scored: { session: SessionSummary; score: number }[] = [];
  for (const session of sessions) {
    const nameHit = fuzzyMatch(session.name, needle);
    if (nameHit) {
      scored.push({ session, score: nameHit.score + NAME_BONUS });
      continue;
    }
    const taskHit = session.lastTask ? fuzzyMatch(session.lastTask, needle) : null;
    if (taskHit) scored.push({ session, score: taskHit.score });
  }

  return scored.sort((a, b) => b.score - a.score).map((hit) => hit.session);
}
