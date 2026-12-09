import { z } from 'zod';
import {
  meResponseSchema,
  publicSettingsResponseSchema,
  type MeResponse,
  type PublicSettingsResponse,
  type emailRequestSchema,
  type linkTokenRequestSchema,
  type loginRequestSchema,
  type registerRequestSchema,
  type resetPasswordRequestSchema,
} from '@saas/shared';
import { apiRequest } from './client.ts';

// Запросы входа в кабинет (маршруты TASK-019, apps/api/src/modules/auth/routes.ts).
// Сессия живёт только в cookie HttpOnly: её ставит и стирает сервер, код кабинета её не видит.

// Ответы без данных: «письмо отправлено» и «готово».
const emailSentSchema = z.object({ status: z.literal('email_sent') });
const okSchema = z.object({ status: z.literal('ok') });

type RegisterRequest = z.output<typeof registerRequestSchema>;
type LoginRequest = z.output<typeof loginRequestSchema>;
type EmailRequest = z.output<typeof emailRequestSchema>;
type LinkTokenRequest = z.output<typeof linkTokenRequestSchema>;
type ResetPasswordRequest = z.output<typeof resetPasswordRequestSchema>;

function postJson<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
  return apiRequest(path, schema, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function register(body: RegisterRequest) {
  return postJson('/api/auth/register', body, emailSentSchema);
}

export function resendVerification(body: EmailRequest) {
  return postJson('/api/auth/resend-verification', body, emailSentSchema);
}

export function verifyEmail(body: LinkTokenRequest) {
  return postJson('/api/auth/verify-email', body, okSchema);
}

export function login(body: LoginRequest) {
  return postJson('/api/auth/login', body, okSchema);
}

export function logout() {
  return postJson('/api/auth/logout', {}, okSchema);
}

export function requestPasswordReset(body: EmailRequest) {
  return postJson('/api/auth/request-password-reset', body, emailSentSchema);
}

export function resetPassword(body: ResetPasswordRequest) {
  return postJson('/api/auth/reset-password', body, okSchema);
}

// Публичные настройки (TASK-032): адрес политики для ссылки у галочки согласия.
// Схема пропускает адрес только https, иначе весь ответ считается непонятным.
export function fetchPublicSettings(): Promise<PublicSettingsResponse> {
  return apiRequest('/api/public-settings', publicSettingsResponseSchema);
}

export function fetchMe(): Promise<MeResponse> {
  return apiRequest('/api/me', meResponseSchema, {}, { ignoreUnauthorized: true });
}

export function switchAccount(accountId: string): Promise<MeResponse> {
  return postJson('/api/me/current-account', { accountId }, meResponseSchema);
}
