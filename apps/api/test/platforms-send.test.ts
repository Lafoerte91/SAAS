import { describe, expect, it } from 'vitest';
import { PlatformError } from '../src/modules/platforms/platform.ts';
import { sendTextWithRetry } from '../src/modules/platforms/send.ts';
import { FakeTelegram } from './helpers/fake-platform.ts';

// TASK-024: отправка с повтором после 429 (ТЗ 10).

const TOKEN = '1:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const rateLimited = (seconds: number) =>
  new PlatformError('rate_limited', { retryAfterSeconds: seconds });

describe('sendTextWithRetry', () => {
  it('429 дважды: ждёт retry_after каждый раз, третья попытка проходит', async () => {
    const telegram = new FakeTelegram();
    telegram.failures.sendText = [rateLimited(3), rateLimited(5)];
    const sleeps: number[] = [];

    await sendTextWithRetry(telegram, TOKEN, '1', 'текст', async (ms) => {
      sleeps.push(ms);
    });

    expect(sleeps).toEqual([3000, 5000]);
    expect(telegram.calls).toHaveLength(3);
  });

  it('429 три раза: после третьей попытки ошибка, больше не ждёт', async () => {
    const telegram = new FakeTelegram();
    telegram.failures.sendText = [rateLimited(1), rateLimited(1), rateLimited(1)];

    await expect(sendTextWithRetry(telegram, TOKEN, '1', 'x', async () => {})).rejects.toThrow(
      PlatformError,
    );
    expect(telegram.calls).toHaveLength(3);
  });

  it('просят ждать дольше минуты: не ждёт, ошибка сразу', async () => {
    const telegram = new FakeTelegram();
    telegram.failures.sendText = [rateLimited(61)];
    const sleeps: number[] = [];

    await expect(
      sendTextWithRetry(telegram, TOKEN, '1', 'x', async (ms) => {
        sleeps.push(ms);
      }),
    ).rejects.toThrow(PlatformError);
    expect(sleeps).toEqual([]);
  });

  it('другая ошибка (401): без повтора', async () => {
    const telegram = new FakeTelegram();
    telegram.failures.sendText = [new PlatformError('unauthorized')];

    await expect(sendTextWithRetry(telegram, TOKEN, '1', 'x', async () => {})).rejects.toThrow(
      PlatformError,
    );
    expect(telegram.calls).toHaveLength(1);
  });
});
