import { z } from 'zod';

// Адрес сервера apps/api, куда сервер разработки Vite пересылает запросы кабинета.
// Берётся из переменной CABINET_DEV_API_URL; не задана или пустая: сервер на этой машине.
export const defaultDevApiUrl = 'http://127.0.0.1:3000';

// Адреса, которые сервер разработки пересылает в apps/api.
// '/api/' со слэшем на конце: ключ прокси Vite совпадает по началу пути,
// без слэша адрес вроде /apiX тоже ушёл бы на сервер.
export const devProxyPaths = ['/api/', '/health'];

const urlSchema = z.url({ protocol: /^https?$/ });

export function devApiUrl(value: string | undefined): string {
  if (value === undefined || value === '') {
    return defaultDevApiUrl;
  }
  // Пробелы по краям обрезаем: в .env их легко оставить случайно.
  const trimmed = value.trim();
  if (!urlSchema.safeParse(trimmed).success || hasCredentials(trimmed)) {
    // Значение в текст ошибки не пишем: в переменной по ошибке может оказаться секрет.
    throw new Error(
      'CABINET_DEV_API_URL: нужен адрес вида http://127.0.0.1:3000, без логина и пароля',
    );
  }
  return trimmed;
}

// Адрес вида http://логин:пароль@хост. Отклоняем: пароль в адресе попадает в журналы прокси.
function hasCredentials(address: string): boolean {
  const url = new URL(address);
  return url.username !== '' || url.password !== '';
}
