import { defineConfig } from 'vitest/config';

// Учебные тесты: только папка study/test, отдельно от тестов продукта.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
});
