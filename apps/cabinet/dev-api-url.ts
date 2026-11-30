import { z } from 'zod';

// Адрес сервера apps/api, куда сервер разработки Vite пересылает запросы кабинета.
// Берётся из переменной CABINET_DEV_API_URL; не задана или пустая: сервер на этой машине.
export const defaultDevApiUrl = 'http://127.0.0.1:3000';

const urlSchema = z.url({ protocol: /^https?$/ });

export function devApiUrl(value: string | undefined): string {
  if (value === undefined || value === '') {
    return defaultDevApiUrl;
  }
  if (!urlSchema.safeParse(value).success) {
    // Значение в текст ошибки не пишем: в переменной по ошибке может оказаться секрет.
    throw new Error('CABINET_DEV_API_URL: нужен адрес вида http://127.0.0.1:3000');
  }
  return value;
}
