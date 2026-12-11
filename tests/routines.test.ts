import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import { DemoProvider } from '../backend/src/llm/demo-provider';
import {
  MAX_INTERVAL_MINUTES,
  RoutineRequestError,
  computeNextRun,
  createRoutineScheduler,
  createRoutineStore,
  normalizeSchedule,
  parseAt,
  type RoutineRecord,
} from '../backend/src/host/routines';
import { createWebServer, type WebServer } from '../backend/src/web/server';
import { parseRoutineRoute } from '../backend/src/web/routines';

/**
 * 会话定时编排验收（对标 Cline Desktop routines 的最小可用面）：
 * 1. 定时规则校验与下一次触发时刻计算（interval / daily + weekdays）；
 * 2. 配置持久化：原子落盘、重启后仍在、越界拒绝；
 * 3. 调度器：到期才执行、停机期间错过多次只补一次、执行中不重入；
 * 4. HTTP 端点：增删改查 + 立即执行；未注入时统一 404 ROUTINES_DISABLED；
 * 5. 执行仍走同一个 runAgent + 七工具，不新增工具。
 */

const roots: string[] = [];
const servers: WebServer[] = [];

const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

async function openServer(options: Parameters<typeof createWebServer>[0]): Promise<WebServer> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const server = await createWebServer(options);
    if (!BLOCKED_PORTS.has(server.address.port)) {
      servers.push(server);
      return server;
    }
    await server.close();
  }
  throw new Error('连续 8 次分配到不可用端口');
}

