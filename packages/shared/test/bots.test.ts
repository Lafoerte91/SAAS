import { describe, expect, it } from 'vitest';
import {
  botListResponseSchema,
  botSitesRequestSchema,
  botTokenSchema,
  botWelcomeLimits,
  connectBotRequestSchema,
  defaultWelcomeText,
  updateBotRequestSchema,
} from '../src/index.ts';

// TASK-024: схемы ботов клиента (кабинет и сервер).

const TOKEN = '110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

describe('botTokenSchema', () => {
  it('токен вида из документации Telegram принимается, пробелы по краям убираются', () => {
    expect(botTokenSchema.parse(TOKEN)).toBe(TOKEN);
    expect(botTokenSchema.parse(`  ${TOKEN}\n`)).toBe(TOKEN);
  });

  it.each([
    ['пусто', ''],
    ['без двоеточия', '110201543AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'],
    ['буквы до двоеточия', 'abc:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'],
    ['короткая вторая часть', '110201543:AAH'],
    ['пробел внутри', '110201543:AAHdqTcvCH1v GWJxfSeofSAs0K5PALDsaw'],
    ['косая черта (попала бы в адрес запроса)', '110201543:AAHdqTcvCH1vGWJ/../xfSeofSAs0K5PALDsaw'],
    ['адрес вместо токена', 'https://t.me/some_bot'],
    ['слишком длинный', `1:${'A'.repeat(300)}`],
  ])('%s: отклоняется', (_name, value) => {
    expect(botTokenSchema.safeParse(value).success).toBe(false);
  });

  it('текст ошибки не содержит сам токен', () => {
    const value = '110201543:AAH';
    const result = connectBotRequestSchema.safeParse({ token: value });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain(value);
  });
});

describe('приветствие', () => {
  it('по умолчанию непустое и в пределе', () => {
    expect(defaultWelcomeText.length).toBeGreaterThan(0);
    expect(defaultWelcomeText.length).toBeLessThanOrEqual(botWelcomeLimits.max);
  });

  it('пробелы по краям убираются, пустое и длиннее предела отклоняются', () => {
    expect(updateBotRequestSchema.parse({ welcomeText: '  Привет  ' })).toEqual({
      welcomeText: 'Привет',
    });
    expect(updateBotRequestSchema.safeParse({ welcomeText: '   ' }).success).toBe(false);
    const long = 'я'.repeat(botWelcomeLimits.max + 1);
    expect(updateBotRequestSchema.safeParse({ welcomeText: long }).success).toBe(false);
    const max = 'я'.repeat(botWelcomeLimits.max);
    expect(updateBotRequestSchema.parse({ welcomeText: max }).welcomeText).toBe(max);
  });
});

describe('привязка к сайтам', () => {
  const site = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

  it('список номеров сайтов, повторы убираются, номера в нижнем регистре', () => {
    const upper = 'AAAAAAAA-0000-4000-8000-000000000000';
    expect(botSitesRequestSchema.parse({ siteIds: [site(1), site(1), upper] })).toEqual({
      siteIds: [site(1), upper.toLowerCase()],
    });
    expect(botSitesRequestSchema.parse({ siteIds: [] })).toEqual({ siteIds: [] });
  });

  it('не UUID и больше 50 номеров: отклоняется', () => {
    expect(botSitesRequestSchema.safeParse({ siteIds: ['1'] }).success).toBe(false);
    const many = Array.from({ length: 51 }, (_, index) => site(index));
    expect(botSitesRequestSchema.safeParse({ siteIds: many }).success).toBe(false);
  });
});

describe('ответ со списком ботов', () => {
  it('без токена и секрета: лишние поля отбрасываются', () => {
    const parsed = botListResponseSchema.parse({
      enabled: true,
      bots: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          platform: 'telegram',
          username: 'shop_bot',
          status: 'active',
          welcomeText: 'Здравствуйте',
          siteIds: [],
          createdAt: '2026-12-08T10:00:00.000Z',
          token: TOKEN,
        },
      ],
    });

    expect(JSON.stringify(parsed)).not.toContain(TOKEN);
  });
});
