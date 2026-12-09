import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { loadDatabaseSettings, ConfigError } from '../src/config.ts';
import { migrationSteps, runSteps, type MigrationStep } from '../src/db/migrate.ts';
import { serverQueueBehavior, startServerQueue } from '../src/db/queue.ts';
import { Secret } from '../src/secret.ts';

// Заглушка pg-boss: запоминает настройки, с которыми сервер её создал. В базу не ходит.
const bossOptions: Record<string, unknown>[] = vi.hoisted(() => []);
vi.mock('pg-boss', () => ({
  PgBoss: class {
    constructor(options: Record<string, unknown>) {
      bossOptions.push(options);
    }
    on() {}
    async start() {}
    async createQueue() {}
    async stop() {}
  },
}));

// tester, TASK-026: команда migrate.
// Шаги по порядку, сбой шага останавливает следующие, без MIGRATION_DATABASE_URL понятная
// ошибка, сервер приложения миграций при запуске не выполняет.
// Настоящего PostgreSQL на машине нет: точка входа запускается отдельным процессом с адресом
// на закрытый локальный порт 127.0.0.1:1 (соединение не установится, в сеть запросов нет).

const entryFile = fileURLToPath(new URL('../src/db/run-migrate.ts', import.meta.url));
const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const PROCESS_LIMIT = 60_000;
const OWNER_PASSWORD = 'owner-pass-026';

type ProcessResult = { code: number | null; stdout: string; stderr: string };

function runEntry(env: Record<string, string>): Promise<ProcessResult> {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...env };
  for (const name of ['MIGRATION_DATABASE_URL', 'DATABASE_URL']) {
    if (!(name in env)) {
      delete childEnv[name];
    }
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entryFile], { env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill(), PROCESS_LIMIT);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('tester-task-026: runSteps', () => {
  it('три шага: выполняются строго по очереди, следующий после завершения предыдущего', async () => {
    const events: string[] = [];
    const step = (name: string): MigrationStep => ({
      name,
      run: async () => {
        events.push(`${name}: начало`);
        await new Promise((resolve) => setImmediate(resolve));
        events.push(`${name}: конец`);
      },
    });

    await runSteps([step('A'), step('B'), step('C')], vi.fn());

    expect(events).toEqual([
      'A: начало',
      'A: конец',
      'B: начало',
      'B: конец',
      'C: начало',
      'C: конец',
    ]);
  });

  it('сбой второго из трёх: третий не выполняется, о нём не пишется', async () => {
    const third = vi.fn(async () => {});
    const lines: string[] = [];
    const failure = new Error('pg-boss migrate завершилась с кодом 1');

    await expect(
      runSteps(
        [
          { name: 'первый', run: async () => {} },
          { name: 'второй', run: () => Promise.reject(failure) },
          { name: 'третий', run: third },
        ],
        (line) => lines.push(line),
      ),
    ).rejects.toBe(failure);

    expect(third).not.toHaveBeenCalled();
    expect(lines).toEqual(['Шаг 1 из 3: первый', 'Шаг 2 из 3: второй']);
  });

  it('шаг бросил синхронно: следующие не выполняются', async () => {
    const after = vi.fn(async () => {});

    await expect(
      runSteps(
        [
          {
            name: 'первый',
            run: () => {
              throw new Error('сразу');
            },
          },
          { name: 'второй', run: after },
        ],
        vi.fn(),
      ),
    ).rejects.toThrow('сразу');
    expect(after).not.toHaveBeenCalled();
  });

  it('пустой список шагов: ничего не печатается, без ошибки', async () => {
    const print = vi.fn();

    await runSteps([], print);

    expect(print).not.toHaveBeenCalled();
  });

  it('права на очередь выдаются последними, после схемы очереди', () => {
    const names = migrationSteps({
      host: 'db',
      port: 5432,
      user: 'saas_owner',
      database: 'saas',
      password: new Secret('x'),
    }).map((step) => step.name);

    expect(names).toHaveLength(3);
    expect(names.findIndex((name) => name.includes('Drizzle'))).toBe(0);
    expect(names.findIndex((name) => name.includes('pg-boss'))).toBe(1);
    expect(names.findIndex((name) => name.includes('queue-grants'))).toBe(2);
  });
});

