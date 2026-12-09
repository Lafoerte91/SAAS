import { describe, expect, it } from 'vitest';
import { ConfigError, loadDatabaseSettings } from '../src/config.ts';

// TASK-026: команды create-user и migrate читают только адрес базы, без остальных
// настроек сервера. migrate берёт адрес владельца из MIGRATION_DATABASE_URL.

describe('loadDatabaseSettings', () => {
  it('разбирает адрес из переменной с данным именем', () => {
    const settings = loadDatabaseSettings(
      { MIGRATION_DATABASE_URL: 'postgres://saas_owner:p%40ss@db:5432/saas' },
      'MIGRATION_DATABASE_URL',
    );

    expect(settings).toMatchObject({
      host: 'db',
      port: 5432,
      user: 'saas_owner',
      database: 'saas',
    });
    expect(settings.password.reveal()).toBe('p@ss');
  });

  it.each([{}, { DATABASE_URL: '' }])('не задан: понятная ошибка с именем переменной', (env) => {
    expect(() => loadDatabaseSettings(env, 'DATABASE_URL')).toThrow(ConfigError);
    expect(() => loadDatabaseSettings(env, 'DATABASE_URL')).toThrow(/DATABASE_URL: не задана/);
  });

  it('неверный адрес: ошибка без значения (в нём пароль)', () => {
    const env = { DATABASE_URL: 'mysql://u:secret-pass@h/db' };

    expect(() => loadDatabaseSettings(env, 'DATABASE_URL')).toThrow(/DATABASE_URL/);
    expect(() => loadDatabaseSettings(env, 'DATABASE_URL')).not.toThrow(/secret-pass/);
  });
});
