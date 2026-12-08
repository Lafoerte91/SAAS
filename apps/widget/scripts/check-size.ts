import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

// Проверка собранного скрипта виджета после vite build (ТЗ 7.1):
// - не больше 50 КБ в сжатом виде (gzip);
// - нет глобальной переменной: код целиком внутри одной функции (IIFE), сайт клиента
//   не получает новых имён в window.

const LIMIT_BYTES = 50 * 1024;
const file = new URL('../dist/widget.js', import.meta.url);

const script = readFileSync(file);
const gzipBytes = gzipSync(script, { level: 9 }).length;
const kb = (bytes: number) => (bytes / 1024).toFixed(1);

console.log(
  `widget.js: ${kb(script.length)} КБ, в gzip ${kb(gzipBytes)} КБ (предел ${kb(LIMIT_BYTES)} КБ)`,
);

const problems: string[] = [];
if (gzipBytes > LIMIT_BYTES) {
  problems.push(`скрипт больше предела: ${kb(gzipBytes)} КБ в gzip`);
}
// Первая значащая строка должна начинать функцию, а не объявлять переменную.
const text = script.toString('utf8').trimStart();
if (!/^(\(function|\(\(\)|!function|\(\s*\(\s*\)\s*=>)/.test(text)) {
  problems.push('сборка начинается не с IIFE: возможна глобальная переменная');
}
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
