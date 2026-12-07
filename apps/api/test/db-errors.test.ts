import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DatabaseError, users, withAccount, withoutAccount } from '../src/db/index.ts';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.ts';
import { InvalidIdError } from '../src/ids.ts';
import { listAccountsOfUser } from '../src/modules/accounts/accounts.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// Н-2 (docs/security/TASK-014.md): ошибка запроса не уносит наружу значения параметров
// и подробности PostgreSQL (detail). withAccount и withoutAccount отдают только свою
// DatabaseError: код SQLSTATE, имя ограничения, имя таблицы и постоянный текст.

const takenEmail = 'secret-person@example.test';
const secretHash = 'SECRET-HASH-ARGON2-VALUE';

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (rejected: unknown) => rejected,
  );
}

// Всё, что можно узнать из ошибки: текст, JSON, вид в консоли со скрытыми полями.
function everythingIn(error: unknown): string {
  return [
    String(error),
    JSON.stringify(error),
    inspect(error, { showHidden: true, depth: 5 }),
  ].join('\n');
}

// Повтор почты: вставка падает на уникальном индексе, PostgreSQL пишет почту в detail.
function insertDuplicateUser() {
  return withoutAccount((tx) =>
    tx.insert(users).values({ email: takenEmail.toUpperCase(), passwordHash: secretHash }),
  );
}

describe('ошибки базы без параметров и подробностей (Н-2)', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    await database.db.insert(users).values({ email: takenEmail, passwordHash: 'H' });
  });

  afterAll(async () => {
    await database.close();
  });

  it('нарушение уникальности: DatabaseError с кодом, ограничением и таблицей', async () => {
    const error = await rejectionOf(insertDuplicateUser());

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({
      name: 'DatabaseError',
      message: 'ошибка базы данных',
      code: '23505',
      constraint: 'users_email_unique',
      table: 'users',
    });
  });

  it('в ошибке нет значений параметров, detail, текста запроса и исходной ошибки', async () => {
    const error = await rejectionOf(insertDuplicateUser());
    const text = everythingIn(error);

    expect(text).not.toContain('secret-person');
    expect(text).not.toContain('SECRET-PERSON');
    expect(text).not.toContain(secretHash);
    expect(text).not.toMatch(/Key \(|already exists|insert into|params/i);
    expect(error).not.toHaveProperty('cause');
    expect(Object.keys(error ?? {}).sort()).toEqual(['code', 'constraint', 'name', 'table']);
  });

  // TASK-019: listAccountsOfUser проверяет номер до базы (требование 11 docs/security/TASK-014.md),
  // поэтому путь «база отвергла строку» проверяется прямым запросом, а функция модуля отдельно.
  it('неверная строка вместо номера пользователя в запросе: 22P02 без самой строки', async () => {
    const error = await rejectionOf(
      withoutAccount((tx) =>
        tx.select({ id: users.id }).from(users).where(eq(users.id, 'not-a-uuid-secret-value')),
      ),
    );

    expect(error).toBeInstanceOf(DatabaseError);
    expect(error).toMatchObject({ code: '22P02' });
    expect(everythingIn(error)).not.toContain('secret-value');
  });

  it('listAccountsOfUser с неверной строкой: InvalidIdError до базы, без самой строки', async () => {
    const error = await rejectionOf(listAccountsOfUser('not-a-uuid-secret-value'));

    expect(error).toBeInstanceOf(InvalidIdError);
    expect(everythingIn(error)).not.toContain('secret-value');
  });

  it('ошибка в withAccount тоже приходит DatabaseError', async () => {
    const error = await rejectionOf(
      withAccount('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', (tx) =>
        tx.insert(users).values({ email: takenEmail, passwordHash: secretHash }),
      ),
    );

    expect(error).toBeInstanceOf(DatabaseError);
    expect(everythingIn(error)).not.toContain(secretHash);
  });

  it('ошибка, брошенная самой работой, проходит как есть', async () => {
    class BusinessError extends Error {}
    const thrown = new BusinessError('правило предметной области');

    const error = await rejectionOf(
      withoutAccount(async () => {
        throw thrown;
      }),
    );

    expect(error).toBe(thrown);
  });

  describe('журнал и ответ сервера', () => {
    let app: FastifyInstance | undefined;

    afterEach(async () => {
      await app?.close();
    });

    it('упавшая вставка с почтой и хешем не оставляет их ни в журнале, ни в ответе', async () => {
      const logs = captureLogs();
      app = buildApp({ logLevel: 'info', logStream: logs.stream });
      app.post('/register-probe', async () => {
        await insertDuplicateUser();
        return { ok: true };
      });

      const response = await app.inject({ method: 'POST', url: '/register-probe' });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: 'internal_error' });
      // Ошибка записана: по коду и ограничению её можно разобрать.
      expect(logs.text()).toContain('23505');
      expect(logs.text()).toContain('users_email_unique');
      for (const leaked of ['secret-person', 'SECRET-PERSON', secretHash, 'Key (']) {
        expect(logs.text()).not.toContain(leaked);
        expect(response.body).not.toContain(leaked);
      }
    });
  });
});
