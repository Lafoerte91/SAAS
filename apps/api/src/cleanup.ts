import { DatabaseError, withAccount, withoutAccount, type Transaction } from './db/index.ts';
import { listAccountIds } from './modules/accounts/accounts.ts';
import { deleteStaleEmailTokens } from './modules/auth/email-tokens.ts';
import { deleteExpiredSessions } from './modules/auth/sessions.ts';
import { deleteOldUpdates } from './modules/platforms/updates.ts';
import { deleteExpiredVisits } from './modules/widget/visits.ts';
import { CLEANUP_QUEUE, CLEANUP_SCHEDULE, type JobScheduler, type JobWorkers } from './queue.ts';

// Фоновая очистка устаревших строк (ТЗ 9; TASK-027). Общий проход только вызывает функции
// очистки модулей: каждая таблица чистится своим модулем.
//   sessions          истёкшие (auth)
//   email_tokens      использованные или истёкшие больше 7 дней назад (auth)
//   visits            истёкшие и не привязанные к чатам (widget)
//   platform_updates  старше 30 дней (platforms)
// Визиты и события это данные клиента: они чистятся аккаунт за аккаунтом через withAccount,
// под политикой RLS. Что можно удалить, ограничивает и сама база (политики из миграции
// 0010_cleanup.sql), поэтому ошибка в условии здесь не удалит свежую или чужую строку.
//
// Удаление пачками: каждая пачка в своей короткой транзакции, без долгих блокировок.
// За один проход каждой категории удаляется не больше maxRowsPerPass строк, остаток
// дочищают следующие проходы (раз в час, CLEANUP_SCHEDULE).

export type CleanupLimits = {
  // Строк в одной пачке (одна транзакция).
  batchSize: number;
  // Строк одной категории за проход.
  maxRowsPerPass: number;
};

export const defaultCleanupLimits: CleanupLimits = { batchSize: 1000, maxRowsPerPass: 20_000 };

export type CleanupCounts = {
  sessions: number;
  emailTokens: number;
  visits: number;
  platformUpdates: number;
};

// Удалить одну пачку не больше limit строк, вернуть число удалённых.
type DeleteBatch = (limit: number) => Promise<number>;

// Пачки одна за другой, пока не кончатся устаревшие строки или запас прохода.
// Возвращает, сколько удалено.
async function deleteInBatches(
  deleteBatch: DeleteBatch,
  batchSize: number,
  budget: number,
): Promise<number> {
  let deleted = 0;
  while (deleted < budget) {
    const limit = Math.min(batchSize, budget - deleted);
    const count = await deleteBatch(limit);
    deleted += count;
    // Пачка неполная: устаревших строк больше нет.
    if (count < limit) {
      break;
    }
  }
  return deleted;
}

// Таблица без данных клиента (сессии, ссылки): пачки через withoutAccount.
function withoutAccountBatches(
  remove: (tx: Transaction, limit: number) => Promise<number>,
  limits: CleanupLimits,
): Promise<number> {
  return deleteInBatches(
    (limit) => withoutAccount((tx) => remove(tx, limit)),
    limits.batchSize,
    limits.maxRowsPerPass,
  );
}

// Таблица клиента: аккаунт за аккаунтом, запас прохода общий на все аккаунты.
async function perAccountBatches(
  accountIds: string[],
  remove: (tx: Transaction, accountId: string, limit: number) => Promise<number>,
  limits: CleanupLimits,
): Promise<number> {
  let deleted = 0;
  for (const accountId of accountIds) {
    if (deleted >= limits.maxRowsPerPass) {
      break;
    }
    deleted += await deleteInBatches(
      (limit) => withAccount(accountId, (tx) => remove(tx, accountId, limit)),
      limits.batchSize,
      limits.maxRowsPerPass - deleted,
    );
  }
  return deleted;
}

