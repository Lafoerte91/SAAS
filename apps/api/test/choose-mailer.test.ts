import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { chooseMailer } from '../src/modules/auth/choose-mailer.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { SmtpMailer } from '../src/modules/auth/smtp-mailer.ts';
import { productionEnv } from './helpers/production-env.ts';

// TASK-030: какая реализация Mailer работает при заданных настройках.

const PASSWORD = 'smtp-key-very-secret-123';

const mailEnv = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: '587',
  SMTP_USER: '123456',
  SMTP_PASSWORD: PASSWORD,
  SMTP_FROM: 'noreply@example.test',
};

const devEnv = {
  DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
  CABINET_URL: 'https://cabinet.example.test',
};

describe('chooseMailer', () => {
  it('настройки SMTP заданы: SmtpMailer, без предупреждения', () => {
    const chosen = chooseMailer(loadConfig({ ...devEnv, ...mailEnv }));

    expect(chosen.mailer).toBeInstanceOf(SmtpMailer);
    expect(chosen.warning).toBeUndefined();
  });

  it('не заданы, разработка: заглушка MemoryMailer без предупреждения', () => {
    const chosen = chooseMailer(loadConfig(devEnv));

    expect(chosen.mailer).toBeInstanceOf(MemoryMailer);
    expect(chosen.warning).toBeUndefined();
  });

  it('не заданы, NODE_ENV=production: заглушка и предупреждение, что письма не отправляются', () => {
    const chosen = chooseMailer(loadConfig(productionEnv));

    expect(chosen.mailer).toBeInstanceOf(MemoryMailer);
    expect(chosen.warning).toMatch(/письма не отправляются/);
    expect(chosen.warning).toMatch(/SMTP_HOST/);
  });

  it('заданы при NODE_ENV=production: SmtpMailer, без предупреждения', () => {
    const chosen = chooseMailer(loadConfig({ ...productionEnv, ...mailEnv }));

    expect(chosen.mailer).toBeInstanceOf(SmtpMailer);
    expect(chosen.warning).toBeUndefined();
  });

  it('DEV_LETTERS=true без SMTP: страница последних писем показывает письма заглушки', () => {
    const chosen = chooseMailer(loadConfig({ ...devEnv, DEV_LETTERS: 'true' }));

    expect(chosen.devLetters).toBe(chosen.mailer);
  });

  it('DEV_LETTERS не задан: страницы последних писем нет', () => {
    expect(chooseMailer(loadConfig(devEnv)).devLetters).toBeUndefined();
  });

  it('DEV_LETTERS=true вместе с SMTP: письма уходят по SMTP, страницы последних писем нет', () => {
    const chosen = chooseMailer(loadConfig({ ...devEnv, ...mailEnv, DEV_LETTERS: 'true' }));

    expect(chosen.mailer).toBeInstanceOf(SmtpMailer);
    expect(chosen.devLetters).toBeUndefined();
  });

  it('DEV_LETTERS=true при NODE_ENV=production: страницы последних писем нет', () => {
    const chosen = chooseMailer(loadConfig({ ...productionEnv, DEV_LETTERS: 'true' }));

    expect(chosen.devLetters).toBeUndefined();
  });

  it('предупреждение без секретов', () => {
    const chosen = chooseMailer(loadConfig(productionEnv));

    expect(chosen.warning).not.toContain(PASSWORD);
  });
});
