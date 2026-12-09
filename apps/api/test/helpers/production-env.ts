// Полный набор настроек боевого сервера для тестов (TASK-026): при NODE_ENV=production
// без любой из этих переменных сервер не запускается (config.ts, productionProblems).
// Значения выдуманные, ключ шифрования тестовый.
export const PRODUCTION_KEY = 'b2'.repeat(32);

export const productionEnv: Record<string, string> = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://saas_app:pw@db:5432/saas',
  CABINET_URL: 'https://app.example.test',
  CABINET_ORIGINS: 'https://app.example.test',
  PUBLIC_URL: 'https://app.example.test',
  BOT_TOKEN_ENCRYPTION_KEY: PRODUCTION_KEY,
  TRUST_PROXY: '172.31.240.10',
};
