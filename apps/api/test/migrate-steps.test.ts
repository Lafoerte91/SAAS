import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  migrationSteps,
  pgBossCliFile,
  pgBossEnvironment,
  productMigrationsFolder,
  queueGrantsFile,
  runSteps,
} from '../src/db/migrate.ts';
import { Secret } from '../src/secret.ts';

// TASK-026: команда migrate (npm run migrate --workspace @saas/api) от роли saas_owner:
// 1) миграции продукта (Drizzle), 2) схема очереди (`pg-boss migrate`), 3) права saas_app
// на очередь (queue-grants.sql). Порядок важен: права выдаются на уже созданные таблицы.
// Сами шаги идут в настоящий PostgreSQL, здесь проверяются порядок, остановка на сбое,
// пути к файлам и переменные для pg-boss (запуск: часть Б задачи).

const owner = {
  host: 'db',
  port: 5432,
  user: 'saas_owner',
  database: 'saas',
  password: new Secret('owner-secret'),
};

describe('runSteps', () => {
  it('выполняет шаги по порядку и пишет, какой идёт', async () => {
    const order: string[] = [];
    const print = vi.fn();

    await runSteps(
      [
        { name: 'первый', run: async () => void order.push('1') },
        { name: 'второй', run: async () => void order.push('2') },
      ],
      print,
    );

    expect(order).toEqual(['1', '2']);
    expect(print.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining('первый'),
      expect.stringContaining('второй'),
    ]);
  });

  it('сбой шага: следующие не выполняются, ошибка уходит дальше', async () => {
    const after = vi.fn();
    const failure = new Error('база недоступна');

    await expect(
      runSteps(
        [
          { name: 'первый', run: () => Promise.reject(failure) },
          { name: 'второй', run: after },
        ],
        vi.fn(),
      ),
    ).rejects.toBe(failure);
    expect(after).not.toHaveBeenCalled();
  });
});

describe('шаги migrate', () => {
  it('порядок: продукт, схема очереди, права на очередь', () => {
    expect(migrationSteps(owner).map((step) => step.name)).toEqual([
      'миграции продукта (Drizzle)',
      'схема очереди (pg-boss migrate)',
      'права saas_app на очередь (queue-grants.sql)',
    ]);
  });

  it('файлы на месте: папка миграций, права очереди, команда pg-boss', () => {
    expect(existsSync(productMigrationsFolder)).toBe(true);
    expect(existsSync(queueGrantsFile)).toBe(true);
    expect(existsSync(pgBossCliFile)).toBe(true);
  });

  it('pg-boss получает подключение переменными окружения, не аргументами', () => {
    const env = pgBossEnvironment(owner, { PATH: '/usr/bin', DATABASE_URL: 'чужое' });

    expect(env).toEqual({
      PATH: '/usr/bin',
      PGBOSS_HOST: 'db',
      PGBOSS_PORT: '5432',
      PGBOSS_USER: 'saas_owner',
      PGBOSS_DATABASE: 'saas',
      PGBOSS_PASSWORD: 'owner-secret',
      PGBOSS_SCHEMA: 'pgboss',
    });
  });
});
