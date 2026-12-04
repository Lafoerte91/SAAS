import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import vue from 'eslint-plugin-vue';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

// Т-1 (docs/security/TASK-012.md): селекторы no-restricted-syntax против SQL из строк.
// Вынесены в константу, потому что в flat config поздний блок с тем же правилом заменяет
// его настройки из раннего: блок модулей ниже задаёт свой no-restricted-syntax
// и обязан повторить эти селекторы, иначе в модулях Т-1 перестал бы действовать.
const sqlFromStringsSelectors = [
  {
    // execute('...'), query(`...${x}`), execute('a' + b): текст запроса строкой.
    selector:
      'CallExpression[callee.property.name=/^(execute|query)$/] > :matches(Literal, TemplateLiteral, BinaryExpression).arguments:first-child',
    message: 'Запрос строкой запрещён. Используйте sql`... ${значение}` из drizzle-orm (Т-1).',
  },
  {
    // x.raw, x.identifier у любого объекта: ловит sql под другим именем (import { sql as s })
    // и orm.sql.raw. Исключение String.raw: обычная функция JavaScript для строк, к SQL отношения не имеет.
    selector:
      "MemberExpression[property.name=/^(raw|identifier)$/]:not([object.type='Identifier'][object.name='String'])",
    message:
      'sql.raw и sql.identifier под любым именем запрещены. Используйте sql`... ${значение}` (Т-1).',
  },
  {
    // То же через квадратные скобки: s['raw'].
    selector: 'MemberExpression[computed=true][property.value=/^(raw|identifier)$/]',
    message:
      'sql.raw и sql.identifier под любым именем запрещены. Используйте sql`... ${значение}` (Т-1).',
  },
  {
    // Деструктуризация: const { raw } = s, const { sql: { raw } } = orm, ({ raw }) => ...
    // Н-3 (docs/security/TASK-014.md): без этого raw достаётся из sql под любым именем.
    selector: 'ObjectPattern > Property[key.name=/^(raw|identifier)$/]',
    message: 'Деструктуризация raw и identifier запрещена: это sql.raw другим путём (Т-1).',
  },
  {
    // То же с ключом-строкой: const { ['raw']: r } = s.
    selector: 'ObjectPattern > Property[key.value=/^(raw|identifier)$/]',
    message: 'Деструктуризация raw и identifier запрещена: это sql.raw другим путём (Т-1).',
  },
  {
    // З-1 (TASK-014, круг 3): x.prepare(...) и x._ у любого объекта.
    // Почему: подготовленный запрос хранит соединение напрямую и выполняется мимо охраны
    // «транзакция закрыта» из db/access.ts, а _ это внутреннее поле Drizzle (через него
    // доступна session транзакции). В коде сервера таких обращений нет.
    selector: 'MemberExpression[property.name=/^(prepare|_)$/]',
    message:
      '.prepare() и поле _ запрещены: подготовленный запрос и внутреннее поле Drizzle обходят охрану транзакции в db/access.ts.',
  },
  {
    // То же через квадратные скобки: tx['prepare'], tx['_'].
    selector: 'MemberExpression[computed=true][property.value=/^(prepare|_)$/]',
    message:
      '.prepare() и поле _ запрещены: подготовленный запрос и внутреннее поле Drizzle обходят охрану транзакции в db/access.ts.',
  },
  {
    // То же деструктуризацией: const { prepare } = q, const { _ } = tx, вложенная
    // const { a: { _ } } = x и в параметрах функции ({ prepare }) => ...
    selector: 'ObjectPattern > Property[key.name=/^(prepare|_)$/]',
    message:
      '.prepare() и поле _ запрещены: подготовленный запрос и внутреннее поле Drizzle обходят охрану транзакции в db/access.ts.',
  },
  {
    // С ключом-строкой: const { ['prepare']: p } = q.
    selector: 'ObjectPattern > Property[key.value=/^(prepare|_)$/]',
    message:
      '.prepare() и поле _ запрещены: подготовленный запрос и внутреннее поле Drizzle обходят охрану транзакции в db/access.ts.',
  },
];

// Т-1: функция name(), класс Name и StringChunk из drizzle-orm вставляют текст в запрос
// как есть, то есть это sql.raw под другим именем (Н-3, Р-2 TASK-014).
// Те же имена есть в подпутях drizzle-orm/sql и drizzle-orm/sql/sql.
// import * as orm from 'drizzle-orm' тоже запрещается: через orm.StringChunk имя не проверить.
const rawSqlImports = ['drizzle-orm', 'drizzle-orm/sql', 'drizzle-orm/sql/sql'].map((name) => ({
  name,
  importNames: ['name', 'Name', 'StringChunk'],
  message: 'name, Name и StringChunk вставляют текст в запрос как есть (Т-1).',
}));

