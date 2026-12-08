import { defineConfig } from 'vitest/config';

// Корневой запуск `npm test` собирает тесты всех пакетов:
// каждый пакет с тестами кладёт рядом свой vitest.config.ts.
// Пакет без такого файла просто пропускается. Сквозные тесты виджета (Playwright)
// идут отдельной командой: npm run test:e2e --workspace apps/widget.
export default defineConfig({
  test: {
    projects: ['apps/*/vitest.config.ts', 'packages/*/vitest.config.ts'],
  },
});
