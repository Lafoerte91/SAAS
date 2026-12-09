import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBoss, fromPglite, getConstructionPlans } from 'pg-boss';
import { createQueue, serverQueueBehavior, type ServerQueue } from '../src/db/queue.ts';
import { CLEANUP_QUEUE, CLEANUP_SCHEDULE, PLATFORM_UPDATES_QUEUE } from '../src/queue.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-026 (security TASK-024, заметка 4): права роли приложения saas_app на схему очереди
// pgboss сужены до нужного. Проверка на деле: схему ставит владелец saas_owner (тот же SQL,
// что выполняет `pg-boss migrate` на пустой базе), права выдаёт queue-grants.sql, а потом
// pg-boss работает ролью saas_app с настройками сервера (serverQueueBehavior): ставит
// и выполняет задачи, ставит расписание, проходит обслуживание, расписание и потоки.
// Любой запрос без права дал бы ошибку «permission denied» в событии error или в вызове.
//
// PGlite: войти другой ролью нельзя, поэтому роль меняется командой SET ROLE на всё
// соединение (pg-boss в PGlite работает через одно соединение). На сервере приложение
// входит ролью saas_app само (LOGIN), SET ROLE там нет.

const grantsFile = fileURLToPath(new URL('../db-init/queue-grants.sql', import.meta.url));

let database: ProductTestDatabase;
let boss: PgBoss;
let queue: ServerQueue;
const backgroundErrors: unknown[] = [];

// Частые фоновые проходы: за секунды теста pg-boss проходит обслуживание, монитор,
// расписание и потоки по нескольку раз. Только интервалы, остальное как на сервере.
const fastPasses = {
  superviseIntervalSeconds: 1,
  monitorIntervalSeconds: 1,
  maintenanceIntervalSeconds: 1,
  queueCacheIntervalSeconds: 1,
  cronMonitorIntervalSeconds: 1,
  flowIntervalSeconds: 1,
  pollingIntervalSeconds: 0.5,
};

beforeAll(async () => {
  database = await createProductTestDatabase();
  const client = database.client;
  await client.exec('set role saas_owner');
  await client.exec(getConstructionPlans('pgboss'));
  await client.exec(readFileSync(grantsFile, 'utf8'));
  // Повторный запуск файла (обновление версии, повторный migrate) не ломается.
  await client.exec(readFileSync(grantsFile, 'utf8'));
  await client.exec('reset role');
  await client.exec('set role saas_app');

  boss = new PgBoss({
    backend: 'pglite',
    db: fromPglite(client),
    ...serverQueueBehavior,
    ...fastPasses,
  });
  boss.on('error', (error) => backgroundErrors.push(error));
  await boss.start();
  queue = await createQueue(boss);
}, 120_000);

afterAll(async () => {
  await boss?.stop({ timeout: 5_000 });
  await database?.client.exec('reset role');
  await database?.close();
});

// Подождать, пока фоновые циклы pg-boss пройдут хотя бы по разу (интервалы 1 с).
const waitForPasses = () => new Promise((resolve) => setTimeout(resolve, 4_000));

