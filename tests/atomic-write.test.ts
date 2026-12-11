import { describe, expect, it } from 'vitest';
import { renameWithRetry } from '../backend/src/workspace/atomic-write';

function errorWithCode(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe('renameWithRetry', () => {
  it('EPERM/EBUSY 时重试并在成功时返回', async () => {
    let attempts = 0;
    await renameWithRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw errorWithCode(attempts === 1 ? 'EPERM' : 'EBUSY');
        }
      },
      [0, 1, 1],
    );
    expect(attempts).toBe(3);
  });

  it('非瞬态错误立即抛出', async () => {
    let attempts = 0;
    await expect(
      renameWithRetry(
        async () => {
          attempts += 1;
          throw errorWithCode('ENOENT');
        },
        [0, 1, 1],
      ),
    ).rejects.toThrow('ENOENT');
    expect(attempts).toBe(1);
  });

  it('耗尽重试后抛出最后一次错误', async () => {
    let attempts = 0;
    await expect(
      renameWithRetry(
        async () => {
          attempts += 1;
          throw errorWithCode('EBUSY');
        },
        [0, 1, 1],
      ),
    ).rejects.toThrow('EBUSY');
    expect(attempts).toBe(3);
  });
});
