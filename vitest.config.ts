import { defineConfig } from 'vitest/config';

// Корневой запуск `npm test` собирает тесты всех пакетов:
// каждый пакет с тестами кладёт рядом свой vitest.config.ts.
// Пакет без такого файла (виджет пока без кода) просто пропускается.
export default defineConfig({
  test: {
    projects: ['apps/*/vitest.config.ts', 'packages/*/vitest.config.ts'],
  },
});
