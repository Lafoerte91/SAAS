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
    // Н-2 (TASK-018): _prepare это внутренний метод построителя, тот же подготовленный запрос.
    selector: 'MemberExpression[property.name=/^(_?prepare|_)$/]',
    message:
      '.prepare() и поле _ запрещены: подготовленный запрос и внутреннее поле Drizzle обходят охрану транзакции в db/access.ts.',
  },
  {
    // То же через квадратные скобки: tx['prepare'], tx['_'].
    selector: 'MemberExpression[computed=true][property.value=/^(_?prepare|_)$/]',
    message:
      '.prepare() и поле _ запрещены: подготовленный запрос и внутреннее поле Drizzle обходят охрану транзакции в db/access.ts.',
  },
  {
    // То же деструктуризацией: const { prepare } = q, const { _ } = tx, вложенная
    // const { a: { _ } } = x и в параметрах функции ({ prepare }) => ...
    selector: 'ObjectPattern > Property[key.name=/^(_?prepare|_)$/]',
    message:
      '.prepare() и поле _ запрещены: подготовленный запрос и внутреннее поле Drizzle обходят охрану транзакции в db/access.ts.',
  },
  {
    // С ключом-строкой: const { ['prepare']: p } = q.
    selector: 'ObjectPattern > Property[key.value=/^(_?prepare|_)$/]',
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
// Н-7а (TASK-016): .tsx, .jsx и .cjs тоже, их запускают tsx и Node. Для .jsx этот список
// нужен ещё и затем, чтобы `eslint .` вообще проверял такие файлы: без блока с files,
// где есть .jsx, ESLint их пропускает.
const apiSourceFiles = ['apps/api/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'];
const apiModuleFiles = ['apps/api/src/modules/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'];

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
// Н-4 (TASK-018): одно приведение tx as PgTransaction<...> возвращает полный тип транзакции
// (execute со строкой, поле _) в обход суженного типа Transaction из db/access.ts.
// Весь путь drizzle-orm/pg-core модулям тоже запрещён (pgCorePackages ниже), но этот запрет
// оставлен отдельно: он называет причину именно для этих трёх типов.
const fullTransactionTypeImports = {
  name: 'drizzle-orm/pg-core',
  importNames: ['PgTransaction', 'PgDatabase', 'PgSession'],
  message:
    'PgTransaction, PgDatabase и PgSession возвращают полный тип транзакции (Н-4). В модулях только тип Transaction из db/index.ts.',
};
// TASK-019: drizzle-orm/pg-core модулям не нужен вовсе: таблицы описаны в db/schema.ts,
// тип транзакции даёт db/index.ts. Явный запрет пути и всех его подпутей (pg-core/dialect,
// pg-core/query-builders/... ), а не случайное совпадение с шаблоном драйверов 'pg-*'.
const pgCoreMessage =
  'drizzle-orm/pg-core модулям не нужен: таблицы и тип Transaction берите из db/index.ts (полный тип транзакции и внутренности Drizzle обходят охрану db/access.ts).';
const pgCorePackages = ['drizzle-orm/pg-core', 'drizzle-orm/pg-core/*'];
// Н-7в (TASK-016): createRequire из node:module подключает драйвер без import:
// createRequire(import.meta.url)('pg'). Модулям он не нужен.
// Известные пределы (решение главной сессии, TASK-016): правило не ловит
// process.getBuiltinModule('node:module').createRequire(...) и module.require('pg') в .cjs.
// Правила ESLint защищают от случайной ошибки, а не от намеренного обхода; его ловит ревью.
const nodeModuleMessage =
  'createRequire (node:module) в модулях запрещён: так подключается драйвер в обход правил (Т-4).';
const nodeModuleImports = ['node:module', 'module'].map((name) => ({
  name,
  message: nodeModuleMessage,
}));

// Т-4 для динамического import(): no-restricted-imports его не видит.
// Почему \x2F вместо /: в селекторе ESLint (esquery) регулярное выражение кончается на первом /.
// Первые два и последний селекторы действуют во всём apps/api/src, кроме db/ и server.ts
// (databaseAccessSelectors), остальные только в модулях.
const driverImportSelector = {
  selector:
    'ImportExpression[source.value=/^(pg|pg\\x2F.*|pg-.*|@electric-sql\\x2F.*|drizzle-orm\\x2F(node-postgres|pglite)(\\x2F.*)?)$/]',
  message: driverMessage,
};
const dbInternalsImportSelector = {
  // Н-7б (TASK-016): [\\\x2F] это «/ или \». Node и tsx принимают обратную косую черту
  // как разделитель пути, поэтому '../../db\access.ts' ведёт в тот же файл.
  // Флаг i: на Windows путь '../../DB/access.ts' тоже находит файл.
  selector: 'ImportExpression[source.value=/(^|[\\\\\\x2F])db[\\\\\\x2F](?!index\\.ts$)/i]',
  message: dbInternalsMessage,
};
const nonLiteralImportSelector = {
  // import(переменная), import(`...${x}`), import('a' + b): путь не проверить статически.
  selector: "ImportExpression:not([source.type='Literal'])",
  message: 'Динамический import модуля только с путём-строкой: так видно, что импортируется (Т-4).',
};
const databaseAccessSelectors = [
  driverImportSelector,
  dbInternalsImportSelector,
  nonLiteralImportSelector,
];
const dynamicImportSelectors = [
  ...databaseAccessSelectors,
  {
    selector: 'ImportExpression[source.value=/^(node:)?module$/]',
    message: nodeModuleMessage,
  },
  {
    selector: 'ImportExpression[source.value=/^drizzle-orm\\x2Fpg-core(\\x2F.*)?$/]',
    message: pgCoreMessage,
  },
];

// Т-4 для обычного import: драйвер и любой файл папки db/, кроме index.ts.
const databaseAccessPatterns = [
  { group: driverPackages, message: driverMessage },
  {
    // [\\/] это «/ или \» (Н-7б, TASK-016): обратная косая черта тоже разделитель пути
    // для Node и tsx. Регистр букв здесь не учитывается и так (настройка правила по умолчанию).
    regex: '(^|[\\\\/])db[\\\\/](?!index\\.ts$)',
    message: dbInternalsMessage,
  },
];

// Н-5 (TASK-016): внутри работы withAccount / withoutAccount ошибка базы сырая: в её тексте
// и полях значения запроса (почта, хеш пароля). Обернуть её в свою ошибку через cause
// значит унести их в журнал. Ловить ошибку базы нужно снаружи вызова: там она уже
// DatabaseError (только код, ограничение, таблица). Требование 19 docs/security/TASK-014.md.
// Селектор ищет cause внутри catch (или .catch() у обещания) где-то в аргументах вызова
// withAccount / withoutAccount, в том числе db.withAccount(...).
// Предел (статически не ловится, требование для ревью): работа, вынесенная в отдельную
// функцию (withAccount(id, createUser)), функция-помощник, которая оборачивает ошибку,
// вызов под другим именем (import { withAccount as w }), запись ошибки в журнал из работы.
const workCall =
  'CallExpression:matches([callee.name=/^(withAccount|withoutAccount)$/], [callee.property.name=/^(withAccount|withoutAccount)$/])';
const catchPlace = ":matches(CatchClause, CallExpression[callee.property.name='catch'])";
const causeInsideWorkMessage =
  'Внутри работы withAccount / withoutAccount ошибку не оборачивайте через cause: в ней значения запроса (почта, хеш). Ловите DatabaseError снаружи вызова (Н-5).';
const causeInsideWorkSelectors = [
  {
    // { cause: error }, { cause }, { 'cause': error }.
    selector: `${workCall} ${catchPlace} :matches(Property[key.name='cause'], Property[key.value='cause'])`,
    message: causeInsideWorkMessage,
  },
  {
    // wrapped.cause = error.
    selector: `${workCall} ${catchPlace} AssignmentExpression > MemberExpression.left[property.name='cause']`,
    message: causeInsideWorkMessage,
  },
];

export default defineConfig([
  // spikes/ это одноразовый код этапа 0, в продукт не идёт и не проверяется.
  // test-results/ и playwright-report/: отчёты сквозных тестов виджета (Playwright).
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    '**/coverage/',
    '**/test-results/',
    '**/playwright-report/',
    'spikes/',
    // study/: учебный код владельца, пишется по шагам, в продукт не идёт.
    'study/',
  ]),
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
    // Т-4 на весь код сервера (решение по TASK-014, сделано в TASK-019): драйвер базы
    // и внутренние файлы db/ подключают только сама папка db/ и точка входа server.ts.
    // Остальной код (app.ts, общие файлы, модули) получает базу через db/index.ts.
    // Правила Т-1 повторены: этот блок заменяет no-restricted-imports и no-restricted-syntax
    // из блока выше.
    files: apiSourceFiles,
    // Точки входа процессов подключают базу сами: сервер (server.ts) и команда создания
    // пользователя (create-user.ts, TASK-026) и добавления сотрудника (add-member.ts, TASK-029).
    // Команда migrate лежит в db/.
    ignores: [
      'apps/api/src/db/**',
      'apps/api/src/server.ts',
      'apps/api/src/create-user.ts',
      'apps/api/src/add-member.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: rawSqlImports, patterns: databaseAccessPatterns },
      ],
      'no-restricted-syntax': ['error', ...sqlFromStringsSelectors, ...databaseAccessSelectors],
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
          paths: [...rawSqlImports, ...nodeModuleImports, fullTransactionTypeImports],
          patterns: [...databaseAccessPatterns, { group: pgCorePackages, message: pgCoreMessage }],
        },
      ],
      // Т-1 повторён здесь намеренно: этот блок заменяет no-restricted-syntax из блока выше.
      'no-restricted-syntax': [
        'error',
        ...sqlFromStringsSelectors,
        ...dynamicImportSelectors,
        ...causeInsideWorkSelectors,
      ],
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
    // Код кабинета и скрипт виджета работают в браузере. Виджет ещё и на чужих сайтах
    // (TASK-023): тексты настроек в нём выводятся только как текст, правила те же.
    files: [
      'apps/cabinet/src/**/*.{ts,vue}',
      'apps/cabinet/test/**/*.ts',
      'apps/widget/src/**/*.ts',
      'apps/widget/test/**/*.ts',
    ],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      // ТЗ 11 и Н-1 (docs/security/TASK-011.md): данные выводятся только как текст.
      // Правила ниже закрывают способы вставить разметку или выполнить код из строки.
      // Известные пределы (статически не ловится, смотрит ревью): имя свойства, собранное
      // в коде (el['inner' + 'HTML'], el[name]); setAttribute('srcdoc', ...); DOMParser;
      // адрес javascript: из переменной (:href="url", location.href = url): адреса из данных
      // проверяются через new URL и протокол http/https; setTimeout(переменная со строкой).
      'no-restricted-properties': [
        'error',
        // Ловит и el.innerHTML, и el['innerHTML'].
        { property: 'innerHTML', message: 'Выводите данные как текст (ТЗ 11).' },
        { property: 'outerHTML', message: 'Выводите данные как текст (ТЗ 11).' },
        { property: 'srcdoc', message: 'Выводите данные как текст (ТЗ 11).' },
        { property: 'insertAdjacentHTML', message: 'Выводите данные как текст (ТЗ 11).' },
        { property: 'createContextualFragment', message: 'Выводите данные как текст (ТЗ 11).' },
        { object: 'document', property: 'write', message: 'Выводите данные как текст (ТЗ 11).' },
        { object: 'document', property: 'writeln', message: 'Выводите данные как текст (ТЗ 11).' },
      ],
      // Выполнение кода из строки.
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-script-url': 'error',
      'no-restricted-syntax': [
        'error',
        {
          // { innerHTML: t } и { 'innerHTML': t }: такой объект для h() или Object.assign
          // вставляет разметку так же, как el.innerHTML = t.
          selector:
            ':matches(Property[key.name=/^(innerHTML|outerHTML|srcdoc)$/], Property[key.value=/^(innerHTML|outerHTML|srcdoc)$/])',
          message: 'Выводите данные как текст (ТЗ 11).',
        },
        {
          // import(переменная): какой код загрузится, статически не видно.
          selector: "ImportExpression:not([source.type='Literal'])",
          message: 'Динамический import только с путём-строкой.',
        },
      ],
      // Шаблоны .vue. Привязка :innerHTML делает то же, что v-html, но vue/no-v-html её не видит.
      'vue/no-restricted-v-bind': [
        'error',
        { argument: '/^(innerHTML|outerHTML|srcdoc)$/i', message: 'Выводите данные как текст.' },
      ],
      'vue/no-v-text-v-html-on-component': 'error',
      'vue/no-restricted-static-attribute': [
        'error',
        { key: 'srcdoc', message: 'Атрибут srcdoc вставляет разметку.' },
        // Адрес javascript: в ссылке выполняет код. \s*: браузер отбрасывает пробелы в начале.
        ...['href', 'src', 'action', 'formaction'].map((key) => ({
          key,
          value: '/^\\s*javascript:/i',
          message: 'Адрес javascript: запрещён.',
        })),
      ],
      // То же, что no-restricted-syntax и no-script-url, но для выражений внутри шаблона:
      // обычные правила ESLint шаблон .vue не проверяют.
      'vue/no-restricted-syntax': [
        'error',
        {
          selector:
            ':matches(Property[key.name=/^(innerHTML|outerHTML|srcdoc)$/], Property[key.value=/^(innerHTML|outerHTML|srcdoc)$/])',
          message: 'Выводите данные как текст (ТЗ 11).',
        },
        {
          selector: 'Literal[value=/^\\s*javascript:/i]',
          message: 'Адрес javascript: запрещён.',
        },
      ],
    },
  },
  {
    // В тестах кабинета адреса javascript: это проверяемые строки (их должен отклонить код),
    // а не ссылки. Остальные правила блока выше в тестах действуют.
    files: ['apps/cabinet/test/**/*.ts', 'apps/widget/test/**/*.ts'],
    rules: { 'no-script-url': 'off' },
  },
  // Последним: отключает правила оформления, которые спорят с Prettier.
  prettier,
]);
