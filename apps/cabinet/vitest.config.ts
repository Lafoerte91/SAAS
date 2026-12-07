import { defineProject } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineProject({
  // Плагин Vue нужен тестам, чтобы читать файлы .vue так же, как при сборке.
  plugins: [vue()],
  test: {
    name: 'cabinet',
    include: ['test/**/*.test.ts'],
    // Компонентам нужен браузерный DOM. happy-dom, а не jsdom:
    // текущий jsdom требует Node 22.22+, а проект работает на Node ^22.13.
    environment: 'happy-dom',
    // Адрес страницы в тестах. Без него у happy-dom адрес about:blank, а apiRequest
    // сверяет путь запроса с адресом своего сервера (window.location.origin).
    environmentOptions: { happyDOM: { url: 'https://cabinet.example/' } },
  },
});