describe('tester-task-026: адрес владельца базы', () => {
  it('без MIGRATION_DATABASE_URL: понятная ошибка с именем переменной', () => {
    expect(() => loadDatabaseSettings({}, 'MIGRATION_DATABASE_URL')).toThrow(ConfigError);
    expect(() => loadDatabaseSettings({}, 'MIGRATION_DATABASE_URL')).toThrow(
      /MIGRATION_DATABASE_URL: не задана/,
    );
  });

  it('DATABASE_URL задан, MIGRATION_DATABASE_URL нет: адрес приложения не подставляется', () => {
    expect(() =>
      loadDatabaseSettings(
        { DATABASE_URL: 'postgres://saas_app:pw@db:5432/saas' },
        'MIGRATION_DATABASE_URL',
      ),
    ).toThrow(/MIGRATION_DATABASE_URL/);
  });

  it('пустое значение: как не задано', () => {
    expect(() =>
      loadDatabaseSettings({ MIGRATION_DATABASE_URL: '' }, 'MIGRATION_DATABASE_URL'),
    ).toThrow(/не задана/);
  });

  it('неверный адрес: ошибка без значения (в нём пароль)', () => {
    const value = `mysql://saas_owner:${OWNER_PASSWORD}@db/saas`;
    let message = '';
    try {
      loadDatabaseSettings({ MIGRATION_DATABASE_URL: value }, 'MIGRATION_DATABASE_URL');
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }

    expect(message).toContain('MIGRATION_DATABASE_URL');
    expect(message).not.toContain(OWNER_PASSWORD);
  });
});

describe.concurrent('tester-task-026: run-migrate.ts отдельным процессом', () => {
  it(
    'без MIGRATION_DATABASE_URL: код 2, понятная ошибка, ни один шаг не начат',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry({ DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:1/saas' });

      expect(result.code).toBe(2);
      expect(result.stderr).toContain('MIGRATION_DATABASE_URL');
      expect(result.stdout).not.toMatch(/Шаг/);
    },
  );

  it(
    'неверный MIGRATION_DATABASE_URL: код 2, пароль не напечатан',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry({
        MIGRATION_DATABASE_URL: `postgres://saas_owner:${OWNER_PASSWORD}@127.0.0.1:1/saas?sslmode=disable`,
      });

      expect(result.code).toBe(2);
      expect(result.stdout + result.stderr).not.toContain(OWNER_PASSWORD);
    },
  );

  it(
    'база недоступна: сбой на шаге 1, шаги 2 и 3 не начаты, код 1, пароль не напечатан',
    { timeout: PROCESS_LIMIT + 15_000 },
    async () => {
      const result = await runEntry({
        MIGRATION_DATABASE_URL: `postgres://saas_owner:${OWNER_PASSWORD}@127.0.0.1:1/saas`,
      });

      expect(result.code).toBe(1);
      expect(result.stdout).toMatch(/Шаг 1 из 3/);
      expect(result.stdout).not.toMatch(/Шаг 2 из 3/);
      expect(result.stdout).not.toMatch(/Готово/);
      expect(result.stderr).toMatch(/база не обновлена до конца/);
      expect(result.stdout + result.stderr).not.toContain(OWNER_PASSWORD);
    },
  );
});

describe('tester-task-026: сервер приложения миграций не выполняет', () => {
  it('настройки очереди сервера: без миграций, без создания схемы, без перестройки индексов', () => {
    expect(serverQueueBehavior.migrate).toBe(false);
    expect(serverQueueBehavior.createSchema).toBe(false);
    expect(serverQueueBehavior.reindex).toBe(false);
  });

  it('startServerQueue запускает pg-boss без миграций и без пароля строкой в настройках', async () => {
    const boss = await startServerQueue(
      {
        host: 'db',
        port: 5432,
        user: 'saas_app',
        database: 'saas',
        password: new Secret('app-pw'),
      },
      vi.fn(),
    );
    await boss.stop();

    expect(bossOptions).toHaveLength(1);
    const options = bossOptions[0] ?? {};
    expect(options['migrate']).toBe(false);
    expect(options['createSchema']).toBe(false);
    expect(options['user']).toBe('saas_app');
    expect(typeof options['password']).toBe('function');
    expect(JSON.stringify(options)).not.toContain('app-pw');
  });

  it('server.ts не подключает команду migrate и мигратор Drizzle', () => {
    const source = readFileSync(serverFile, 'utf8');

    expect(source).not.toMatch(/db\/migrate(\.ts)?['"]/);
    expect(source).not.toMatch(/run-migrate/);
    expect(source).not.toMatch(/migrator/);
  });

  it('у службы app в compose нет MIGRATION_DATABASE_URL, у migrate он есть', () => {
    const compose = readFileSync(
      fileURLToPath(new URL('../../../docker-compose.prod.yml', import.meta.url)),
      'utf8',
    );
    const appSection = compose.slice(compose.indexOf('\n  app:'), compose.indexOf('\n  proxy:'));
    const migrateSection = compose.slice(
      compose.indexOf('\n  migrate:'),
      compose.indexOf('\n  app:'),
    );

    expect(appSection).not.toContain('MIGRATION_DATABASE_URL');
    expect(appSection).not.toContain('saas_owner');
    expect(migrateSection).toContain('MIGRATION_DATABASE_URL');
    expect(migrateSection).toContain('run-migrate.ts');
  });
});
