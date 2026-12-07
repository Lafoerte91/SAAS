import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { verifyPassword } from '../src/modules/auth/password.ts';

// TASK-020 (рекомендация reviewer TASK-019, Л-3 docs/security/TASK-019.md): фиктивный хеш
// для входа с несуществующей почтой считается при сборке приложения, а не при первом входе.
// Иначе первый такой вход после запуска заметно дольше и выдаёт, что почты нет.

// Обёртка над настоящим hash: считает вызовы, сам хеш остаётся настоящим.
const hashCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('@node-rs/argon2', async (importOriginal) => {
  const original = await importOriginal<typeof import('@node-rs/argon2')>();
  return {
    ...original,
    hash: (...args: Parameters<typeof original.hash>) => {
      hashCalls.count += 1;
      return original.hash(...args);
    },
  };
});

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
});

describe('фиктивный хеш пароля', () => {
  it('считается при сборке приложения с маршрутами входа, при входе заново не считается', async () => {
    expect(hashCalls.count).toBe(0);

    const origin = 'https://cabinet.example.test';
    app = buildApp({
      cabinet: { url: origin, origins: [origin], serviceName: 'С', mailer: new MemoryMailer() },
    });
    // ready: то же, что делает listen при запуске сервера (подключает маршруты /api).
    await app.ready();
    expect(hashCalls.count).toBe(1);

    expect(await verifyPassword(undefined, 'любой-пароль')).toBe(false);
    expect(await verifyPassword(undefined, 'другой-пароль')).toBe(false);
    expect(hashCalls.count).toBe(1);
  });
});
