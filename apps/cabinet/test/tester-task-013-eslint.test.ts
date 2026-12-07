// @vitest-environment node
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

// tester: TASK-013, Н-1. Дополнительные варианты к test/eslint-rules.test.ts.
// Текст проверяется через lintText, файлы на диске не создаются.

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const tsFile = 'apps/cabinet/src/__tester_probe__.ts';
const vueFile = 'apps/cabinet/src/__TesterProbe__.vue';
const testFile = 'apps/cabinet/test/__tester_probe__.test.ts';

describe('tester: правила ESLint кабинета (Н-1)', () => {
  let eslint: ESLint;

  beforeAll(async () => {
    eslint = new ESLint({ cwd: repoRoot });
    await eslint.lintText('export {};\n', { filePath: join(repoRoot, tsFile) });
  }, 120_000);

  async function rulesHit(code: string, filePath: string): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath: join(repoRoot, filePath) });
    return (result?.messages ?? []).map((message) => message.ruleId ?? `fatal: ${message.message}`);
  }

  const declarations =
    'declare const el: HTMLElement; declare const t: string;\n' + 'export const used = [el, t];\n';

  it.each([
    ['el.innerHTML += t', 'el.innerHTML += t;', 'no-restricted-properties'],
    ["document['write'](t)", "document['write'](t);", 'no-restricted-properties'],
    ['чтение el.innerHTML', 'export const h = el.innerHTML;', 'no-restricted-properties'],
    [
      'деструктуризация { innerHTML }',
      'export const { innerHTML } = el;',
      'no-restricted-properties',
    ],
    ['Function без new', "export const f = Function('a', t);", 'no-new-func'],
    ['setTimeout с шаблонной строкой', 'setTimeout(`alert(${t})`, 1);', 'no-implied-eval'],
    ['window.setTimeout со строкой', "window.setTimeout('alert(1)', 1);", 'no-implied-eval'],
    ['javascript: заглавными', "location.href = 'JAVASCRIPT:alert(1)';", 'no-script-url'],
    [
      'вычисляемый ключ-строка в объекте',
      "export const p = { ['innerHTML']: t };",
      'no-restricted-syntax',
    ],
  ])('.ts: %s', async (_name, code, rule) => {
    expect(await rulesHit(declarations + code + '\n', tsFile)).toContain(rule);
  });

  function vueProbe(template: string): string {
    return `<script setup lang="ts">\nconst t = 'x';\n</script>\n\n<template>\n  ${template}\n</template>\n`;
  }

  it.each([
    [':innerhtml строчными', '<div :innerhtml="t"></div>', 'vue/no-restricted-v-bind'],
    ['.outerHTML (свойство)', '<div .outerHTML="t"></div>', 'vue/no-restricted-v-bind'],
    [
      'v-bind="{ \'srcdoc\': t }"',
      `<iframe v-bind="{ 'srcdoc': t }"></iframe>`,
      'vue/no-restricted-syntax',
    ],
    [
      'src="javascript:"',
      '<iframe src="javascript:alert(1)"></iframe>',
      'vue/no-restricted-static-attribute',
    ],
    [
      'action="javascript:"',
      '<form action="javascript:alert(1)"></form>',
      'vue/no-restricted-static-attribute',
    ],
    [
      'formaction="javascript:"',
      '<button formaction="javascript:alert(1)">x</button>',
      'vue/no-restricted-static-attribute',
    ],
  ])('.vue, шаблон: %s', async (_name, template, rule) => {
    expect(await rulesHit(vueProbe(template), vueFile)).toContain(rule);
  });

  it('тесты кабинета: строка javascript: разрешена, а запись innerHTML запрещена', async () => {
    const allowed = "export const bad = 'javascript:alert(1)';\n";
    expect(await rulesHit(allowed, testFile)).not.toContain('no-script-url');
    const code = declarations + 'el.innerHTML = t;\n';
    expect(await rulesHit(code, testFile)).toContain('no-restricted-properties');
  });

  it('обычные привязки и ссылки в шаблоне не задеваются', async () => {
    const vueCode = vueProbe(
      '<a :href="t">{{ t }}</a><a href="https://example.test">x</a><iframe src="/frame"></iframe><div :text-content.prop="t"></div>',
    );
    expect(await rulesHit(vueCode, vueFile)).toEqual([]);
  });
});
