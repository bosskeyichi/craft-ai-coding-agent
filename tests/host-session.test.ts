import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanup, makeWorkspace } from './helpers';
import {
  DEFAULT_SESSIONS_DIR,
  SESSION_VERSION,
  SESSION_NAME_PATTERN,
  SessionRequestError,
  appendTurn,
  createSession,
  makeTurnRecord,
  parseSession,
  writeSessionFile,
} from '../backend/src/index';
import { hostSessions, exportSession, importSession } from '../backend/src/index';
import type { SessionRecord } from '../backend/src/index';

const roots: string[] = [];

async function ws(files: Record<string, string> = {}): Promise<string> {
  const root = await makeWorkspace(files);
  roots.push(root);
  return root;
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await cleanup(root);
  }
});

const FIXED = '2026-11-28T00:00:00.000Z';

function recordWith(tasks: string[]): SessionRecord {
  let record = createSession(FIXED);
  tasks.forEach((task, index) => {
    record = appendTurn(
      record,
      makeTurnRecord(index + 1, task, 'completed', 2, `完成 ${index + 1}`, FIXED),
      FIXED,
    );
  });
  return record;
}

/** 用同一套 session-store 落盘，保证夹具与生产写入语义一致。 */
async function seed(root: string, name: string, tasks: string[] = ['任务一']): Promise<string> {
  const filePath = path.join(root, DEFAULT_SESSIONS_DIR, `${name}.json`);
  await writeSessionFile(filePath, recordWith(tasks));
  return filePath;
}

function expectSessionError(error: unknown, code: string): boolean {
  return (
    error instanceof SessionRequestError &&
    error.code === code &&
    typeof error.message === 'string' &&
    !error.message.includes(DEFAULT_SESSIONS_DIR + '/') // 文案不回显真实路径
  );
}

describe('会话文件 API · list', () => {
  it('列出摘要：名字、轮数、最近任务与状态，不含路径', async () => {
    const root = await ws();
    await seed(root, 'alpha', ['读文件', '改文件']);
    await seed(root, 'beta', ['只读']);

    const list = await hostSessions.listSessions(root);
    expect(list.map((item) => item.name)).toEqual(['alpha', 'beta']);

    const alpha = list[0];
    expect(alpha.turnCount).toBe(2);
    expect(alpha.lastTask).toBe('改文件');
    expect(alpha.lastStatus).toBe('completed');
    expect(alpha.createdAt).toBe(FIXED);
    expect(alpha.error).toBeUndefined();
    // 响应里不能出现绝对路径或目录名
    expect(JSON.stringify(list)).not.toContain(root);
    expect(JSON.stringify(list)).not.toContain(DEFAULT_SESSIONS_DIR + '/');
  });

  it('目录不存在返回空数组（首次使用是正常状态）', async () => {
    const root = await ws();
    expect(await hostSessions.listSessions(root)).toEqual([]);
  });

  it('单个坏文件带 error 继续，不让整个列表失败', async () => {
    const root = await ws();
    await seed(root, 'good', ['正常']);
    await fs.writeFile(path.join(root, DEFAULT_SESSIONS_DIR, 'broken.json'), '{ not json', 'utf8');

    const list = await hostSessions.listSessions(root);
    expect(list.map((item) => item.name)).toEqual(['broken', 'good']);
    const broken = list.find((item) => item.name === 'broken');
    expect(broken?.error).toBeTruthy();
    expect(broken?.turnCount).toBe(0);
  });

  it('自定义会话目录可用，越界目录被拒绝', async () => {
    const root = await ws();
    await writeSessionFile(path.join(root, 'custom', 'x.json'), recordWith(['自定义']));

    const list = await hostSessions.listSessions(root, 'custom');
    expect(list.map((item) => item.name)).toEqual(['x']);

    await expect(hostSessions.listSessions(root, '../outside')).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof SessionRequestError && error.code === 'SESSIONS_DIR_OUTSIDE_WORKSPACE',
    );
  });
});

