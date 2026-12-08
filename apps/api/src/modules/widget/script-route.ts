import { readFile } from 'node:fs/promises';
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

export function registerWidgetScriptRoute(
  app: FastifyInstance,
  path: string,
  file: string = defaultWidgetScriptFile,
): void {
  app.get(path, async (_request, reply) => {
    const script = await readScript(file);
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

// Файл читается на каждый запрос: после новой сборки сервер отдаёт её без перезапуска.
// Запросов немного: браузер держит скрипт в кеше (SCRIPT_CACHE), файл маленький.
async function readScript(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
