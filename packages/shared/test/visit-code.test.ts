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
});

describe('generateVisitCode', () => {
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
