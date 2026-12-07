import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

// TASK-014: правила кода для слоя данных.
// - Т-1: sql.raw и сборка SQL из строк запрещены в apps/api/src (правило ESLint).
// - Т-4: модули не получают драйвер и внутренние файлы db/ (правило ESLint).
// - Т-2, Т-3: в коде сервера нет сеансовых настроек аккаунта и переключения роли (поиск по файлам).
// Правила ESLint проверяются на временном тексте с путём файла внутри apps/api/src:
// lintText не создаёт файл на диске, а настройки применяет по этому пути.

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));

const moduleFile = 'apps/api/src/modules/accounts/__lint_probe__.ts';
const srcFile = 'apps/api/src/__lint_probe__.ts';

describe('правила ESLint слоя данных', () => {
  let eslint: ESLint;

  // Р-а (круг 3): первый lintText загружает парсер TypeScript и настройки, под нагрузкой
  // это дольше обычного предела теста. Прогрев здесь со своим пределом 120 с.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: repoRoot });
    await eslint.lintText('export {};\n', { filePath: join(repoRoot, srcFile) });
  }, 120_000);

  // Имена правил, которые сработали на тексте.
  async function rulesHit(code: string, filePath: string): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath: join(repoRoot, filePath) });
    return (result?.messages ?? []).map((message) => message.ruleId ?? `fatal: ${message.message}`);
  }

  describe('модули не получают драйвер и внутренние файлы db/', () => {
    it.each([
      "import pg from 'pg';",
      "import { Pool } from 'pg';",
      "import { PGlite } from '@electric-sql/pglite';",
      "import { drizzle } from 'drizzle-orm/node-postgres';",
      "import { drizzle } from 'drizzle-orm/pglite';",
      "import { connectServerDatabase } from '../../db/connection.ts';",
      "import { installTransactionRunner } from '../../db/access.ts';",
      "import { accounts } from '../../db/schema.ts';",
      "import type { DatabaseTransactionRunner } from '../../db/access.ts';",
    ])('%s: запрещено', async (line) => {
      expect(await rulesHit(`${line}\nexport {};\n`, moduleFile)).toContain(
        'no-restricted-imports',
      );
    });

    // Н-4 (docs/security/TASK-016.md): одно приведение tx as PgTransaction возвращает полный
    // тип транзакции (execute со строкой, поле _). Модулям эти типы не нужны.
    // Сам импорт и раньше попадал под шаблон драйверов 'pg-*' (он совпадает с частью пути
    // pg-core), но случайно и с текстом про драйвер. Тест держит отдельный запрет с причиной.
    it.each(['PgTransaction', 'PgDatabase', 'PgSession'])(
      "import type { %s } from 'drizzle-orm/pg-core': запрещено, в тексте названа причина",
      async (typeName) => {
        const code = `import type { ${typeName} } from 'drizzle-orm/pg-core';\nexport type T = ${typeName}<never>;\n`;

        const [result] = await eslint.lintText(code, { filePath: join(repoRoot, moduleFile) });
        const messages = (result?.messages ?? [])
          .filter((message) => message.ruleId === 'no-restricted-imports')
          .map((message) => message.message);

        expect(messages.some((text) => text.includes('полный тип транзакции (Н-4)'))).toBe(true);
      },
    );

    // TASK-019: drizzle-orm/pg-core модулям не нужен целиком (таблицы описаны в db/schema.ts),
    // запрет явный, а не через случайное совпадение с шаблоном драйверов 'pg-*'.
    it.each([
      "import { pgTable } from 'drizzle-orm/pg-core';",
      "import type { PgRaw } from 'drizzle-orm/pg-core/query-builders/raw';",
      "import { PgDialect } from 'drizzle-orm/pg-core/dialect';",
    ])('%s: запрещено, в тексте названа причина', async (line) => {
      const [result] = await eslint.lintText(`${line}\nexport {};\n`, {
        filePath: join(repoRoot, moduleFile),
      });
      const messages = (result?.messages ?? [])
        .filter((message) => message.ruleId === 'no-restricted-imports')
        .map((message) => message.message);

      expect(messages.some((text) => text.includes('drizzle-orm/pg-core модулям не нужен'))).toBe(
        true,
      );
    });

    it("динамический import('drizzle-orm/pg-core/dialect'): запрещено", async () => {
      const code = "export const load = () => import('drizzle-orm/pg-core/dialect');\n";

      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-syntax');
    });

    it('импорт из db/index.ts разрешён', async () => {
      const code =
        "import { withAccount } from '../../db/index.ts';\nexport const f = withAccount;\n";

      expect(await rulesHit(code, moduleFile)).toEqual([]);
    });

    // Рекомендация 3 reviewer: no-restricted-imports не видит динамический import().
    it.each([
      "import('pg')",
      "import('pg/lib/client')",
      "import('pg-pool')",
      "import('@electric-sql/pglite')",
      "import('drizzle-orm/node-postgres')",
      "import('drizzle-orm/pglite')",
      "import('../../db/connection.ts')",
      "import('../../db/access.ts')",
      'import(name)',
      'import(`../../db/${name}`)',
      "import('../../db/' + name)",
    ])('динамический %s: запрещено', async (expression) => {
      const code = `declare const name: string;\nexport const load = () => ${expression};\n`;

      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-syntax');
    });

    it('динамический import из db/index.ts разрешён', async () => {
      const code = "export const load = () => import('../../db/index.ts');\n";

      expect(await rulesHit(code, moduleFile)).toEqual([]);
    });

    // В flat config поздний блок с тем же правилом заменяет его настройки из раннего.
    // Блок модулей задаёт свой no-restricted-syntax, поэтому Т-1 должен действовать и в модулях.
    it.each(["tx.execute('select ' + name)", 'tx.execute(`select ${name}`)', "s.raw('x')"])(
      'Т-1 в модуле тоже действует: %s',
      async (expression) => {
        const code =
          'declare const tx: { execute(query: unknown): unknown };\n' +
          'declare const s: { raw(text: string): unknown };\n' +
          `declare const name: string;\n${expression};\n`;

        expect(await rulesHit(code, moduleFile)).toContain('no-restricted-syntax');
      },
    );
  });

  describe('Т-1: SQL не собирается из строк', () => {
    it.each([
      ["sql.raw('select 1')", 'no-restricted-properties'],
      ['sql.raw(`select ${name}`)', 'no-restricted-properties'],
      ['sql.identifier(name)', 'no-restricted-properties'],
      ["tx.execute('select ' + name)", 'no-restricted-syntax'],
      ['tx.execute(`select ${name}`)', 'no-restricted-syntax'],
      ["tx.execute('select 1')", 'no-restricted-syntax'],
      ['pool.query(`select ${name}`)', 'no-restricted-syntax'],
    ])('%s: запрещено', async (expression, rule) => {
      const code =
        'declare const sql: { raw(text: string): unknown; identifier(text: string): unknown };\n' +
        'declare const tx: { execute(query: unknown): unknown };\n' +
        'declare const pool: { query(query: unknown): unknown };\n' +
        `declare const name: string;\n${expression};\n`;

      expect(await rulesHit(code, srcFile)).toContain(rule);
    });

    // Рекомендация 4 reviewer: sql под другим именем и через пространство имён.
    it.each([
      "import { sql as s } from 'drizzle-orm';\nexport const q = s.raw('select 1');\n",
      "import { sql as s } from 'drizzle-orm';\nexport const q = (n: string) => s.identifier(n);\n",
      "import * as orm from 'drizzle-orm';\nexport const q = orm.sql.raw('select 1');\n",
      "import { sql as s } from 'drizzle-orm';\nexport const q = s['raw']('select 1');\n",
    ])('sql под другим именем: %s запрещено', async (code) => {
      expect(await rulesHit(code, srcFile)).toContain('no-restricted-syntax');
    });

    it('String.raw разрешён: к SQL отношения не имеет', async () => {
      const code = 'export const text = String.raw`a\\b`;\n';

      expect(await rulesHit(code, srcFile)).toEqual([]);
    });

    it('деструктуризация const { raw } = sql тоже запрещена', async () => {
      const code = 'declare const sql: { raw: unknown };\nconst { raw } = sql;\nexport { raw };\n';

      expect(await rulesHit(code, srcFile)).toContain('no-restricted-properties');
    });

    // Н-3 и Р-2 (круг 2): функция name(), класс Name и StringChunk вставляют текст в запрос
    // как есть, то есть это тот же sql.raw другим путём.
    it.each([
      "import { name } from 'drizzle-orm';\nexport const n = name('accounts');\n",
      "import { Name } from 'drizzle-orm';\nexport const n = new Name('accounts');\n",
      "import { StringChunk } from 'drizzle-orm';\nexport const c = new StringChunk('select 1');\n",
      "import { StringChunk as S } from 'drizzle-orm/sql';\nexport const c = new S('select 1');\n",
      "import { name as n } from 'drizzle-orm/sql/sql';\nexport const c = n('accounts');\n",
    ])('импорт name, Name, StringChunk из drizzle-orm запрещён: %s', async (code) => {
      expect(await rulesHit(code, srcFile)).toContain('no-restricted-imports');
    });

    it.each([
      "import * as orm from 'drizzle-orm';\nexport const c = new orm.StringChunk('select 1');\n",
      "import * as orm from 'drizzle-orm';\nexport const c = orm.name('accounts');\n",
    ])('то же через пространство имён: %s', async (code) => {
      expect(await rulesHit(code, srcFile)).toContain('no-restricted-imports');
    });

    it('в модуле импорт StringChunk тоже запрещён', async () => {
      const code =
        "import { StringChunk } from 'drizzle-orm';\nexport const c = new StringChunk('select 1');\n";

      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-imports');
    });

    it('обычный импорт sql и eq из drizzle-orm разрешён', async () => {
      const code =
        "import { eq, sql, type SQL } from 'drizzle-orm';\nexport const parts: unknown[] = [eq, sql];\nexport type Q = SQL;\n";

      expect(await rulesHit(code, srcFile)).toEqual([]);
    });

    // Н-3: деструктуризация raw и identifier у объекта под любым именем.
    it.each([
      'const { raw } = s;\nexport { raw };\n',
      'const { identifier: id } = s;\nexport { id };\n',
      "const { ['raw']: r } = s;\nexport { r };\n",
      'const {\n  sql: { raw },\n} = orm;\nexport { raw };\n',
      'export const f = ({ raw }: { raw: unknown }) => raw;\n',
    ])('деструктуризация raw / identifier запрещена: %s', async (statement) => {
      const code =
        'declare const s: { raw: unknown; identifier: unknown };\n' +
        'declare const orm: { sql: { raw: unknown } };\n' +
        statement;

      expect(await rulesHit(code, srcFile)).toContain('no-restricted-syntax');
    });

    it.each(['const { raw } = s;\nexport { raw };\n', "import pg from 'pg';\nexport { pg };\n"])(
      'в модуле деструктуризация и драйвер по-прежнему запрещены: %s',
      async (statement) => {
        const code = 'declare const s: { raw: unknown };\n' + statement;
        const hit = await rulesHit(code, moduleFile);

        expect(
          hit.some((rule) => rule === 'no-restricted-syntax' || rule === 'no-restricted-imports'),
        ).toBe(true);
      },
    );

    // З-1 (круг 3): подготовленный запрос хранит соединение напрямую и обходит охрану
    // «транзакция закрыта» в db/access.ts; tx._ это внутреннее поле Drizzle с session.
    // Н-2 (docs/security/TASK-016.md): _prepare() это внутренний метод построителя, тот же
    // подготовленный запрос под другим именем.
    it.each([
      "tx.select().from(t).prepare('x')",
      'tx._.session',
      "tx['prepare']",
      "tx['_']",
      'tx.select().from(t)._prepare()',
      "tx['_prepare']",
    ])('%s: запрещено', async (expression) => {
      const code =
        'declare const tx: { select(): { from(t: unknown): { prepare(name: string): unknown } }; _: { session: unknown }; prepare: unknown };\n' +
        'declare const t: unknown;\n' +
        `export const q = ${expression};\n`;

      expect(await rulesHit(code, srcFile)).toContain('no-restricted-syntax');
      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-syntax');
    });

    // З-1: то же деструктуризацией, по образцу raw и identifier.
    it.each([
      'const { prepare } = q;\nexport { prepare };\n',
      'const { _ } = tx;\nexport { _ };\n',
      "const { ['prepare']: p } = q;\nexport { p };\n",
      'const {\n  _: { session },\n} = tx;\nexport { session };\n',
      'const {\n  inner: { prepare },\n} = wrap;\nexport { prepare };\n',
      'export const f = ({ prepare }: { prepare: unknown }) => prepare;\n',
      'export const g = ({ _ }: { _: unknown }) => _;\n',
      'const { _prepare } = q;\nexport { _prepare };\n',
      "const { ['_prepare']: p } = q;\nexport { p };\n",
    ])('деструктуризация prepare / _ запрещена: %s', async (statement) => {
      const code =
        'declare const q: { prepare: unknown };\n' +
        'declare const tx: { _: { session: unknown } };\n' +
        'declare const wrap: { inner: { prepare: unknown } };\n' +
        statement;

      expect(await rulesHit(code, srcFile)).toContain('no-restricted-syntax');
      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-syntax');
    });

    it('шаблон sql`...${значение}` с параметрами разрешён', async () => {
      const code =
        "import { sql } from 'drizzle-orm';\n" +
        'declare const tx: { execute(query: unknown): unknown };\n' +
        'export const run = (name: string) => tx.execute(sql`select ${name}`);\n';

      expect(await rulesHit(code, srcFile)).toEqual([]);
    });
  });

  // Н-3: правила действуют и на файлы .mts, .cts, .js, .mjs внутри apps/api/src.
  describe('другие расширения файлов', () => {
    const extensions = ['mts', 'cts', 'js', 'mjs'];

    it.each(extensions)('.%s: sql.raw запрещён', async (extension) => {
      const code = "import { sql } from 'drizzle-orm';\nexport const q = sql.raw('select 1');\n";

      expect(await rulesHit(code, `apps/api/src/__lint_probe__.${extension}`)).toContain(
        'no-restricted-properties',
      );
    });

    it.each(extensions)(
      '.%s в модуле: драйвер и внутренние файлы db/ запрещены',
      async (extension) => {
        const code =
          "import pg from 'pg';\nimport { installTransactionRunner } from '../../db/access.ts';\n" +
          'export const parts = [pg, installTransactionRunner];\n';
        const hit = await rulesHit(
          code,
          `apps/api/src/modules/accounts/__lint_probe__.${extension}`,
        );

        expect(hit.filter((rule) => rule === 'no-restricted-imports')).toHaveLength(2);
      },
    );

    it.each(extensions)(
      '.%s в модуле: динамический import драйвера запрещён',
      async (extension) => {
        const code = "export const load = () => import('pg');\n";

        expect(
          await rulesHit(code, `apps/api/src/modules/accounts/__lint_probe__.${extension}`),
        ).toContain('no-restricted-syntax');
      },
    );
  });

  // Н-7а (TASK-016): .tsx, .jsx, .cjs тоже запускаются tsx и Node, правила действуют и на них.
  describe('файлы .tsx, .jsx, .cjs', () => {
    const esmCode = "import { sql } from 'drizzle-orm';\nexport const q = sql.raw('select 1');\n";
    // В .cjs нет import: модуль CommonJS подключает пакеты через require.
    const cjsCode = "const { sql } = require('drizzle-orm');\nexports.q = sql.raw('select 1');\n";

    it.each([
      ['tsx', esmCode],
      ['jsx', esmCode],
      ['cjs', cjsCode],
    ])('.%s: sql.raw запрещён (Т-1)', async (extension, code) => {
      expect(await rulesHit(code, `apps/api/src/__lint_probe__.${extension}`)).toContain(
        'no-restricted-properties',
      );
    });

    it.each(['tsx', 'jsx'])(
      '.%s в модуле: драйвер и внутренние файлы db/ запрещены',
      async (ext) => {
        const code =
          "import pg from 'pg';\nimport { installTransactionRunner } from '../../db/access.ts';\n" +
          'export const parts = [pg, installTransactionRunner];\n';
        const hit = await rulesHit(code, `apps/api/src/modules/accounts/__lint_probe__.${ext}`);

        expect(hit.filter((rule) => rule === 'no-restricted-imports')).toHaveLength(2);
      },
    );

    it.each(['tsx', 'jsx', 'cjs'])(
      '.%s в модуле: динамический import драйвера запрещён',
      async (ext) => {
        const code = "exports.load = () => import('pg');\n";

        expect(
          await rulesHit(code, `apps/api/src/modules/accounts/__lint_probe__.${ext}`),
        ).toContain('no-restricted-syntax');
      },
    );

    it('.cjs в модуле: require драйвера запрещён', async () => {
      const code = "const pg = require('pg');\nexports.pg = pg;\n";

      expect(await rulesHit(code, 'apps/api/src/modules/accounts/__lint_probe__.cjs')).toContain(
        '@typescript-eslint/no-require-imports',
      );
    });
  });

  // Н-7б (TASK-016): Node и tsx принимают обратную косую черту как разделитель пути.
  describe('путь к db/ с обратной косой чертой', () => {
    it.each([
      "import { installTransactionRunner } from '../../db\\\\access.ts';",
      "import { installTransactionRunner } from '..\\\\..\\\\db\\\\access.ts';",
      "import { installTransactionRunner } from '../../db\\\\connection.ts';",
    ])('%s: запрещено', async (line) => {
      const code = `${line}\nexport const f = installTransactionRunner;\n`;

      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-imports');
    });

    it.each(["import('../../db\\\\access.ts')", "import('..\\\\..\\\\db\\\\connection.ts')"])(
      'динамический %s: запрещено',
      async (expression) => {
        const code = `export const load = () => ${expression};\n`;

        expect(await rulesHit(code, moduleFile)).toContain('no-restricted-syntax');
      },
    );
  });

  // Н-7в (TASK-016): createRequire(import.meta.url)('pg') подключает драйвер без import.
  describe('createRequire в модуле', () => {
    it.each([
      "import { createRequire } from 'node:module';",
      "import { createRequire } from 'module';",
      "import * as nodeModule from 'node:module';",
      "import nodeModule from 'module';",
    ])('%s: запрещено', async (line) => {
      const code = `${line}\nexport {};\n`;

      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-imports');
    });

    it.each(["import('node:module')", "import('module')"])(
      'динамический %s: запрещено',
      async (expression) => {
        const code = `export const load = () => ${expression};\n`;

        expect(await rulesHit(code, moduleFile)).toContain('no-restricted-syntax');
      },
    );

    it('вне модулей createRequire не запрещён этим правилом', async () => {
      const code =
        "import { createRequire } from 'node:module';\nexport const r = createRequire;\n";

      expect(await rulesHit(code, srcFile)).toEqual([]);
    });
  });

  // Н-5 (TASK-016): внутри работы withAccount / withoutAccount ошибка базы сырая, с почтой
  // и хешем. Обернуть её через cause значит унести их в журнал. Ловить ошибку базы
  // нужно снаружи, где она уже DatabaseError.
  describe('cause внутри работы withAccount / withoutAccount', () => {
    const prelude =
      "import { withAccount, withoutAccount } from '../../db/index.ts';\n" +
      'declare function insertUser(): Promise<void>;\n' +
      'declare const db: { withAccount: typeof withAccount };\n' +
      // Чтобы в разрешённых случаях не сработало правило о неиспользуемых именах.
      'export const used = [withAccount, withoutAccount, db];\n';

    it.each([
      [
        'new Error(…, { cause: error }) в catch',
        'export const f = () => withoutAccount(async () => {\n' +
          '  try { await insertUser(); } catch (error) { throw new Error("почта занята", { cause: error }); }\n' +
          '});\n',
      ],
      [
        'сокращённая запись { cause } в catch',
        'export const f = (id: string) => withAccount(id, async () => {\n' +
          '  try { await insertUser(); } catch (cause) { throw new Error("x", { cause }); }\n' +
          '});\n',
      ],
      [
        'присваивание wrapped.cause = error в catch',
        'export const f = () => withoutAccount(async () => {\n' +
          '  try { await insertUser(); } catch (error) { const wrapped = new Error("x"); wrapped.cause = error; throw wrapped; }\n' +
          '});\n',
      ],
      [
        'ключ-строка { "cause": error }',
        'export const f = () => withoutAccount(async () => {\n' +
          '  try { await insertUser(); } catch (error) { throw new Error("x", { "cause": error }); }\n' +
          '});\n',
      ],
      [
        '.catch((error) => …{ cause: error }) у обещания',
        'export const f = () => withoutAccount(() =>\n' +
          '  insertUser().catch((error: unknown) => { throw new Error("x", { cause: error }); }),\n' +
          ');\n',
      ],
      [
        'вызов через объект db.withAccount',
        'export const f = (id: string) => db.withAccount(id, async () => {\n' +
          '  try { await insertUser(); } catch (error) { throw new Error("x", { cause: error }); }\n' +
          '});\n',
      ],
    ])('%s: запрещено', async (_name, body) => {
      expect(await rulesHit(prelude + body, moduleFile)).toContain('no-restricted-syntax');
    });

    it.each([
      [
        'cause снаружи работы: там уже DatabaseError',
        'export async function f() {\n' +
          '  try { await withoutAccount(() => insertUser()); }\n' +
          '  catch (error) { throw new Error("почта занята", { cause: error }); }\n' +
          '}\n',
      ],
      [
        'catch внутри работы без cause (откат точки сохранения)',
        'export const f = () => withoutAccount(async () => {\n' +
          '  try { await insertUser(); } catch { return "занято"; }\n' +
          '  return "ok";\n' +
          '});\n',
      ],
    ])('%s: разрешено', async (_name, body) => {
      expect(await rulesHit(prelude + body, moduleFile)).toEqual([]);
    });
  });

  // TASK-019 (решение по TASK-014): к базе напрямую подключаются только src/db/** и src/server.ts.
  // Остальной код сервера (app.ts, общие файлы, модули) получает базу через db/index.ts.
  describe('весь apps/api/src, кроме db/ и server.ts, не подключается к базе сам', () => {
    const otherFiles = ['apps/api/src/__lint_probe__.ts', 'apps/api/src/lib/__lint_probe__.ts'];

    it.each(
      otherFiles.flatMap((file) =>
        [
          "import pg from 'pg';",
          "import { PGlite } from '@electric-sql/pglite';",
          "import { drizzle } from 'drizzle-orm/node-postgres';",
          "import { installTransactionRunner } from './db/access.ts';",
          "import { connectServerDatabase } from '../db/connection.ts';",
          "import { installTransactionRunner } from './db\\\\access.ts';",
        ].map((line) => [file, line]),
      ),
    )('%s: %s запрещено', async (file, line) => {
      expect(await rulesHit(`${line}\nexport {};\n`, file)).toContain('no-restricted-imports');
    });

    it.each(["import('pg')", "import('./db/connection.ts')", 'import(name)'])(
      'динамический %s: запрещено',
      async (expression) => {
        const code = `declare const name: string;\nexport const load = () => ${expression};\n`;

        expect(await rulesHit(code, srcFile)).toContain('no-restricted-syntax');
      },
    );

    it('импорт из ./db/index.ts разрешён', async () => {
      const code = "import { withAccount } from './db/index.ts';\nexport const f = withAccount;\n";

      expect(await rulesHit(code, srcFile)).toEqual([]);
    });

    it('src/server.ts: подключение базы разрешено', async () => {
      const code = "export const load = () => import('./db/connection.ts');\n";

      expect(await rulesHit(code, 'apps/api/src/server.ts')).toEqual([]);
    });

    it('src/db/: драйвер разрешён', async () => {
      const code = "import { Pool } from 'pg';\nexport const P = Pool;\n";

      expect(await rulesHit(code, 'apps/api/src/db/__lint_probe__.ts')).toEqual([]);
    });
  });

  // Н-3: правило Т-1 и Т-4 нельзя выключить комментарием в коде apps/api/src.
  describe('комментарии eslint-disable не выключают правила', () => {
    it.each([
      '// eslint-disable-next-line no-restricted-properties, no-restricted-syntax\n',
      '/* eslint-disable */\n',
      '/* eslint no-restricted-properties: "off", no-restricted-syntax: "off" */\n',
    ])('Т-1: %s', async (comment) => {
      const code =
        "import { sql } from 'drizzle-orm';\n" +
        comment +
        "export const q = sql.raw('select 1');\n";

      expect(await rulesHit(code, srcFile)).toContain('no-restricted-properties');
    });

    it('Т-4: eslint-disable-next-line над импортом драйвера в модуле', async () => {
      const code =
        "// eslint-disable-next-line no-restricted-imports\nimport pg from 'pg';\nexport { pg };\n";

      expect(await rulesHit(code, moduleFile)).toContain('no-restricted-imports');
    });
  });
});

