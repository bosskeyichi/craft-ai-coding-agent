import type { SsePayload } from './protocol';

export interface SseFrame {
  event: string;
  data: SsePayload;
}

/**
 * 把累积缓冲切成完整 SSE 帧：帧以空行结束，帧内 event:/data: 各占一行。
 * 返回 { frames, rest }，rest 是尚未收到结尾空行的残帧。
 */
export function parseSseChunk(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let rest = buffer;
  let index = rest.indexOf('\n\n');
  while (index !== -1) {
    const raw = rest.slice(0, index);
    rest = rest.slice(index + 2);
    let name = 'message';
    let data = '';
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) frames.push({ event: name, data: JSON.parse(data) as SsePayload });
    index = rest.indexOf('\n\n');
  }
  return { frames, rest };
}
