import { defineConfig, devices } from '@playwright/test';

// Сквозные тесты виджета в Chromium (ТЗ 13). Сеть не нужна: страница сайта, сервер
// и t.me подменяются перехватом запросов (e2e/fake-site.ts).
// Запуск: npm run test:e2e --workspace apps/widget (сначала собирает dist/widget.js).
export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  reporter: 'list',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
