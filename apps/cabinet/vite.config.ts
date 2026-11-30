import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';
import { devApiUrl } from './dev-api-url.ts';

// Корень репозитория: там лежит общий файл .env.
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

// Адреса сервера, которые сервер разработки пересылает в apps/api.
// Новый маршрут сервера, нужный кабинету, добавляется в этот список.
const apiPaths = ['/health'];

export default defineConfig(({ mode }) => {
  // Читаем из .env только переменные с префиксом CABINET_. В код для браузера они не попадают:
  // туда Vite передаёт лишь переменные с префиксом VITE_.
  const env = loadEnv(mode, repoRoot, 'CABINET_');
  const target = devApiUrl(env['CABINET_DEV_API_URL']);

  return {
    plugins: [vue()],
    server: {
      // Почему прокси: браузер ходит на тот же адрес, что и страница кабинета.
      // Так cookie сессии работают без настройки CORS на сервере.
      proxy: Object.fromEntries(apiPaths.map((path) => [path, target])),
    },
  };
});