// Файлы кода сервера: не только .ts. Н-3: файл .mts или .js в src иначе обходил бы правила.
const apiSourceFiles = ['apps/api/src/**/*.{ts,mts,cts,js,mjs}'];
const apiModuleFiles = ['apps/api/src/modules/**/*.{ts,mts,cts,js,mjs}'];

// Т-4: модуль не подключается к базе сам. Пакеты драйверов и внутренние файлы db/.
const driverPackages = [
  'pg',
  'pg/*',
  'pg-*',
  '@electric-sql/*',
  'drizzle-orm/node-postgres',
  'drizzle-orm/node-postgres/*',
  'drizzle-orm/pglite',
  'drizzle-orm/pglite/*',
];
const driverMessage =
  'Модуль не подключается к базе сам: только withAccount/withoutAccount из db/index.ts.';
const dbInternalsMessage = 'Из папки db/ модулям доступен только db/index.ts.';

// Т-4 для динамического import(): no-restricted-imports его не видит.
// Почему \x2F вместо /: в селекторе ESLint (esquery) регулярное выражение кончается на первом /.
const dynamicImportSelectors = [
  {
    selector:
      'ImportExpression[source.value=/^(pg|pg\\x2F.*|pg-.*|@electric-sql\\x2F.*|drizzle-orm\\x2F(node-postgres|pglite)(\\x2F.*)?)$/]',
    message: driverMessage,
  },
  {
    selector: 'ImportExpression[source.value=/(^|\\x2F)db\\x2F(?!index\\.ts$)/]',
    message: dbInternalsMessage,
  },
  {
    // import(переменная), import(`...${x}`), import('a' + b): путь не проверить статически.
    selector: "ImportExpression:not([source.type='Literal'])",
    message:
      'Динамический import модуля только с путём-строкой: так видно, что импортируется (Т-4).',
  },
];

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
    // Т-1 (docs/security/TASK-012.md): SQL сервера не собирается из строк.
    // Почему так строго: внутри транзакции любой внедрённый SQL может сменить app.account_id
    // и прочитать все аккаунты. Значения передаются только шаблоном sql`... ${значение}`:
    // Drizzle отправляет их параметрами отдельно от текста запроса.
    files: apiSourceFiles,
    // Н-3: комментарии eslint-disable и /* eslint ... */ в коде сервера не действуют.
    // Почему для всех правил, а не только Т-1 и Т-4: ESLint без сторонних пакетов не умеет
    // запретить выключение отдельных правил. Исключение из правила, если понадобится,
    // делается здесь, в настройках, где его видно на ревью.
    linterOptions: { noInlineConfig: true },
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'sql',
          property: 'raw',
          message:
            'sql.raw вставляет текст в запрос как есть. Используйте sql`... ${значение}` (Т-1).',
        },
        {
          object: 'sql',
          property: 'identifier',
          message: 'Имена таблиц и колонок берите из схемы (src/db/schema.ts), не из строк (Т-1).',
        },
      ],
      'no-restricted-syntax': ['error', ...sqlFromStringsSelectors],
      'no-restricted-imports': ['error', { paths: rawSqlImports }],
    },
  },
  {
    // Т-4: модули получают базу только через withAccount и withoutAccount из src/db/index.ts.
    // Драйвер, пул и внутренние файлы db/ (подключение, установка пути) им недоступны.
    files: apiModuleFiles,
    rules: {
      // Запрет name, Name, StringChunk (Т-1) повторён здесь: этот блок заменяет
      // no-restricted-imports из блока выше, как и no-restricted-syntax.
      'no-restricted-imports': [
        'error',
        {
          paths: rawSqlImports,
          patterns: [
            { group: driverPackages, message: driverMessage },
            {
              // Любой файл папки db/, кроме index.ts.
              regex: '(^|/)db/(?!index\\.ts$)',
              message: dbInternalsMessage,
            },
          ],
        },
      ],
      // Т-1 повторён здесь намеренно: этот блок заменяет no-restricted-syntax из блока выше.
      'no-restricted-syntax': ['error', ...sqlFromStringsSelectors, ...dynamicImportSelectors],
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
