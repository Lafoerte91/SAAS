import { describe, expect, it } from 'vitest';
import { parseStartPayload } from '../src/index.ts';

// Правильный код из 16 символов. Каждый плохой пример ниже получен из правильной строки
// 'u_Ab3dEf7hIj9kLm2N' изменением ровно одного признака.
const CODE = 'Ab3dEf7hIj9kLm2N';

describe('parseStartPayload: правильные строки', () => {
  it('разбирает визит с сайта (v_)', () => {
    expect(parseStartPayload(`v_${CODE}`)).toEqual({ kind: 'visit', code: CODE });
  });
  it('разбирает трекинг-ссылку (l_)', () => {
    expect(parseStartPayload(`l_${CODE}`)).toEqual({ kind: 'link', code: CODE });
  });
  it('разбирает привязку пользователя кабинета (u_)', () => {
    expect(parseStartPayload(`u_${CODE}`)).toEqual({ kind: 'user', code: CODE });
  });
});

describe('parseStartPayload: плохие строки', () => {
  it('отклоняет строку без приставки', () => {
    expect(parseStartPayload(CODE)).toBeNull();
  });
  it('отклоняет неизвестную приставку', () => {
    expect(parseStartPayload(`x_${CODE}`)).toBeNull();
  });
  it('отклоняет приставку заглавной буквой', () => {
    expect(parseStartPayload(`U_${CODE}`)).toBeNull();
  });
  it('отклоняет приставку без кода', () => {
    expect(parseStartPayload('u_')).toBeNull();
  });
  it('отклоняет код на символ короче', () => {
    expect(parseStartPayload('u_Ab3dEf7hIj9kLm2')).toBeNull();
  });
  it('отклоняет запрещённый символ внутри кода при длине 16', () => {
    expect(parseStartPayload('u_Ab3dEf7h_j9kLm2N')).toBeNull();
  });
  it('отклоняет две приставки подряд', () => {
    expect(parseStartPayload(`u_u_${CODE}`)).toBeNull();
  });
  it('отклоняет пробел в начале', () => {
    expect(parseStartPayload(` u_${CODE}`)).toBeNull();
  });
  it('отклоняет пробел в конце', () => {
    expect(parseStartPayload(`u_${CODE} `)).toBeNull();
  });
  it('отклоняет перевод строки в начале', () => {
    expect(parseStartPayload(`\nu_${CODE}`)).toBeNull();
  });
  it('отклоняет перевод строки в конце', () => {
    expect(parseStartPayload(`u_${CODE}\n`)).toBeNull();
  });
  it('отклоняет табуляцию в начале', () => {
    expect(parseStartPayload(`\tu_${CODE}`)).toBeNull();
  });
  it('отклоняет пробел между приставкой и кодом', () => {
    expect(parseStartPayload(`u_ ${CODE}`)).toBeNull();
  });
  // Полноширинная «Ａ» (U+FF21) после normalize('NFKC') стала бы обычной «A»:
  // тест ловит нормализацию строки перед схемой (Б-2).
  it('отклоняет похожую букву Юникода вместо латинской', () => {
    expect(parseStartPayload('u_Ａb3dEf7hIj9kLm2N')).toBeNull();
  });
});

// tester: плохой код проверяется для каждой приставки, а не только для u_. Каждый пример
// получен из правильной строки с той же приставкой изменением ровно одного признака.
describe('parseStartPayload: плохой код с приставками v_ и l_', () => {
  it('tester: отклоняет код на символ короче с приставкой v_', () => {
    expect(parseStartPayload('v_Ab3dEf7hIj9kLm2')).toBeNull();
  });
  it('tester: отклоняет запрещённый символ внутри кода с приставкой v_', () => {
    expect(parseStartPayload('v_Ab3dEf7h_j9kLm2N')).toBeNull();
  });
  it('tester: отклоняет код на символ короче с приставкой l_', () => {
    expect(parseStartPayload('l_Ab3dEf7hIj9kLm2')).toBeNull();
  });
  it('tester: отклоняет запрещённый символ внутри кода с приставкой l_', () => {
    expect(parseStartPayload('l_Ab3dEf7h_j9kLm2N')).toBeNull();
  });
});

// tester: лишний символ взят из разрешённых (буква), поэтому отличие от правильной строки
// одно: длина 17 вместо 16.
describe('parseStartPayload: код на символ длиннее', () => {
  it('tester: отклоняет код на символ длиннее с приставкой u_', () => {
    expect(parseStartPayload(`u_${CODE}Z`)).toBeNull();
  });
  it('tester: отклоняет код на символ длиннее с приставкой v_', () => {
    expect(parseStartPayload(`v_${CODE}Z`)).toBeNull();
  });
  it('tester: отклоняет код на символ длиннее с приставкой l_', () => {
    expect(parseStartPayload(`l_${CODE}Z`)).toBeNull();
  });
});

describe('parseStartPayload: не строка', () => {
  it('отклоняет число', () => {
    expect(parseStartPayload(241)).toBeNull();
  });
  it('отклоняет null', () => {
    expect(parseStartPayload(null)).toBeNull();
  });
  it('отклоняет undefined', () => {
    expect(parseStartPayload(undefined)).toBeNull();
  });
  it('отклоняет объект', () => {
    expect(parseStartPayload({ text: `u_${CODE}` })).toBeNull();
  });
});