describe('pg-boss ролью saas_app с суженными правами', () => {
  it('ставит задачу, обработчик её выполняет', async () => {
    const done: unknown[] = [];
    await queue.work(PLATFORM_UPDATES_QUEUE, async (job) => {
      done.push(job.data);
    });

    await queue.send(PLATFORM_UPDATES_QUEUE, { updateId: '1' });

    await expect.poll(() => done, { timeout: 15_000 }).toEqual([{ updateId: '1' }]);
  });

  it('упавшая задача уходит на повтор, без ошибок прав', async () => {
    const name = 'grants-fail';
    await boss.createQueue(name, { retryLimit: 1, retryDelay: 0 });
    let attempts = 0;
    await boss.work(name, { pollingIntervalSeconds: 0.5 }, async () => {
      attempts += 1;
      throw new Error('сбой обработчика');
    });

    const id = await boss.send(name, {});

    await expect
      .poll(async () => (await boss.findJobs(name, { id: String(id) }))[0]?.state, {
        timeout: 15_000,
      })
      .toBe('failed');
    expect(attempts).toBe(2);
  });

  it('ставит расписание очистки (как сервер при запуске) и повторно его заменяет', async () => {
    await queue.schedule(CLEANUP_QUEUE, CLEANUP_SCHEDULE);
    await queue.schedule(CLEANUP_QUEUE, CLEANUP_SCHEDULE);

    const schedules = await boss.getSchedules(CLEANUP_QUEUE);
    expect(schedules.map((item) => item.cron)).toEqual([CLEANUP_SCHEDULE]);
  });

  it('расписание срабатывает: задача по расписанию поставлена ролью saas_app', async () => {
    const name = 'grants-tick';
    await boss.createQueue(name);
    // Каждую секунду: тест не ждёт начала минуты. Путь постановки тот же, что у cron очистки.
    await boss.schedule(name, '* * * * * *', {}, { precision: 'second' });

    await expect
      .poll(async () => (await boss.findJobs(name)).length, { timeout: 20_000 })
      .toBeGreaterThan(0);
  });

  it('обслуживание по требованию (supervise) проходит без ошибок прав', async () => {
    await boss.supervise();
  });

  it('фоновые циклы (обслуживание, монитор, расписание, потоки, учёт экземпляров) без ошибок', async () => {
    await waitForPasses();
    expect(backgroundErrors).toEqual([]);
  });
});

describe('права saas_app на схему pgboss', () => {
  async function tableGrants(): Promise<string[]> {
    const result = await database.client.query<{ grant: string }>(
      `select table_name || ':' || string_agg(privilege_type, ',' order by privilege_type) as grant
       from information_schema.role_table_grants
       where grantee = 'saas_app' and table_schema = 'pgboss'
       group by table_name order by table_name`,
    );
    return result.rows.map((row) => row.grant);
  }

  it('только перечисленные таблицы и действия', async () => {
    expect(await tableGrants()).toEqual(EXPECTED_TABLE_GRANTS);
  });

  it('функции: только job_now и create_queue', async () => {
    const result = await database.client.query<{ name: string }>(
      `select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'pgboss' and has_function_privilege('saas_app', p.oid, 'EXECUTE')
       order by p.proname`,
    );
    expect(result.rows.map((row) => row.name)).toEqual(['create_queue', 'job_now']);
  });

  it('создавать объекты в схеме нельзя; схема и таблицы принадлежат saas_owner', async () => {
    const result = await database.client.query<{ create: boolean; owners: string }>(
      `select has_schema_privilege('saas_app', 'pgboss', 'CREATE') as create,
              (select string_agg(distinct pg_get_userbyid(c.relowner), ',')
               from pg_class c join pg_namespace n on n.oid = c.relnamespace
               where n.nspname = 'pgboss') as owners`,
    );
    expect(result.rows[0]).toEqual({ create: false, owners: 'saas_owner' });
  });

  it('новые таблицы владельца в pgboss приложению закрыты (права по умолчанию сняты)', async () => {
    await database.client.exec('reset role; set role saas_owner');
    await database.client.exec('create table pgboss.grants_probe (id int)');
    await database.client.exec('reset role; set role saas_app');

    const result = await database.client.query<{ any: boolean }>(
      `select has_table_privilege('saas_app', 'pgboss.grants_probe', 'SELECT') as any`,
    );
    expect(result.rows[0]?.any).toBe(false);
  });
});

// Таблица и её действия (по алфавиту). Обоснование каждого права: queue-grants.sql.
const EXPECTED_TABLE_GRANTS: string[] = [
  'instance:DELETE,INSERT,SELECT,UPDATE',
  'job:INSERT,SELECT,UPDATE',
  'job_common:DELETE,INSERT,SELECT,UPDATE',
  'job_dependency:DELETE,SELECT',
  'queue:INSERT,SELECT,UPDATE',
  'schedule:INSERT,SELECT,UPDATE',
  'version:SELECT,UPDATE',
];