// Один проход очистки. Повторный и одновременный запуск безвредны: каждая пачка удаляет
// только то, что ещё есть и ещё устарело; строку, которую уже удалил другой проход,
// второй просто не найдёт.
//
// Каждая категория в своём try/catch (круг 2): сбой одной (например, сессий) не останавливает
// остальные, а пишется в журнал. Почему так: у фоновой задачи нет человека, который увидел бы
// ошибку; без записи в журнале очистка могла бы тихо перестать работать, и события лежали бы
// дольше 30 дней (ТЗ 9). Счёт упавшей категории 0, остаток дочистит следующий проход.
export async function runCleanup(
  limits: CleanupLimits = defaultCleanupLimits,
  log: CleanupErrorLog = silentLog,
  categories: readonly CleanupCategory[] = cleanupCategories,
): Promise<CleanupCounts> {
  const counts: CleanupCounts = { sessions: 0, emailTokens: 0, visits: 0, platformUpdates: 0 };
  for (const category of categories) {
    try {
      counts[category.name] = await category.run(limits);
    } catch (error) {
      log.error({ category: category.name, ...safeErrorFields(error) }, 'очистка: ошибка');
    }
  }
  return counts;
}

// Категория очистки: имя (ключ в счёте и в журнале) и проход по ней.
export type CleanupCategory = {
  name: keyof CleanupCounts;
  run: (limits: CleanupLimits) => Promise<number>;
};

// Номера аккаунтов читаются в каждой категории клиента заново: сбой чтения списка
// остаётся сбоем этой категории, а не всего прохода.
const accountIdsNow = () => withoutAccount((tx) => listAccountIds(tx));

export const cleanupCategories: readonly CleanupCategory[] = [
  { name: 'sessions', run: (limits) => withoutAccountBatches(deleteExpiredSessions, limits) },
  { name: 'emailTokens', run: (limits) => withoutAccountBatches(deleteStaleEmailTokens, limits) },
  {
    name: 'visits',
    run: async (limits) => perAccountBatches(await accountIdsNow(), deleteExpiredVisits, limits),
  },
  {
    name: 'platformUpdates',
    run: async (limits) => perAccountBatches(await accountIdsNow(), deleteOldUpdates, limits),
  },
];

// Что пишется в журнал о сбое: имя категории, тип ошибки и код SQLSTATE, если он есть.
// Почему не сама ошибка: в тексте чужой ошибки могли бы оказаться данные строк.
// Ошибки базы и так приходят как DatabaseError без значений (db/access.ts).
export type CleanupFailure = {
  category: keyof CleanupCounts;
  errorName: string;
  code?: string;
};

export type CleanupErrorLog = { error(fields: CleanupFailure, message: string): void };

const silentLog: CleanupErrorLog = { error: () => undefined };

function safeErrorFields(error: unknown): Pick<CleanupFailure, 'errorName' | 'code'> {
  if (error instanceof DatabaseError) {
    return error.code === undefined
      ? { errorName: error.name }
      : { errorName: error.name, code: error.code };
  }
  return { errorName: error instanceof Error ? error.name : 'unknown' };
}

export type CleanupWorkerDeps = {
  // В журнал только числа удалённых строк и имена упавших категорий, без данных клиентов.
  log: CleanupErrorLog & { info(fields: CleanupCounts, message: string): void };
  // Не заданы: defaultCleanupLimits.
  limits?: CleanupLimits;
};

// Подписаться на очередь очистки и поставить расписание. Работает, только когда очередь
// включена (server.ts). Одновременно идёт не больше одного прохода: очередь очистки
// создана с политикой exclusive (db/queue.ts). Сбой категории пишется в журнал (runCleanup),
// задача при этом не падает; следующий проход по расписанию через час.
export async function startCleanupWorker(
  queue: JobWorkers & JobScheduler,
  deps: CleanupWorkerDeps,
): Promise<void> {
  await queue.work(CLEANUP_QUEUE, async () => {
    const counts = await runCleanup(deps.limits, deps.log);
    deps.log.info(counts, 'очистка устаревших данных');
  });
  await queue.schedule(CLEANUP_QUEUE, CLEANUP_SCHEDULE);
}