describe('поиск по коду сервера', () => {
  // Все файлы кода в apps/api/src (.ts, .tsx, .mts, .cts, .js, .jsx, .mjs, .cjs)
  // с путём относительно src. .tsx, .jsx, .cjs добавлены в TASK-016 (Н-7а).
  function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        return sourceFiles(path);
      }
      return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name) ? [path] : [];
    });
  }

  const files = sourceFiles(srcRoot).map((path) => ({
    path: relative(srcRoot, path).replaceAll('\\', '/'),
    text: readFileSync(path, 'utf8'),
  }));

  it('файлы найдены', () => {
    expect(files.map((file) => file.path)).toContain('db/access.ts');
  });

  it('set_config встречается только в db/access.ts', () => {
    const users = files.filter((file) => /set_config/i.test(file.text)).map((file) => file.path);

    expect(users).toEqual(['db/access.ts']);
  });

  it('нет сеансовой настройки аккаунта: set_config(..., false), SET app.*, SET SESSION', () => {
    for (const file of files) {
      expect(file.text, file.path).not.toMatch(/set_config\([^)]*false/i);
      expect(file.text, file.path).not.toMatch(/\bset\s+(session\s+|local\s+)?app\./i);
      expect(file.text, file.path).not.toMatch(/\bset\s+session\b/i);
    }
  });

  it('нет переключения роли: SET ROLE, SET LOCAL ROLE, RESET ROLE (только в тестах)', () => {
    for (const file of files) {
      expect(file.text, file.path).not.toMatch(/\b(set|reset)\s+(local\s+)?role\b/i);
    }
  });
});
