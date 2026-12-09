import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, privacyPolicyWarning } from '../src/config.ts';
import { productionEnv } from './helpers/production-env.ts';

// TASK-032: адрес политики обработки данных и обозначение её редакции.
// Доходят до кабинета через настройки кабинета (CabinetSettings → ApiSettings → AuthSettings).

const cabinetEnv = {
  DATABASE_URL: 'postgres://saas_app:pw@127.0.0.1:5432/saas',
  CABINET_URL: 'https://app.example.test',
};

function configErrorText(env: Record<string, string>): string {
  try {
    loadConfig(env);
    return '';
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error instanceof Error ? error.message : '';
  }
}

describe('loadConfig: PRIVACY_POLICY_URL, PRIVACY_POLICY_VERSION', () => {
  it('заданы: попадают в настройки кабинета', () => {
    const cabinet = loadConfig({
      ...cabinetEnv,
      PRIVACY_POLICY_URL: ' https://example.test/privacy ',
      PRIVACY_POLICY_VERSION: ' 2026-12-09 ',
    }).cabinet;

    expect(cabinet?.privacyPolicyUrl).toBe('https://example.test/privacy');
    expect(cabinet?.privacyPolicyVersion).toBe('2026-12-09');
  });

  it('не заданы: полей нет', () => {
    const cabinet = loadConfig(cabinetEnv).cabinet;

    expect(cabinet).not.toHaveProperty('privacyPolicyUrl');
    expect(cabinet).not.toHaveProperty('privacyPolicyVersion');
  });

  it.each([
    'http://example.test/privacy',
    'javascript:alert(1)',
    'example.test/privacy',
    'https://user:pass@example.test/privacy',
  ])('PRIVACY_POLICY_URL %s: ошибка с именем переменной, без значения', (value) => {
    const text = configErrorText({ ...cabinetEnv, PRIVACY_POLICY_URL: value });

    expect(text).toContain('PRIVACY_POLICY_URL');
    expect(text).not.toContain(value);
  });

  it('PRIVACY_POLICY_VERSION с переводом строки или длиннее 100: ошибка', () => {
    expect(configErrorText({ ...cabinetEnv, PRIVACY_POLICY_VERSION: 'a\nb' })).toContain(
      'PRIVACY_POLICY_VERSION',
    );
    expect(configErrorText({ ...cabinetEnv, PRIVACY_POLICY_VERSION: 'я'.repeat(101) })).toContain(
      'PRIVACY_POLICY_VERSION',
    );
  });
});

describe('privacyPolicyWarning: предупреждение при запуске', () => {
  it('боевой сервер без настроек политики: предупреждение с именами обеих переменных', () => {
    const warning = privacyPolicyWarning(loadConfig(productionEnv));

    expect(warning).toContain('PRIVACY_POLICY_URL');
    expect(warning).toContain('PRIVACY_POLICY_VERSION');
  });

  it('боевой сервер без одной из настроек: только её имя', () => {
    const warning = privacyPolicyWarning(
      loadConfig({ ...productionEnv, PRIVACY_POLICY_URL: 'https://example.test/privacy' }),
    );

    expect(warning).toContain('PRIVACY_POLICY_VERSION');
    expect(warning).not.toContain('PRIVACY_POLICY_URL');
  });

  it('боевой сервер с настройками: предупреждения нет', () => {
    const config = loadConfig({
      ...productionEnv,
      PRIVACY_POLICY_URL: 'https://example.test/privacy',
      PRIVACY_POLICY_VERSION: '2026-12-09',
    });

    expect(privacyPolicyWarning(config)).toBeUndefined();
  });

  it('разработка без настроек: предупреждения нет, галочка показывается без ссылки', () => {
    expect(privacyPolicyWarning(loadConfig(cabinetEnv))).toBeUndefined();
  });
});
