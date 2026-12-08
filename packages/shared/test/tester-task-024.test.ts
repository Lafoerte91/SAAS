import { describe, expect, it } from 'vitest';
import {
  botResponseSchema,
  botTokenSchema,
  clientBotSchema,
  connectBotRequestSchema,
  updateBotRequestSchema,
} from '../src/index.ts';

// TASK-024, tester: граничные случаи схем ботов.

describe('botTokenSchema: границы', () => {
  it.each([
    ['1 цифра и 20 символов', `1:${'a'.repeat(20)}`],
    ['20 цифр и 200 символов', `${'9'.repeat(20)}:${'Z'.repeat(200)}`],
    ['_ и - во второй части', `5:${'_-'.repeat(10)}`],
  ])('%s: принимается', (_n, value) => {
    expect(botTokenSchema.parse(value)).toBe(value);
  });

  it.each([
    ['19 символов после двоеточия', `1:${'a'.repeat(19)}`],
    ['201 символ после двоеточия', `1:${'a'.repeat(201)}`],
    ['21 цифра', `${'9'.repeat(21)}:${'a'.repeat(30)}`],
    ['два двоеточия', `1:${'a'.repeat(20)}:x`],
    ['знак вопроса', `1:${'a'.repeat(20)}?x=1`],
    ['решётка', `1:${'a'.repeat(20)}#x`],
    ['процент', `1:${'a'.repeat(20)}%2F`],
    ['кириллица', `1:${'а'.repeat(25)}`],
    ['эмодзи', `1:${'a'.repeat(20)}🔑`],
    ['перевод строки внутри', `1:${'a'.repeat(10)}\n${'a'.repeat(10)}`],
    ['нулевой символ', `1:${'a'.repeat(20)}\u0000`],
  ])('%s: отклоняется', (_n, value) => {
    expect(botTokenSchema.safeParse(value).success).toBe(false);
  });

  it.each([null, undefined, 123, {}, []])('не строка (%s): отклоняется', (value) => {
    expect(connectBotRequestSchema.safeParse({ token: value }).success).toBe(false);
  });

  it('текст ошибки для длинного токена без самого токена', () => {
    const value = `1:${'S'.repeat(25)}/secretpart`;
    const result = connectBotRequestSchema.safeParse({ token: value });

    expect(JSON.stringify(result.error?.issues)).not.toContain('secretpart');
  });
});

describe('приветствие: юникод', () => {
  it('эмодзи и <script> принимаются как текст', () => {
    const text = '<script>alert(1)</script> 👋';

    expect(updateBotRequestSchema.parse({ welcomeText: text }).welcomeText).toBe(text);
  });

  it('не строка: отклоняется', () => {
    expect(updateBotRequestSchema.safeParse({ welcomeText: 5 }).success).toBe(false);
    expect(updateBotRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe('ответ с ботом', () => {
  const bot = {
    id: '11111111-1111-4111-8111-111111111111',
    platform: 'telegram',
    username: 'shop_bot',
    status: 'active',
    welcomeText: 'Привет',
    siteIds: [],
    createdAt: '2026-12-08T10:00:00.000Z',
  };

  it('лишние секретные поля отбрасываются', () => {
    const parsed = botResponseSchema.parse({
      bot: { ...bot, tokenEncrypted: 'v1.a.b.c', webhookSecretHash: 'ff', messengerBotId: '1' },
    });

    expect(Object.keys(parsed.bot).sort()).toEqual(Object.keys(bot).sort());
  });

  it.each([
    ['неизвестный статус', { status: 'pending' }],
    ['неизвестная площадка', { platform: 'whatsapp' }],
    ['имя с разметкой', { username: '<b>bot</b>' }],
    ['номер не UUID', { id: '1' }],
  ])('%s: ответ отклоняется', (_n, change) => {
    expect(clientBotSchema.safeParse({ ...bot, ...change }).success).toBe(false);
  });
});
