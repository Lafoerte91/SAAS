import { defineConfig } from 'vite';

// Сборка скрипта виджета в один файл dist/widget.js (ТЗ 7.1). Формат IIFE: обычный
// <script async> без модулей, весь код внутри одной функции, без глобальных переменных.
// Стили лежат строкой в коде и вставляются в Shadow DOM, отдельного файла .css нет.
export default defineConfig({
  build: {
    // Минимум браузеров виджета, записан явно (TASK-023, круг 2). Это значение Vite 8
    // по умолчанию («baseline widely available»). Сборщик понижает только синтаксис:
    // новые методы встроенных объектов (URL.canParse, Array.prototype.at и т. п.) он
    // не добавляет, их поддержку в этих браузерах проверяют по MDN перед использованием.
    target: ['chrome111', 'edge111', 'firefox114', 'safari16.4', 'ios16.4'],
    outDir: 'dist',
    emptyOutDir: true,
    lib: {
      entry: 'src/main.ts',
      formats: ['iife'],
      // Имя обязательно для IIFE, но у точки входа нет экспортов: глобальная
      // переменная не создаётся (проверка в scripts/check-size.ts).
      name: 'bhWidget',
      fileName: () => 'widget.js',
    },
  },
});
