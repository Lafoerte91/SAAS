import { reactive, readonly } from 'vue';
import type { MeResponse } from '@saas/shared';
import { fetchMe, switchAccount } from './api/auth.ts';

// Кто вошёл в кабинет: ответ GET /api/me. Хранится только в памяти страницы.
// Сама сессия живёт в cookie HttpOnly, код кабинета её не видит и никуда не сохраняет:
// в localStorage и sessionStorage ничего не пишется (их прочитал бы любой скрипт страницы).

type SessionState = {
  me: MeResponse | null;
  // Растёт при каждом переключении аккаунта. App.vue использует его как ключ страницы:
  // страница создаётся заново, и данные прежнего аккаунта из её состояния пропадают.
  accountVersion: number;
  // Почта, на которую ушло письмо подтверждения: для кнопки «прислать ещё раз».
  emailToVerify: string;
};

const state = reactive<SessionState>({ me: null, accountVersion: 0, emailToVerify: '' });

export const session = readonly(state);

// Данные пользователя: из памяти или с сервера. null: сессии нет (или сервер недоступен).
export async function loadMe(): Promise<MeResponse | null> {
  if (state.me !== null) {
    return state.me;
  }
  try {
    state.me = await fetchMe();
  } catch {
    // Любая ошибка для экрана значит одно: войти заново. Текст ошибки покажет страница входа.
    state.me = null;
  }
  return state.me;
}

// После входа, подтверждения почты или сброса пароля: прежние данные забыть и загрузить новые.
export async function reloadMe(): Promise<MeResponse | null> {
  state.me = null;
  return loadMe();
}

export async function switchToAccount(accountId: string): Promise<void> {
  state.me = await switchAccount(accountId);
  state.accountVersion += 1;
}

export function forgetSession(): void {
  state.me = null;
  state.emailToVerify = '';
}

export function rememberEmailToVerify(email: string): void {
  state.emailToVerify = email;
}
