import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'widget',
    // Сквозные тесты (e2e/) запускает Playwright отдельной командой: npm run test:e2e.
    include: ['test/**/*.test.ts'],
    // Скрипту нужен браузерный DOM. happy-dom, как у кабинета.
    environment: 'happy-dom',
    // Страница сайта клиента в тестах: https, как на настоящих сайтах.
    environmentOptions: { happyDOM: { url: 'https://site.test/catalog' } },
  },
});
