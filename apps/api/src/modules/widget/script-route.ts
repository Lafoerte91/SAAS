import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../../http-error.ts';

// Раздача собранного скрипта виджета (TASK-023). Адрес задаёт WIDGET_SCRIPT_PATH
// в modules/sites/routes.ts: тот же адрес кабинет показывает в коде вставки.
//
// Регистрируется вне плагина /api кабинета (src/api.ts): там Cache-Control: no-store
// и проверка Origin, а скрипт грузит тег <script> на любом сайте клиента.
// Cookie не читаются и не ставятся. CORS не нужен: тег <script> читает ответ без него.

// Файл сборки виджета: apps/widget/dist/widget.js (npm run build --workspace apps/widget).
export const defaultWidgetScriptFile = fileURLToPath(
  new URL('../../../../widget/dist/widget.js', import.meta.url),
);

// Кеш 5 минут: браузер не скачивает скрипт на каждой странице сайта,
// а новая версия виджета доходит до посетителей быстро.
const SCRIPT_CACHE = 'public, max-age=300';

// Чтение файла с диска. Параметром, чтобы тест мог посчитать обращения к диску.
export type ScriptFileSystem = {
  stat(file: string): Promise<{ mtimeMs: number }>;
  readFile(file: string): Promise<Buffer>;
};

const nodeFileSystem: ScriptFileSystem = { stat, readFile };

// Читатель файла скрипта с копией в памяти (TASK-026, security TASK-023 «на заметку» п. 5).
// Скрипт грузят посетители всех сайтов клиентов, поэтому файл читается с диска один раз,
// а на каждый запрос проверяется только время его изменения (stat): новая сборка
// отдаётся сразу, без перезапуска сервера. Файла нет: undefined.
export function createScriptReader(
  file: string,
  fs: ScriptFileSystem = nodeFileSystem,
): () => Promise<Buffer | undefined> {
  let cached: { mtimeMs: number; body: Buffer } | undefined;
  return async () => {
    try {
      const { mtimeMs } = await fs.stat(file);
      if (cached?.mtimeMs !== mtimeMs) {
        cached = { mtimeMs, body: await fs.readFile(file) };
      }
      return cached.body;
    } catch (error) {
      if (isMissingFile(error)) {
        cached = undefined;
        return undefined;
      }
      throw error;
    }
  };
}

export function registerWidgetScriptRoute(
  app: FastifyInstance,
  path: string,
  file: string = defaultWidgetScriptFile,
): void {
  const readScript = createScriptReader(file);
  app.get(path, async (_request, reply) => {
    const script = await readScript();
    if (script === undefined) {
      // Сборки нет (виджет не собран): обычный ответ 404, а не 500.
      // no-store: когда сборка появится, браузер не должен помнить 404.
      reply.header('cache-control', 'no-store');
      throw new HttpError(404, 'not_found');
    }
    return reply
      .header('content-type', 'text/javascript; charset=utf-8')
      .header('cache-control', SCRIPT_CACHE)
      .send(script);
  });
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
