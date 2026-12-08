import { describe, expect, it } from 'vitest';
import {
  chatCursorSchema,
  chatMessageSchema,
  clientKeySchema,
  replyTextSchema,
  sendReplyRequestSchema,
} from '../src/index.ts';

// TASK-025 (tester): схемы ответа менеджера и курсора на границах.

const ID = '11111111-1111-4111-8111-111111111111';

describe('текст ответа', () => {
  it.each([
    ['пусто', ''],
    ['пробелы', '   '],
    ['переводы строк', '\n\r\n\t'],
    ['неразрывные пробелы', '  '],
  ])('%s: отклоняется', (_name, text) => {
    expect(replyTextSchema.safeParse(text).success).toBe(false);
  });

  it('один символ после обрезки краёв: принимается', () => {
    expect(replyTextSchema.parse('  я  ')).toBe('я');
  });

  // Зафиксировано: длина считается в кодовых точках Unicode (Zod 4), не в единицах UTF-16.
  it('эмодзи: 4096 кодовых точек принимается, 4097 нет', () => {
    expect(replyTextSchema.safeParse('😀'.repeat(4096)).success).toBe(true);
    expect(replyTextSchema.safeParse('😀'.repeat(4097)).success).toBe(false);
  });

  it('смешанный текст ровно 4096 точек: принимается', () => {
    const text = 'a'.repeat(2048) + '😀'.repeat(2048);
    expect([...text]).toHaveLength(4096);
    expect(replyTextSchema.safeParse(text).success).toBe(true);
    expect(replyTextSchema.safeParse(text + 'b').success).toBe(false);
  });

  it('ошибка текста — понятная фраза, без кода', () => {
    const result = replyTextSchema.safeParse('');
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('4096');
  });

  it('лишние поля тела отбрасываются', () => {
    const parsed = sendReplyRequestSchema.parse({
      text: 'да',
      clientKey: 'AbCdEfGhIjKlMnOp',
      accountId: ID,
      chatId: '999',
    });
    expect(parsed).toEqual({ text: 'да', clientKey: 'AbCdEfGhIjKlMnOp' });
  });
});

describe('ключ повтора', () => {
  it.each(['a'.repeat(16), 'a'.repeat(64), 'Ab_-09'.repeat(4)])('%s: принимается', (key) => {
    expect(clientKeySchema.safeParse(key).success).toBe(true);
  });

  it.each(['a'.repeat(15), 'a'.repeat(65), 'a'.repeat(15) + '.', 'a'.repeat(15) + '\n', ''])(
    '%j: отклоняется',
    (key) => {
      expect(clientKeySchema.safeParse(key).success).toBe(false);
    },
  );
});

describe('курсор', () => {
  it.each([`0_${ID}`, `${'9'.repeat(18)}_${ID}`])('%s: принимается', (cursor) => {
    expect(chatCursorSchema.safeParse(cursor).success).toBe(true);
  });

  it.each([
    `1_${ID}\n`,
    ` 1_${ID}`,
    `1__${ID}`,
    `1.5_${ID}`,
    `+1_${ID}`,
    `1_${ID.replaceAll('-', '')}`,
    'MTIzX2FiYw==',
  ])('%j: отклоняется', (cursor) => {
    expect(chatCursorSchema.safeParse(cursor).success).toBe(false);
  });
});

describe('сообщение', () => {
  it('неизвестный код ошибки доставки отклоняется', () => {
    expect(
      chatMessageSchema.safeParse({
        id: ID,
        direction: 'out',
        type: 'text',
        text: 'x',
        fileName: null,
        status: 'failed',
        error: 'Forbidden: bot was blocked',
        visitId: null,
        createdAt: '2026-12-08T10:00:00.000Z',
      }).success,
    ).toBe(false);
  });
});
