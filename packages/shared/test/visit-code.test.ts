import { describe, expect, it } from 'vitest';
import { generateVisitCode, visitCodeSchema } from '../src/index.ts';

describe('visitCodeSchema', () => {
  it('принимает правильный код', () => {
    const result = visitCodeSchema.safeParse('Ab3dEf7hIj9kLm2N');
    expect(result.success).toBe(true);
  });
  it('отклоняет пустую строку', () => {
    const result = visitCodeSchema.safeParse('');
    expect(result.success).toBe(false);
  });
  it('отклоняет 15 символов', () => {
    const result = visitCodeSchema.safeParse('Ab3dEf7hIj9kLm2');
    expect(result.success).toBe(false);
  });
  it('отклоняет 17 символов', () => {
    const result = visitCodeSchema.safeParse('Ab3dEf7hIj9kLm2NX');
    expect(result.success).toBe(false);
  });
  it('отклоняет пробел', () => {
    const result = visitCodeSchema.safeParse('Ab3dEf7h Ij9kLm2');
    expect(result.success).toBe(false);
  });
  it('отклоняет кириллицу', () => {
    const result = visitCodeSchema.safeParse('Аb3dEf7hIj9kLm2N');
    expect(result.success).toBe(false);
  });
  it('отклоняет подчеркивание', () => {
    const result = visitCodeSchema.safeParse('Ab3dEf7h_j9kLm2N');
    expect(result.success).toBe(false);
  });
  it('отклоняет дефис', () => {
    const result = visitCodeSchema.safeParse('Ab3dEf7h-j9kLm2N');
    expect(result.success).toBe(false);
  });
  it('отклоняет не строку', () => {
    const result = visitCodeSchema.safeParse(12345);
    expect(result.success).toBe(false);
  });
  it('отклоняет перенос строки', () => {
    const result = visitCodeSchema.safeParse('Ab3dEf7hIj9kLm2N\n');
    expect(result.success).toBe(false);
  });

  // Дальше тесты тестировщика. В тестах со строками длина ровно 16,
  // а неправильный ровно один символ: так тест проверяет именно этот символ.
  it('tester: отклоняет перенос строки в середине кода (длина 16)', () => {
    const code = 'Ab3dEf7h\nj9kLm2N';
    expect(code.length).toBe(16);
    const result = visitCodeSchema.safeParse(code);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет табуляцию (длина 16)', () => {
    const code = 'Ab3dEf7h\tj9kLm2N';
    expect(code.length).toBe(16);
    const result = visitCodeSchema.safeParse(code);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет возврат каретки \\r (длина 16)', () => {
    const code = 'Ab3dEf7h\rj9kLm2N';
    expect(code.length).toBe(16);
    const result = visitCodeSchema.safeParse(code);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет неразрывный пробел (длина 16)', () => {
    const code = 'Ab3dEf7h\u00A0j9kLm2N'; // \u00A0 это неразрывный пробел
    expect(code.length).toBe(16);
    const result = visitCodeSchema.safeParse(code);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет арабскую цифру (длина 16)', () => {
    const code = 'Ab3dEf7h\u0660j9kLm2N'; // \u0660 это арабская цифра ноль
    expect(code.length).toBe(16);
    const result = visitCodeSchema.safeParse(code);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет латинскую букву с диакритикой (длина 16)', () => {
    const code = 'Ab3dEf7h\u00E9j9kLm2N'; // \u00E9 это латинская e с ударением
    expect(code.length).toBe(16);
    const result = visitCodeSchema.safeParse(code);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет число из 16 цифр', () => {
    const result = visitCodeSchema.safeParse(1234567890123456);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет null', () => {
    const result = visitCodeSchema.safeParse(null);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет undefined', () => {
    const result = visitCodeSchema.safeParse(undefined);
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет объект с правильным кодом внутри', () => {
    const result = visitCodeSchema.safeParse({ code: 'Ab3dEf7hIj9kLm2N' });
    expect(result.success).toBe(false);
  });
  it('tester: отклоняет массив из 16 символов', () => {
    const chars = 'Ab3dEf7hIj9kLm2N'.split('');
    expect(chars.length).toBe(16);
    const result = visitCodeSchema.safeParse(chars);
    expect(result.success).toBe(false);
  });
});

describe('generateVisitCode', () => {
  it('tester: выдает строку', () => {
    const code = generateVisitCode();
    expect(typeof code).toBe('string');
  });
  it('выдает код длиной 16', () => {
    const code = generateVisitCode();
    expect(code.length).toBe(16);
  });
  it('выдает код, который проходит схему', () => {
    const code = generateVisitCode();
    const result = visitCodeSchema.safeParse(code);
    expect(result.success).toBe(true);
  });
  it('1000 кодов подряд все разные', () => {
    const codes = [];
    for (let i = 1; i <= 1000; i++) {
      codes.push(generateVisitCode());
    }
    const result = new Set(codes);
    expect(result.size).toBe(1000);
  });
  it('все 62 символа встречаются', () => {
    let all = '';
    for (let i = 1; i <= 1000; i++) {
      all += generateVisitCode();
    }
    const result = new Set(all);
    expect(result.size).toBe(62);
  });
});
