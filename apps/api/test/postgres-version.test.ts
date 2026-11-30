import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

// Тесты с базой идут на PGlite, боевая база это образ postgres из docker-compose.yml.
// Основные версии PostgreSQL должны совпадать (решение по TASK-012): иначе тест может пройти
// на одной версии, а на сервере запрос поведёт себя иначе. Тест ловит расхождение
// при обновлении любой из сторон: пакета @electric-sql/pglite или образа.

const composeFile = new URL('../../../docker-compose.yml', import.meta.url);

// Ответ select version() в PGlite: «PostgreSQL 18.7 (PGlite 0.5.17) on wasm32-...».
function majorFromVersionText(versionText: string): number {
  const match = /^PostgreSQL (\d+)\.\d+/.exec(versionText);
  if (!match?.[1]) {
    throw new Error(`Не удалось прочитать версию PostgreSQL из «${versionText}»`);
  }
  return Number(match[1]);
}

// Строка образа в docker-compose.yml: «image: postgres:18-alpine».
function majorsFromCompose(composeText: string): number[] {
  const matches = composeText.matchAll(/^\s*image:\s*['"]?postgres:(\d+)/gm);
  return Array.from(matches, (match) => Number(match[1]));
}

describe('версия PostgreSQL в тестах и на сервере', () => {
  let client: PGlite;

  beforeAll(async () => {
    client = await PGlite.create();
  });

  afterAll(async () => {
    await client.close();
  });

  it('основная версия PGlite совпадает с образом postgres в docker-compose.yml', async () => {
    const result = await client.query<{ version: string }>('select version() as version');
    const versionText = result.rows[0]?.version ?? '';
    const composeMajors = majorsFromCompose(await readFile(composeFile, 'utf8'));

    // Ровно один образ postgres: иначе непонятно, с чем сравнивать.
    expect(composeMajors).toHaveLength(1);
    expect(majorFromVersionText(versionText)).toBe(composeMajors[0]);
  });
});
