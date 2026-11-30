import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import vue from 'eslint-plugin-vue';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default defineConfig([
  // spikes/ это одноразовый код этапа 0, в продукт не идёт и не проверяется.
  globalIgnores(['**/node_modules/', '**/dist/', '**/coverage/', 'spikes/']),
  js.configs.recommended,
  tseslint.configs.recommended,
  // Правила для файлов .vue (кабинет).
  vue.configs['flat/recommended'],
  {
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      // Правило проекта: никакого any, неизвестные данные это unknown + схема.
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['**/*.vue'],
    languageOptions: {
      // Блок <script lang="ts"> внутри .vue разбирает парсер TypeScript,
      // иначе правила typescript-eslint (в том числе no-explicit-any) его не видят.
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: ['.vue'],
      },
    },
    rules: {
      // ТЗ 11: тексты и данные выводятся только как текст, не как разметка.
      'vue/no-v-html': 'error',
    },
  },
  {
    // Код кабинета работает в браузере.
    files: ['apps/cabinet/src/**/*.{ts,vue}', 'apps/cabinet/test/**/*.ts'],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      // ТЗ 11: то же для кода на TypeScript: без вставки разметки через innerHTML.
      'no-restricted-properties': [
        'error',
        { property: 'innerHTML', message: 'Выводите данные как текст (ТЗ 11).' },
        { property: 'outerHTML', message: 'Выводите данные как текст (ТЗ 11).' },
      ],
    },
  },
  // Последним: отключает правила оформления, которые спорят с Prettier.
  prettier,
]);
