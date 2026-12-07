// @vitest-environment node
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

// TASK-013, находка Н-1 (docs/security/TASK-011.md): линтер ловит вставку разметки
// и выполнение кода из строки в коде кабинета. Правила проверяются на временном тексте
// с путём внутри apps/cabinet/src: lintText файл на диске не создаёт.
// Первая строка файла: ESLint работает в Node, браузерное окружение тестов ему не нужно.

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const tsFile = 'apps/cabinet/src/__lint_probe__.ts';
const vueFile = 'apps/cabinet/src/__LintProbe__.vue';

describe('правила ESLint кабинета (Н-1)', () => {
  let eslint: ESLint;

  // Первый lintText загружает парсеры и настройки, это дольше обычного предела теста.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: repoRoot });
    await eslint.lintText('export {};\n', { filePath: join(repoRoot, tsFile) });
  }, 120_000);

  // Имена правил, которые сработали на тексте.
  async function rulesHit(code: string, filePath: string): Promise<string[]> {
    const [result] = await eslint.lintText(code, { filePath: join(repoRoot, filePath) });
    return (result?.messages ?? []).map((message) => message.ruleId ?? `fatal: ${message.message}`);
  }

  const declarations =
    'declare const el: HTMLElement; declare const t: string; declare const range: Range;\n' +
    'export const used = [el, t, range];\n';

  it.each([
    ['el.innerHTML = t', 'el.innerHTML = t;', 'no-restricted-properties'],
    ['el.outerHTML = t', 'el.outerHTML = t;', 'no-restricted-properties'],
    ["el['innerHTML'] = t", "el['innerHTML'] = t;", 'no-restricted-properties'],
    ['el[`innerHTML`] = t', 'el[`innerHTML`] = t;', 'no-restricted-properties'],
    [
      'iframe.srcdoc = t',
      'declare const f: HTMLIFrameElement; f.srcdoc = t;',
      'no-restricted-properties',
    ],
    ['insertAdjacentHTML', "el.insertAdjacentHTML('beforeend', t);", 'no-restricted-properties'],
    ['document.write', 'document.write(t);', 'no-restricted-properties'],
    ['document.writeln', 'document.writeln(t);', 'no-restricted-properties'],
    ['createContextualFragment', 'range.createContextualFragment(t);', 'no-restricted-properties'],
    ['eval', 'eval(t);', 'no-eval'],
    ['window.eval', 'window.eval(t);', 'no-eval'],
    ['new Function', "export const f = new Function('a', t);", 'no-new-func'],
    ['setTimeout со строкой', "setTimeout('alert(1)', 10);", 'no-implied-eval'],
    ['setInterval со строкой', "setInterval('alert(' + t + ')', 10);", 'no-implied-eval'],
    ['адрес javascript:', "location.href = 'javascript:alert(1)';", 'no-script-url'],
    [
      'объект { innerHTML } для h()',
      'export const props = { innerHTML: t };',
      'no-restricted-syntax',
    ],
    [
      "объект { 'outerHTML': t }",
      "export const props = { 'outerHTML': t };",
      'no-restricted-syntax',
    ],
    [
      'Object.assign(el, { innerHTML })',
      'Object.assign(el, { innerHTML: t });',
      'no-restricted-syntax',
    ],
    ['объект { srcdoc }', 'export const props = { srcdoc: t };', 'no-restricted-syntax'],
    ['import() по переменной', 'export const m = import(t);', 'no-restricted-syntax'],
  ])('.ts: %s', async (_name, code, rule) => {
    expect(await rulesHit(declarations + code + '\n', tsFile)).toContain(rule);
  });

  // Файл .vue: блок script объявляет t, шаблон проверяется.
  function vueProbe(template: string): string {
    return `<script setup lang="ts">\nconst t = 'x';\n</script>\n\n<template>\n  ${template}\n</template>\n`;
  }

  it.each([
    ['v-html', '<div v-html="t"></div>', 'vue/no-v-html'],
    [':innerHTML', '<div :innerHTML="t"></div>', 'vue/no-restricted-v-bind'],
    ['v-bind:outerHTML', '<div v-bind:outerHTML="t"></div>', 'vue/no-restricted-v-bind'],
    ['.innerHTML (свойство)', '<div .innerHTML="t"></div>', 'vue/no-restricted-v-bind'],
    [':srcdoc', '<iframe :srcdoc="t"></iframe>', 'vue/no-restricted-v-bind'],
    ['v-bind="{ innerHTML }"', '<div v-bind="{ innerHTML: t }"></div>', 'vue/no-restricted-syntax'],
    ['srcdoc строкой', '<iframe srcdoc="<b>x</b>"></iframe>', 'vue/no-restricted-static-attribute'],
    [
      'href="javascript:"',
      '<a href="javascript:alert(1)">{{ t }}</a>',
      'vue/no-restricted-static-attribute',
    ],
    [
      'href=" JaVaScRiPt:"',
      '<a href=" JaVaScRiPt:alert(1)">{{ t }}</a>',
      'vue/no-restricted-static-attribute',
    ],
    [
      ':href со строкой javascript:',
      `<a :href="'javascript:alert(1)'">{{ t }}</a>`,
      'vue/no-restricted-syntax',
    ],
  ])('.vue, шаблон: %s', async (_name, template, rule) => {
    expect(await rulesHit(vueProbe(template), vueFile)).toContain(rule);
  });

  it('.vue, блок script: правила для .ts действуют и там', async () => {
    const code =
      '<script setup lang="ts">\ndeclare const el: HTMLElement;\nel.innerHTML = eval("1");\n</script>\n\n<template>\n  <div></div>\n</template>\n';
    const hit = await rulesHit(code, vueFile);
    expect(hit).toContain('no-restricted-properties');
    expect(hit).toContain('no-eval');
  });

  it('обычный код кабинета правила не задевает', async () => {
    const ts =
      declarations + "el.textContent = t;\nexport const page = import('./pages/LoginPage.vue');\n";
    expect(await rulesHit(ts, tsFile)).toEqual([]);
    const vueCode = vueProbe('<a href="/login" :title="t">{{ t }}</a>');
    expect(await rulesHit(vueCode, vueFile)).toEqual([]);
  });
});
