import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/db.ts';
import { clearUsers } from '../src/users.ts';

beforeEach(async () => {
  await clearUsers();
});

describe('таблица users', () => {
  it('в таблице есть нужные колонки', async () => {
    const result = await db.query<{ column_name: string }>(
      `select column_name from information_schema.columns
       where table_name = 'users' order by column_name`,
    );
    expect(result.rows.map((row) => row.column_name)).toEqual([
      'created_at',
      'email',
      'id',
      'password_hash',
    ]);
  });

  it('база сама не пускает две одинаковые почты, что бы ни делал код', async () => {
    await db.query("insert into users (email, password_hash) values ('a@example.test', 'h1')");
    await expect(
      db.query("insert into users (email, password_hash) values ('a@example.test', 'h2')"),
    ).rejects.toThrow(/unique|duplicate/i);
  });

  it('почта обязательна: пустое значение база отклоняет', async () => {
    await expect(
      db.query("insert into users (email, password_hash) values (null, 'h')"),
    ).rejects.toThrow(/null/i);
  });

  it('время регистрации ставит база', async () => {
    await db.query("insert into users (email, password_hash) values ('a@example.test', 'h')");
    const result = await db.query<{ created_at: Date }>('select created_at from users');
    const age = Date.now() - new Date(result.rows[0]?.created_at ?? 0).getTime();
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60_000);
  });
});