describe('会话文件 API · read', () => {
  it('读回与写出的记录深度相等', async () => {
    const root = await ws();
    await seed(root, 'alpha', ['读文件', '改文件']);

    const record = await hostSessions.readSession(root, 'alpha');
    expect(record).toEqual(recordWith(['读文件', '改文件']));
    expect(record.version).toBe(SESSION_VERSION);
    expect(record.turns.map((turn) => turn.index)).toEqual([1, 2]);
  });

  it('不存在 → SESSION_NOT_FOUND；名字非法 → INVALID_SESSION_NAME', async () => {
    const root = await ws();
    await expect(hostSessions.readSession(root, 'missing')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'SESSION_NOT_FOUND'),
    );
    await expect(hostSessions.readSession(root, '../escape')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION_NAME'),
    );
    await expect(hostSessions.readSession(root, '')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION_NAME'),
    );
  });

  it('坏 JSON → INVALID_SESSION，且文案说明原因', async () => {
    const root = await ws();
    await fs.mkdir(path.join(root, DEFAULT_SESSIONS_DIR), { recursive: true });
    await fs.writeFile(path.join(root, DEFAULT_SESSIONS_DIR, 'broken.json'), '{ not json', 'utf8');

    await expect(hostSessions.readSession(root, 'broken')).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof SessionRequestError &&
        error.code === 'INVALID_SESSION' &&
        error.message.includes('合法')
      );
    });
  });
});

describe('会话文件 API · delete', () => {
  it('删除单个会话，其余不受影响', async () => {
    const root = await ws();
    await seed(root, 'alpha');
    await seed(root, 'beta');

    expect(await hostSessions.deleteSession(root, 'alpha')).toBe('alpha');
    expect((await hostSessions.listSessions(root)).map((item) => item.name)).toEqual(['beta']);
  });

  it('解析不通过的坏文件拒绝删除（解析通过才删）', async () => {
    const root = await ws();
    const brokenPath = path.join(root, DEFAULT_SESSIONS_DIR, 'broken.json');
    await fs.mkdir(path.dirname(brokenPath), { recursive: true });
    await fs.writeFile(brokenPath, '{ not json', 'utf8');

    await expect(hostSessions.deleteSession(root, 'broken')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION'),
    );
    // 文件仍在
    expect(await fs.readFile(brokenPath, 'utf8')).toBe('{ not json');
  });

  it('删除不存在的会话 → SESSION_NOT_FOUND', async () => {
    const root = await ws();
    await expect(hostSessions.deleteSession(root, 'missing')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'SESSION_NOT_FOUND'),
    );
  });
});

describe('会话文件 API · export', () => {
  it('导出的 JSON 与本机文件逐字一致，可被 parseSession 读回', async () => {
    const root = await ws();
    const filePath = await seed(root, 'alpha', ['读文件', '改文件']);

    const result = await exportSession(root, 'alpha');
    const onDisk = await fs.readFile(filePath, 'utf8');

    expect(result.name).toBe('alpha');
    expect(result.json).toBe(onDisk);
    expect(result.bytes).toBe(Buffer.byteLength(onDisk, 'utf8'));
    expect(parseSession(result.json)).toEqual(recordWith(['读文件', '改文件']));
    // 导出是纯文本，不带路径也不带目录
    expect(result.json).not.toContain(root);
  });

  it('导出不存在的会话 → SESSION_NOT_FOUND；坏文件 → INVALID_SESSION', async () => {
    const root = await ws();
    await expect(exportSession(root, 'missing')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'SESSION_NOT_FOUND'),
    );

    await fs.mkdir(path.join(root, DEFAULT_SESSIONS_DIR), { recursive: true });
    await fs.writeFile(path.join(root, DEFAULT_SESSIONS_DIR, 'broken.json'), '{ not json', 'utf8');
    await expect(exportSession(root, 'broken')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION'),
    );
  });
});

