import { db } from './db.ts';

export type User = { id: number; email: string; passwordHash: string };

type UserRow = { id: number; email: string; password_hash: string };

function toUser(row: UserRow): User {
  return { id: row.id, email: row.email, passwordHash: row.password_hash };
}

export async function addUserIfEmailFree(
  email: string,
  passwordHash: string,
): Promise<number | undefined> {
  const result = await db.query<UserRow>(
    'insert into users(email, password_hash) values($1, $2) on conflict do nothing returning id',
    [email, passwordHash],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : row.id;
}

export async function findUserByEmail(email: string): Promise<User | undefined> {
  const result = await db.query<UserRow>(
    'select id, email, password_hash from users where email = $1',
    [email],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toUser(row);
}

export async function findUserById(id: number): Promise<User | undefined> {
  const result = await db.query<UserRow>(
    'select id, email, password_hash from users where id = $1',
    [id],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toUser(row);
}

export async function countUsers(): Promise<number> {
  const result = await db.query<{ count: number }>('select count(*)::int as count from users');
  return result.rows[0]?.count ?? 0;
}

// Только для тестов: очистить таблицу и начать нумерацию с 1.
export async function clearUsers(): Promise<void> {
  await db.exec('truncate users restart identity cascade');
}
