import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './http-error.ts';

// Раздача собранного кабинета на боевом сервере (TASK-026): apps/cabinet/dist.
// В разработке кабинет раздаёт Vite (npm run dev:cabinet), этот код не подключается.
//
// Почему сервер, а не обратный прокси: заголовки страниц и правило «index.html для всех
// адресов кабинета» тогда живут в коде и проверяются тестами.
// Почему без @fastify/static: файлы сборки читаются в память один раз при запуске,
// отдаётся только файл из этого списка. Путь из запроса никогда не превращается в путь
// на диске, поэтому выйти за папку сборки (../) нельзя в принципе. Сборка маленькая
// (сотни КБ) и внутри образа не меняется.

export const defaultCabinetDir = fileURLToPath(new URL('../../cabinet/dist', import.meta.url));

type CabinetFile = { body: Buffer; type: string };

// Файлы сборки по адресу: '/index.html', '/assets/index-Ab12.js'.
export type CabinetFiles = ReadonlyMap<string, CabinetFile>;

export class CabinetBuildMissingError extends Error {
  override name = 'CabinetBuildMissingError';
  constructor(dir: string) {
    super(
      `сборка кабинета не найдена (нет index.html в ${dir}): выполните npm run build --workspace apps/cabinet`,
    );
  }
}

// Типы файлов, которые даёт сборка Vite. Остальное: двоичные данные без угадывания типа.
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

// Политика страниц кабинета: всё только со своего адреса, без встроенных скриптов и стилей
// (сборка Vite их не содержит: проверяет тест cabinet-pages.test.ts), без фреймов.
// Стили, которые Vue ставит из кода (el.style), политика не трогает: это не встроенный стиль.
const cabinetCsp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// Заголовки страниц и файлов кабинета. Referrer-Policy, nosniff и HSTS уже ставит общий
// хук (security-headers.ts); здесь они повторены, чтобы набор страницы был виден целиком.
const cabinetPageHeaders = {
  'content-security-policy': cabinetCsp,
  // Старые браузеры не знают frame-ancestors: для них тот же запрет фреймов.
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};

// Файлы в assets/ Vite называет с хешем содержимого: новая сборка даёт новое имя,
// поэтому их можно кешировать год. index.html и прочие файлы проверяются каждый раз.
const LONG_CACHE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'no-cache';

// Прочитать все файлы сборки. Нет index.html: сборки нет, сервер не запускается.
export async function loadCabinetFiles(dir: string): Promise<CabinetFiles> {
  const files = new Map<string, CabinetFile>();
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch {
    throw new CabinetBuildMissingError(dir);
  }
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const path = join(entry.parentPath, entry.name);
    // Адрес файла: путь от папки сборки с / вместо разделителя системы (на Windows \).
    const url = '/' + relative(dir, path).split(sep).join('/');
    const type = contentTypes[extname(entry.name).toLowerCase()] ?? 'application/octet-stream';
    files.set(url, { body: await readFile(path), type });
  }
  if (!files.has('/index.html')) {
    throw new CabinetBuildMissingError(dir);
  }
  return files;
}

// Путь запроса без параметров после «?».
function pathOf(url: string): string {
  return url.split('?')[0] ?? '/';
}

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

// Адрес похож на файл (в последней части есть точка): такого файла нет, значит 404.
// Иначе браузер получил бы index.html вместо скрипта или картинки.
function looksLikeFile(path: string): boolean {
  const last = path.slice(path.lastIndexOf('/') + 1);
  return last.includes('.');
}

export function registerCabinetPages(app: FastifyInstance, files: CabinetFiles): void {
  const index = files.get('/index.html');
  // Свой плагин: хук ниже действует только на его маршрут, а не на /api и /health.
  app.register(async (pages) => {
    // Хук плагина срабатывает после общего хука security-headers.ts и заменяет его
    // строгую политику API на политику страниц.
    pages.addHook('onSend', async (request, reply, payload) => {
      if (!isApiPath(pathOf(request.url))) {
        reply.headers(cabinetPageHeaders);
      }
      return payload;
    });
    // /* ловит только адреса, для которых нет своего маршрута (/health, /api/... свои).
    pages.get('/*', async (request, reply) => {
      const path = pathOf(request.url);
      // Неизвестный адрес API: обычный 404 JSON, а не страница кабинета.
      if (isApiPath(path)) {
        throw new HttpError(404, 'not_found');
      }
      const file = files.get(path) ?? (looksLikeFile(path) ? undefined : index);
      if (file === undefined) {
        throw new HttpError(404, 'not_found');
      }
      const cache = path.startsWith('/assets/') && files.has(path) ? LONG_CACHE : REVALIDATE;
      return reply.header('content-type', file.type).header('cache-control', cache).send(file.body);
    });
  });
}