function jsonRequest(server: WebServer, method: string, pathName: string, body?: unknown) {
  return fetch(`${server.url}${pathName}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function demoOptions(root: string) {
  return {
    root,
    createProvider: () => new DemoProvider({ target: 'app.js', find: 'hello', replace: 'hi' }),
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) await server.close();
  }
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

describe('会话定时 · 规则校验', () => {
  it('interval 必须是 1 分钟到 7 天之间的整数', () => {
    expect(normalizeSchedule({ kind: 'interval', every_minutes: 30 })).toEqual({
      kind: 'interval',
      every_minutes: 30,
    });
    expect(() => normalizeSchedule({ kind: 'interval', every_minutes: 0 })).toThrow(RoutineRequestError);
    expect(() => normalizeSchedule({ kind: 'interval', every_minutes: MAX_INTERVAL_MINUTES + 1 })).toThrow(
      RoutineRequestError,
    );
    expect(() => normalizeSchedule({ kind: 'interval', every_minutes: 1.5 })).toThrow(RoutineRequestError);
    expect(() => normalizeSchedule({ kind: 'interval' })).toThrow(RoutineRequestError);
  });

  it('daily 必须是 HH:MM；weekdays 限定 1–7 且去重排序', () => {
    expect(parseAt('09:05')).toBe(545);
    expect(parseAt('24:00')).toBeNull();
    expect(parseAt('9:05')).toBeNull();
    expect(normalizeSchedule({ kind: 'daily', at: '09:05' })).toEqual({ kind: 'daily', at: '09:05' });
    expect(normalizeSchedule({ kind: 'daily', at: '09:05', weekdays: [5, 1, 5] })).toEqual({
      kind: 'daily',
      at: '09:05',
      weekdays: [1, 5],
    });
    expect(() => normalizeSchedule({ kind: 'daily', at: '9:05' })).toThrow(RoutineRequestError);
    expect(() => normalizeSchedule({ kind: 'daily', at: '09:05', weekdays: [0] })).toThrow(RoutineRequestError);
    expect(() => normalizeSchedule({ kind: 'daily', at: '09:05', weekdays: [] })).toThrow(RoutineRequestError);
    expect(() => normalizeSchedule({ kind: 'cron', at: '09:05' })).toThrow(RoutineRequestError);
    expect(() => normalizeSchedule(null)).toThrow(RoutineRequestError);
  });

  it('computeNextRun 严格晚于基准时刻，且只落在允许的星期', () => {
    const base = new Date('2026-12-04T10:00:00+08:00');
    expect(computeNextRun({ kind: 'interval', every_minutes: 15 }, base).toISOString()).toBe(
      new Date('2026-12-04T10:15:00+08:00').toISOString(),
    );

    // 2026-12-04 是周五；只允许周一 → 下一次落在 2026-12-07（周一）09:30。
    const next = computeNextRun({ kind: 'daily', at: '09:30', weekdays: [1] }, base);
    expect(next.toISOString()).toBe(new Date('2026-12-07T09:30:00+08:00').toISOString());
    expect(next.getTime()).toBeGreaterThan(base.getTime());

    // 当天还没到点：同一天触发。
    const sameDay = computeNextRun({ kind: 'daily', at: '18:00' }, base);
    expect(sameDay.toISOString()).toBe(new Date('2026-12-04T18:00:00+08:00').toISOString());

    // 已经过点：顺延到第二天。
    const nextDay = computeNextRun({ kind: 'daily', at: '09:00' }, base);
    expect(nextDay.toISOString()).toBe(new Date('2026-12-05T09:00:00+08:00').toISOString());
  });
});

describe('会话定时 · 配置持久化', () => {
  it('落盘后可被新实例读回，文件是带版本号的 JSON', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const store = await createRoutineStore({ file: '.routines.json', root });
    const record: RoutineRecord = {
      id: 'routine-a',
      name: '每日回归',
      task: '跑一遍 bash 验证',
      schedule: { kind: 'daily', at: '09:00' },
      enabled: true,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    };
    await store.upsert(record);

    const raw = await fs.readFile(path.join(root, '.routines.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version: number; routines: RoutineRecord[] };
    expect(parsed.version).toBe(1);
    expect(parsed.routines).toHaveLength(1);
    expect(parsed.routines[0].id).toBe('routine-a');

    const reopened = await createRoutineStore({ file: '.routines.json', root });
    expect(reopened.list()).toHaveLength(1);
    expect(reopened.get('routine-a')?.task).toBe('跑一遍 bash 验证');
  });

  it('patch 只改给出的字段，remove 落盘后不再存在', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const store = await createRoutineStore({ file: '.routines.json', root });
    await store.upsert({
      id: 'routine-b',
      name: '原始名',
      task: '原始任务',
      schedule: { kind: 'interval', every_minutes: 10 },
      enabled: true,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    });

    const patched = await store.patch('routine-b', { enabled: false });
    expect(patched?.enabled).toBe(false);
    expect(patched?.name).toBe('原始名');
    expect(patched?.task).toBe('原始任务');
    expect(await store.patch('missing', { enabled: false })).toBeUndefined();

    expect(await store.remove('routine-b')).toBe(true);
    expect(await store.remove('routine-b')).toBe(false);
    const reopened = await createRoutineStore({ file: '.routines.json', root });
    expect(reopened.list()).toEqual([]);
  });

  it('配置文件越界与损坏内容都直接报错，不静默清空', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    await expect(createRoutineStore({ file: '../escape.json', root })).rejects.toThrow();

    await fs.writeFile(path.join(root, '.routines.json'), '{ 不是 JSON', 'utf8');
    await expect(createRoutineStore({ file: '.routines.json', root })).rejects.toThrow();
  });
});

describe('会话定时 · 调度器', () => {
  it('到期才执行；执行后写回 lastRunAt / lastStatus 并刷新 nextRunAt', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    let now = new Date('2026-12-04T10:00:00+08:00');
    const store = await createRoutineStore({ file: '.routines.json', root, now: () => now });
    await store.upsert({
      id: 'routine-c',
      name: '每 30 分钟',
      task: '任务 C',
      schedule: { kind: 'interval', every_minutes: 30 },
      enabled: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    const executed: string[] = [];
    const scheduler = createRoutineScheduler({
      store,
      now: () => now,
      runner: async (routine) => {
        executed.push(routine.id);
        return { status: 'completed' };
      },
    });

    // 未到期：不执行，只补 nextRunAt。
    await scheduler.tick();
    expect(executed).toEqual([]);
    expect(store.get('routine-c')?.nextRunAt).toBe(new Date('2026-12-04T10:30:00+08:00').toISOString());

    // 到期：执行一次。
    now = new Date('2026-12-04T10:30:00+08:00');
    await scheduler.tick();
    expect(executed).toEqual(['routine-c']);
    const after = store.get('routine-c');
    expect(after?.lastStatus).toBe('completed');
    expect(after?.lastRunAt).toBe(now.toISOString());
    expect(after?.nextRunAt).toBe(new Date('2026-12-04T11:00:00+08:00').toISOString());
  });

  it('停机期间错过多次只补跑一次，不做追赶风暴', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    let now = new Date('2026-12-04T10:00:00+08:00');
    const store = await createRoutineStore({ file: '.routines.json', root, now: () => now });
    await store.upsert({
      id: 'routine-d',
      name: '每 10 分钟',
      task: '任务 D',
      schedule: { kind: 'interval', every_minutes: 10 },
      enabled: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    let calls = 0;
    const scheduler = createRoutineScheduler({
      store,
      now: () => now,
      runner: async () => {
        calls += 1;
        return { status: 'completed' };
      },
    });

    // 停机 3 小时后再 tick：只补一次。
    now = new Date('2026-12-04T13:00:00+08:00');
    await scheduler.tick();
    expect(calls).toBe(1);
    expect(store.get('routine-d')?.nextRunAt).toBe(new Date('2026-12-04T13:10:00+08:00').toISOString());
  });

  it('禁用项不执行；执行抛错记为 failed 且不影响其它 routine', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    let now = new Date('2026-12-04T10:00:00+08:00');
    const store = await createRoutineStore({ file: '.routines.json', root, now: () => now });
    const base = {
      schedule: { kind: 'interval' as const, every_minutes: 5 },
      enabled: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    await store.upsert({ ...base, id: 'off', name: '停用', task: 'T', enabled: false });
    await store.upsert({ ...base, id: 'boom', name: '会炸', task: 'T' });
    await store.upsert({ ...base, id: 'ok', name: '正常', task: 'T' });

    const seen: string[] = [];
    const scheduler = createRoutineScheduler({
      store,
      now: () => now,
      runner: async (routine) => {
        seen.push(routine.id);
        if (routine.id === 'boom') throw new Error('执行器炸了');
        return { status: 'completed' };
      },
    });

    now = new Date('2026-12-04T10:05:00+08:00');
    await scheduler.tick();
    expect(seen.sort()).toEqual(['boom', 'ok']);
    expect(store.get('boom')?.lastStatus).toBe('failed');
    expect(store.get('boom')?.lastError).toContain('执行器炸了');
    expect(store.get('ok')?.lastStatus).toBe('completed');
    expect(store.get('off')?.lastStatus).toBeUndefined();
  });

  it('手动 trigger 忽略计划时间，未知 id 返回 undefined', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const now = new Date('2026-12-04T10:00:00+08:00');
    const store = await createRoutineStore({ file: '.routines.json', root, now: () => now });
    await store.upsert({
      id: 'routine-e',
      name: '手动',
      task: 'T',
      schedule: { kind: 'daily', at: '23:00' },
      enabled: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    const scheduler = createRoutineScheduler({ store, now: () => now, runner: async () => ({ status: 'max_steps' }) });
    expect(await scheduler.trigger('routine-e')).toBe('max_steps');
    expect(store.get('routine-e')?.lastStatus).toBe('max_steps');
    expect(await scheduler.trigger('missing')).toBeUndefined();
  });

  it('start/stop 用注入定时器，不依赖真实等待', () => {
    const root = { /* 占位：本用例只验证定时器接线 */ } as unknown as string;
    const timers: { fn: () => void; ms: number }[] = [];
    const cleared: unknown[] = [];
    const scheduler = createRoutineScheduler({
      store: {
        file: 'mem',
        list: () => [],
        get: () => undefined,
        upsert: async (row) => row,
        patch: async () => undefined,
        remove: async () => false,
        reload: async () => {},
      },
      runner: async () => ({ status: 'completed' }),
      tickMs: 5000,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: (handle) => cleared.push(handle),
    });
    void root;

    expect(scheduler.running).toBe(false);
    scheduler.start();
    expect(scheduler.running).toBe(true);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(5000);
    scheduler.stop();
    expect(scheduler.running).toBe(false);
    expect(cleared).toEqual([1]);
  });
});

describe('会话定时 · HTTP 端点', () => {
  it('未注入 routines 时五个端点统一 404 ROUTINES_DISABLED', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer(demoOptions(root));

    for (const [method, pathName] of [
      ['GET', '/api/routines'],
      ['POST', '/api/routines'],
      ['GET', '/api/routines/abc'],
      ['DELETE', '/api/routines/abc'],
      ['POST', '/api/routines/abc/run'],
    ] as const) {
      const res = await jsonRequest(server, method, pathName, method === 'GET' ? undefined : {});
      expect(res.status).toBe(404);
      const body = (await res.json()) as { ok: boolean; error: { code: string } };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe('ROUTINES_DISABLED');
    }
  });

  it('新建 → 列表 → 立即执行 → 改 → 删，全程真实 HTTP', async () => {
    const root = await ws({ 'app.js': 'console.log("hello");\n' });
    const server = await openServer({ ...demoOptions(root), routines: { autoStart: false } });

    const created = await jsonRequest(server, 'POST', '/api/routines', {
      id: 'routine-http',
      name: '把 hello 改成 hi',
      task: '把 hello 改成 hi',
      schedule: { kind: 'interval', every_minutes: 30 },
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      ok: boolean;
      routine: { id: string; enabled: boolean; nextRunAt: string; schedule: { every_minutes: number } };
    };
    expect(createdBody.ok).toBe(true);
    expect(createdBody.routine.id).toBe('routine-http');
    expect(createdBody.routine.enabled).toBe(true);
    expect(createdBody.routine.schedule.every_minutes).toBe(30);
    expect(Number.isNaN(Date.parse(createdBody.routine.nextRunAt))).toBe(false);

    const listed = await jsonRequest(server, 'GET', '/api/routines');
    const listedBody = (await listed.json()) as { routines: { id: string }[] };
    expect(listedBody.routines.map((row) => row.id)).toEqual(['routine-http']);

    // 重复 id 冲突。
    const duplicate = await jsonRequest(server, 'POST', '/api/routines', {
      id: 'routine-http',
      name: '重复',
      task: 'T',
      schedule: { kind: 'interval', every_minutes: 5 },
    });
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { error: { code: string } }).error.code).toBe('ROUTINE_EXISTS');

    // 立即执行：走同一个 runWebTask，七工具与 demo 轨迹生效。
    const run = await jsonRequest(server, 'POST', '/api/routines/routine-http/run');
    expect(run.status).toBe(200);
    const runBody = (await run.json()) as {
      ok: boolean;
      status: string;
      routine: { lastStatus: string; lastRunAt: string };
    };
    expect(runBody.ok).toBe(true);
    expect(runBody.status).toBe('completed');
    expect(runBody.routine.lastStatus).toBe('completed');
    expect(Number.isNaN(Date.parse(runBody.routine.lastRunAt))).toBe(false);

    // 改：只给 enabled。
    const patched = await jsonRequest(server, 'PATCH', '/api/routines/routine-http', { enabled: false });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as { routine: { enabled: boolean; task: string } };
    expect(patchedBody.routine.enabled).toBe(false);
    expect(patchedBody.routine.task).toBe('把 hello 改成 hi');

    // 改：换规则后 nextRunAt 同步刷新。
    const rescheduled = await jsonRequest(server, 'PATCH', '/api/routines/routine-http', {
      schedule: { kind: 'daily', at: '09:00' },
    });
    const rescheduledBody = (await rescheduled.json()) as {
      routine: { schedule: { kind: string; at: string }; nextRunAt: string };
    };
    expect(rescheduledBody.routine.schedule).toEqual({ kind: 'daily', at: '09:00' });
    expect(new Date(rescheduledBody.routine.nextRunAt).getHours()).toBe(9);

    const removed = await jsonRequest(server, 'DELETE', '/api/routines/routine-http');
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as { deleted: string }).deleted).toBe('routine-http');
    expect(await jsonRequest(server, 'GET', '/api/routines/routine-http')).toHaveProperty('status', 404);

    // 删除后配置文件仍在磁盘上，且是合法 JSON（空清单）。
    const raw = await fs.readFile(path.join(root, '.routines.json'), 'utf8');
    expect((JSON.parse(raw) as { routines: unknown[] }).routines).toEqual([]);
  });

  it('非法请求体、未知方法与未知 id 各自返回稳定错误码', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({ ...demoOptions(root), routines: { autoStart: false } });

    const badJson = await jsonRequest(server, 'POST', '/api/routines', undefined);
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { error: { code: string } }).error.code).toBe('INVALID_JSON');

    const badSchedule = await jsonRequest(server, 'POST', '/api/routines', {
      name: 'x',
      task: 'y',
      schedule: { kind: 'interval', every_minutes: 0 },
    });
    expect(badSchedule.status).toBe(400);
    expect(((await badSchedule.json()) as { error: { code: string } }).error.code).toBe('INVALID_SCHEDULE');

    const emptyPatch = await jsonRequest(server, 'PATCH', '/api/routines/abc', {});
    expect(emptyPatch.status).toBe(400);
    expect(((await emptyPatch.json()) as { error: { code: string } }).error.code).toBe('INVALID_ARGS');

    const unknownId = await jsonRequest(server, 'PATCH', '/api/routines/abc', { enabled: false });
    expect(unknownId.status).toBe(404);
    expect(((await unknownId.json()) as { error: { code: string } }).error.code).toBe('ROUTINE_NOT_FOUND');

    const wrongMethod = await jsonRequest(server, 'PUT', '/api/routines');
    expect(wrongMethod.status).toBe(405);
    expect(((await wrongMethod.json()) as { error: { code: string } }).error.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('路由解析只认白名单 id，其它路径交回主路由链', () => {
    expect(parseRoutineRoute('/api/routines')).toEqual({ kind: 'list' });
    expect(parseRoutineRoute('/api/routines/abc-1')).toEqual({ kind: 'item', id: 'abc-1' });
    expect(parseRoutineRoute('/api/routines/abc-1/run')).toEqual({ kind: 'run', id: 'abc-1' });
    expect(parseRoutineRoute('/api/routines/../etc')).toBeNull();
    expect(parseRoutineRoute('/api/routines/')).toBeNull();
    expect(parseRoutineRoute('/api/runs')).toBeNull();
  });

  it('服务关闭时停止调度，不残留定时器', async () => {
    const root = await ws({ 'app.js': 'x\n' });
    const server = await openServer({ ...demoOptions(root), routines: { autoStart: true, tickMs: 1000 } });
    expect(server.routines?.scheduler.running).toBe(true);
    await server.close();
    servers.pop();
    expect(server.routines?.scheduler.running).toBe(false);
  });
});