describe('会话文件 API · import', () => {
  it('校验后原子写入：导入的会话可立刻被 read / list 看到', async () => {
    const root = await ws();
    const json = `${JSON.stringify(recordWith(['导入的任务']), null, 2)}\n`;

    const result = await importSession(root, 'imported', json);
    expect(result).toEqual({
      name: 'imported',
      turnCount: 1,
      overwritten: false,
      createdAt: FIXED,
      updatedAt: FIXED,
    });

    const readBack = await hostSessions.readSession(root, 'imported');
    expect(readBack.turns.map((turn) => turn.task)).toEqual(['导入的任务']);
    expect((await hostSessions.listSessions(root)).map((item) => item.name)).toEqual(['imported']);
  });

  it('坏 JSON 不写入，已有文件原样保留', async () => {
    const root = await ws();
    const filePath = await seed(root, 'alpha', ['原有任务']);
    const before = await fs.readFile(filePath, 'utf8');

    await expect(importSession(root, 'alpha', '{ not json', { overwrite: true })).rejects.toSatisfy(
      (error: unknown) => expectSessionError(error, 'INVALID_SESSION'),
    );
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);

    // 目标不存在时，坏数据同样不落盘
    await expect(importSession(root, 'new-one', '{ not json')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION'),
    );
    await expect(fs.access(path.join(root, DEFAULT_SESSIONS_DIR, 'new-one.json'))).rejects.toThrow();
  });

  it('默认不覆盖已有会话；overwrite: true 才覆盖', async () => {
    const root = await ws();
    await seed(root, 'alpha', ['旧任务']);
    const json = `${JSON.stringify(recordWith(['新任务']), null, 2)}\n`;

    await expect(importSession(root, 'alpha', json)).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'SESSION_EXISTS'),
    );
    expect((await hostSessions.readSession(root, 'alpha')).turns[0].task).toBe('旧任务');

    const replaced = await importSession(root, 'alpha', json, { overwrite: true });
    expect(replaced.overwritten).toBe(true);
    expect((await hostSessions.readSession(root, 'alpha')).turns[0].task).toBe('新任务');
  });

  it('名字非法、空内容、越界目录都被拒绝，且不写文件', async () => {
    const root = await ws();
    const json = `${JSON.stringify(recordWith(['x']), null, 2)}\n`;

    await expect(importSession(root, '../escape', json)).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION_NAME'),
    );
    await expect(importSession(root, 'a/b', json)).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION_NAME'),
    );
    await expect(importSession(root, 'ok', '   ')).rejects.toSatisfy((error: unknown) =>
      expectSessionError(error, 'INVALID_SESSION'),
    );
    await expect(importSession(root, 'ok', json, { dir: '../outside' })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof SessionRequestError && error.code === 'SESSIONS_DIR_OUTSIDE_WORKSPACE',
    );
    await expect(fs.access(path.join(root, DEFAULT_SESSIONS_DIR, 'ok.json'))).rejects.toThrow();
  });

  it('导出再导入可完成整轮往返', async () => {
    const root = await ws();
    await seed(root, 'alpha', ['往返一', '往返二']);

    const backup = await exportSession(root, 'alpha');
    const imported = await importSession(root, 'alpha-copy', backup.json);

    expect(imported.turnCount).toBe(2);
    const original = await hostSessions.readSession(root, 'alpha');
    const copy = await hostSessions.readSession(root, 'alpha-copy');
    expect(copy).toEqual(original);
  });
});

describe('会话文件 API · 边界', () => {
  it('hostSessions 暴露五个能力与常量', () => {
    expect(Object.keys(hostSessions).sort()).toEqual([
      'DEFAULT_SESSIONS_DIR',
      'SESSION_NAME_PATTERN',
      'deleteSession',
      'exportSession',
      'importSession',
      'listSessions',
      'readSession',
    ]);
    expect(hostSessions.SESSION_NAME_PATTERN).toBe(SESSION_NAME_PATTERN);
    expect(hostSessions.DEFAULT_SESSIONS_DIR).toBe('.sessions');
    expect(SESSION_NAME_PATTERN.test('trae-session_1')).toBe(true);
    expect(SESSION_NAME_PATTERN.test('.hidden')).toBe(false);
  });

  it('只操作 .sessions 目录，不碰工作区其它文件', async () => {
    const root = await ws({ 'app.js': 'console.log(1);\n' });
    await seed(root, 'alpha');

    await hostSessions.deleteSession(root, 'alpha');
    // 工作区其它文件仍在
    expect(await fs.readFile(path.join(root, 'app.js'), 'utf8')).toBe('console.log(1);\n');
  });

  it('与 Web /api/sessions 对同一份文件给出一致结果', async () => {
    const root = await ws();
    await seed(root, 'alpha', ['同一份文件']);

    const { listSessions: webList, readSession: webRead } = await import('../backend/src/web/sessions');
    const hostList = await hostSessions.listSessions(root);
    const webSummary = await webList(root);

    expect(hostList).toEqual(webSummary.map((item) => ({ ...item })));
    expect(await hostSessions.readSession(root, 'alpha')).toEqual(await webRead(root, 'alpha'));
  });
});
