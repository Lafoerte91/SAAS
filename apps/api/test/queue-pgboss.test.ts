import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBoss, fromPglite } from 'pg-boss';
import { createTestDatabase, type TestDatabase } from './helpers/test-database.ts';
import { probeMigrationsFolder } from './db-probe/migrations-folder.ts';

// TASK-012: очередь pg-boss поверх PGlite (ТЗ, разделы 4 и 10; решение В-15).
// pg-boss официально поддерживает PGlite: backend 'pglite' и адаптер fromPglite
// (docs/database-backends.md в репозитории pg-boss). Сокет-сервер и сетевой порт не нужны.
describe('pg-boss на PGlite', () => {
  let database: TestDatabase;
  let boss: PgBoss;
  // Ошибки фоновых циклов pg-boss приходят событием error. Без слушателя Node.js
  // уронил бы процесс, поэтому собираем их и проверяем, что их не было.
  const backgroundErrors: unknown[] = [];

  beforeAll(async () => {
    database = await createTestDatabase(probeMigrationsFolder);
    boss = new PgBoss({
      backend: 'pglite',
      db: fromPglite(database.client),
      // Шпионы pg-boss: тест ждёт нужное состояние задачи без пауз «на глазок».
      __test__enableSpies: true,
    });
    boss.on('error', (error) => backgroundErrors.push(error));
    await boss.start();
  });

  afterAll(async () => {
    // Порядок из документации pg-boss: PGlite закрывает владелец, после boss.stop().
    await boss.stop({ timeout: 5_000 });
    await database.close();
  });

  it('ставит задачу и выполняет её обработчиком', async () => {
    await boss.createQueue('probe-ok');
    const spy = boss.getSpy('probe-ok');
    await boss.work<{ n: number }>('probe-ok', { pollingIntervalSeconds: 0.5 }, async ([job]) => ({
      doubled: (job?.data.n ?? 0) * 2,
    }));

    const id = await boss.send('probe-ok', { n: 21 });
    expect(id).toEqual(expect.any(String));
    const done = await spy.waitForJobWithId(String(id), 'completed');

    expect(done.output).toEqual({ doubled: 42 });
  });

  it('повторяет упавшую задачу и после retryLimit повторов ставит failed', async () => {
    await boss.createQueue('probe-fail');
    const spy = boss.getSpy('probe-fail');
    let attempts = 0;
    await boss.work('probe-fail', { pollingIntervalSeconds: 0.5 }, async () => {
      attempts += 1;
      throw new Error('сбой обработчика');
    });

    // retryLimit по документации pg-boss: число повторов, то есть всего попыток на одну больше.
    const id = await boss.send('probe-fail', {}, { retryLimit: 2, retryDelay: 0 });
    await spy.waitForJobWithId(String(id), 'failed');

    // failed спай отмечает на каждой попытке; итоговое состояние читаем из базы.
    await expect
      .poll(async () => (await boss.findJobs('probe-fail', { id: String(id) }))[0]?.state)
      .toBe('failed');
    expect(attempts).toBe(3);
  });

  it('задача, поставленная в откаченной транзакции, не появляется', async () => {
    await boss.createQueue('probe-tx');

    // Свой db на один вызов send: pg-boss выполняет свой SQL внутри нашей транзакции
    // (документация pg-boss, раздел adapters: интерфейс executeSql).
    // Так событие и задача на его разбор сохранятся вместе или не сохранятся оба (ТЗ, раздел 10).
    await database.client.transaction(async (tx) => {
      await boss.send(
        'probe-tx',
        { marker: 'откат' },
        { db: { executeSql: (text, values) => tx.query(text, values) } },
      );
      await tx.rollback();
    });
    await database.client.transaction(async (tx) => {
      await boss.send(
        'probe-tx',
        { marker: 'фиксация' },
        { db: { executeSql: (text, values) => tx.query(text, values) } },
      );
    });

    const jobs = await boss.findJobs<{ marker: string }>('probe-tx');
    expect(jobs.map((job) => job.data.marker)).toEqual(['фиксация']);
  });

  it('задача с отложенным стартом не выдаётся раньше срока, а после срока выдаётся', async () => {
    await boss.createQueue('probe-delayed');
    const sentAt = Date.now();

    // startAfter числом: через сколько секунд задачу можно брать (типы pg-boss, JobOptions).
    const id = await boss.send('probe-delayed', { marker: 'позже' }, { startAfter: 2 });
    const [stored] = await boss.findJobs('probe-delayed', { id: String(id) });
    const early = await boss.fetch('probe-delayed');

    expect(stored?.state).toBe('created');
    expect(stored?.startAfter.getTime()).toBeGreaterThanOrEqual(sentAt + 1_500);
    expect(early).toEqual([]);

    let fetchedAt = 0;
    await expect
      .poll(
        async () => {
          const jobs = await boss.fetch<{ marker: string }>('probe-delayed');
          if (jobs.length > 0) fetchedAt = Date.now();
          return jobs.map((job) => job.data.marker);
        },
        { timeout: 10_000, interval: 250 },
      )
      .toEqual(['позже']);
    expect(fetchedAt - sentAt).toBeGreaterThanOrEqual(1_500);
  });

  // Повтор с тем же singletonKey. По типам pg-boss (QueuePolicy) ключ отсекает повтор
  // только в очередях с политикой short, singleton, stately, exclusive (или вместе с singletonSeconds).
  // В очереди standard один ключ сам по себе повтор не отсекает: это зафиксировано отдельным тестом.
  it('в очереди short повтор с тем же singletonKey не создаёт вторую задачу', async () => {
    await boss.createQueue('probe-singleton', { policy: 'short' });

    const first = await boss.send('probe-singleton', { n: 1 }, { singletonKey: 'update-42' });
    const repeat = await boss.send('probe-singleton', { n: 2 }, { singletonKey: 'update-42' });
    const other = await boss.send('probe-singleton', { n: 3 }, { singletonKey: 'update-43' });

    expect(first).toEqual(expect.any(String));
    expect(repeat).toBeNull();
    expect(other).toEqual(expect.any(String));
    const jobs = await boss.findJobs<{ n: number }>('probe-singleton', { key: 'update-42' });
    expect(jobs.map((job) => job.data.n)).toEqual([1]);
  });

  it('с singletonSeconds повтор с тем же singletonKey в том же окне не создаёт вторую задачу', async () => {
    await boss.createQueue('probe-throttle');
    const options = { singletonKey: 'update-7', singletonSeconds: 60 };

    const first = await boss.send('probe-throttle', { n: 1 }, options);
    const repeat = await boss.send('probe-throttle', { n: 2 }, options);

    expect(first).toEqual(expect.any(String));
    expect(repeat).toBeNull();
    const jobs = await boss.findJobs<{ n: number }>('probe-throttle', { key: 'update-7' });
    expect(jobs.map((job) => job.data.n)).toEqual([1]);
  });

  // Не ошибка pg-boss, а его правило: в очереди standard ключ без singletonSeconds повтор не отсекает.
  // Для задач, где повтор недопустим, нужна политика очереди или защита в своей таблице (ON CONFLICT).
  it('в очереди standard один singletonKey без singletonSeconds повтор не отсекает', async () => {
    await boss.createQueue('probe-standard-key');

    const first = await boss.send('probe-standard-key', { n: 1 }, { singletonKey: 'same' });
    const repeat = await boss.send('probe-standard-key', { n: 2 }, { singletonKey: 'same' });

    expect(first).toEqual(expect.any(String));
    expect(repeat).toEqual(expect.any(String));
    const jobs = await boss.findJobs('probe-standard-key', { key: 'same' });
    expect(jobs).toHaveLength(2);
  });

  it('фоновые циклы pg-boss не сообщили об ошибках', () => {
    expect(backgroundErrors).toEqual([]);
  });
});
