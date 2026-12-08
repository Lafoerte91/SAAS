import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { memberships, userAccounts, users, withoutAccount } from '../../src/db/index.ts';
import { createAccountWithOwner } from '../../src/modules/accounts/accounts.ts';
import { MemoryMailer } from '../../src/modules/auth/mailer.ts';
import { insertSession } from '../../src/modules/auth/sessions.ts';
import type { BotsRuntime } from '../../src/modules/bots/runtime.ts';
import type { LogStream } from '../../src/logger.ts';
import type { ProductTestDatabase } from './product-database.ts';

// Приложение и люди для тестов ботов (TASK-024).

export const CABINET = 'https://cabinet.example.test';

export function botsApp(
  bots: BotsRuntime | undefined,
  log?: { stream: LogStream },
): FastifyInstance {
  return buildApp({
    ...(log === undefined ? {} : { logLevel: 'info', logStream: log.stream }),
    cabinet: {
      url: CABINET,
      origins: [CABINET],
      serviceName: 'Тест',
      mailer: new MemoryMailer(),
      ...(bots === undefined ? {} : { bots }),
    },
  });
}

export type Person = { cookie: string; userId: string; accountId: string };

let counter = 0;

async function newUser(database: ProductTestDatabase): Promise<string> {
  counter += 1;
  const [user] = await database.db
    .insert(users)
    .values({
      email: `bots${counter}-${Date.now()}@example.test`,
      passwordHash: 'HASH',
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  return user?.id ?? '';
}

// Владелец своего аккаунта с сессией.
export async function newOwner(database: ProductTestDatabase): Promise<Person> {
  const userId = await newUser(database);
  const accountId = await createAccountWithOwner({ ownerUserId: userId, name: 'Аккаунт' });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, accountId));
  return { cookie: `__Host-session=${sessionId}`, userId, accountId };
}

// Сотрудник (member) в аккаунте владельца.
export async function newMemberOf(database: ProductTestDatabase, owner: Person): Promise<Person> {
  const userId = await newUser(database);
  await database.db
    .insert(memberships)
    .values({ accountId: owner.accountId, userId, role: 'member' });
  await database.db.insert(userAccounts).values({ userId, accountId: owner.accountId });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, owner.accountId));
  return { cookie: `__Host-session=${sessionId}`, userId, accountId: owner.accountId };
}

export function cabinetCall(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  person: Person,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { cookie: person.cookie };
  if (method !== 'GET') {
    headers['origin'] = CABINET;
  }
  return app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}
