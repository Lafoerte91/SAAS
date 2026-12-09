import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

// TASK-019: настройки кабинета для входа: адрес кабинета (ссылки в письмах),
// список адресов для проверки Origin, название сервиса в письмах.

// Маршруты кабинета без базы не работают, поэтому CABINET_URL задаётся вместе с DATABASE_URL.
const withDatabase = { DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas' };

describe('loadConfig: CABINET_URL, CABINET_ORIGINS, SERVICE_NAME', () => {
  it('CABINET_URL не задан: настроек кабинета нет, маршруты входа не подключаются', () => {
    expect(loadConfig({}).cabinet).toBeUndefined();
  });

  it('CABINET_URL задан: адрес без / на конце, Origin по умолчанию он же, название по умолчанию', () => {
    expect(
      loadConfig({ ...withDatabase, CABINET_URL: 'https://app.example.test/' }).cabinet,
    ).toEqual({
      url: 'https://app.example.test',
      origins: ['https://app.example.test'],
      serviceName: 'Сервис',
      mailLimits: { hourly: 60, daily: 300 },
    });
  });

  it('CABINET_ORIGINS: точный список адресов через запятую', () => {
    const config = loadConfig({
      ...withDatabase,
      CABINET_URL: 'https://app.example.test',
      CABINET_ORIGINS: 'https://app.example.test, http://localhost:5173',
      SERVICE_NAME: '  Мой сервис ',
    });

    expect(config.cabinet).toEqual({
      url: 'https://app.example.test',
      origins: ['https://app.example.test', 'http://localhost:5173'],
      serviceName: 'Мой сервис',
      mailLimits: { hourly: 60, daily: 300 },
    });
  });

  it.each([
    'app.example.test',
    'ftp://app.example.test',
    'https://user:pass@app.example.test',
    'https://app.example.test/cabinet',
    'https://app.example.test/?x=1',
    'https://app.example.test/#x',
  ])('CABINET_URL %s: ошибка с именем переменной, без значения', (value) => {
    expect(() => loadConfig({ ...withDatabase, CABINET_URL: value })).toThrow(ConfigError);
    expect(() => loadConfig({ ...withDatabase, CABINET_URL: value })).toThrow(/CABINET_URL/);
    try {
      loadConfig({ ...withDatabase, CABINET_URL: value });
    } catch (error) {
      expect(String(error)).not.toContain(value);
    }
  });

  it('CABINET_ORIGINS с адресом не того вида: ошибка с именем переменной', () => {
    expect(() =>
      loadConfig({
        ...withDatabase,
        CABINET_URL: 'https://app.example.test',
        CABINET_ORIGINS: 'https://a.test/x',
      }),
    ).toThrow(/CABINET_ORIGINS/);
  });

  it('SERVICE_NAME длиннее 100 символов: ошибка', () => {
    expect(() =>
      loadConfig({
        ...withDatabase,
        CABINET_URL: 'https://app.example.test',
        SERVICE_NAME: 'я'.repeat(101),
      }),
    ).toThrow(/SERVICE_NAME/);
  });

  // TASK-020 (рекомендация reviewer TASK-019): без базы маршруты /api ответили бы 500.
  it('CABINET_URL без DATABASE_URL: ошибка с именами обеих переменных', () => {
    expect(() => loadConfig({ CABINET_URL: 'https://app.example.test' })).toThrow(ConfigError);
    expect(() => loadConfig({ CABINET_URL: 'https://app.example.test' })).toThrow(
      /CABINET_URL.*DATABASE_URL/,
    );
  });
});
