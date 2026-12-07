<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { newPasswordSchema } from '@saas/shared';
import { resetPassword } from '../api/auth.ts';
import { errorText } from '../api/client.ts';
import { takeTokenFromAddress } from '../link-token.ts';
import { reloadMe } from '../session.ts';

// Страница ссылки из письма: /reset-password#token=…
// Токен хранится только в памяти страницы до отправки формы.

const route = useRoute();
const router = useRouter();

// 'reading': токен ещё не прочитан; 'missing': в ссылке его нет; 'ready': можно вводить пароль.
const state = ref<'reading' | 'missing' | 'ready'>('reading');
let token = '';
const password = ref('');
const error = ref('');
const busy = ref(false);

onMounted(async () => {
  const found = await takeTokenFromAddress(router, route);
  if (found === null) {
    error.value = 'В ссылке нет кода. Запросите новую ссылку.';
    state.value = 'missing';
    return;
  }
  token = found;
  state.value = 'ready';
});

async function submit() {
  error.value = '';
  const parsed = newPasswordSchema.safeParse(password.value);
  if (!parsed.success) {
    error.value =
      password.value.length < 10 ? 'Пароль не короче 10 символов.' : 'Пароль слишком длинный.';
    return;
  }
  busy.value = true;
  try {
    // Сервер меняет пароль, закрывает все прежние сессии и открывает новую (cookie).
    await resetPassword({ token, password: parsed.data });
    await reloadMe();
    await router.replace('/');
  } catch (caught) {
    error.value = errorText(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <h1>Новый пароль</h1>
  <form v-if="state === 'ready'" class="form" novalidate @submit.prevent="submit">
    <label class="field">
      Новый пароль (не короче 10 символов)
      <input v-model="password" type="password" autocomplete="new-password" data-test="password" />
    </label>
    <p v-if="error !== ''" class="error" role="alert" data-test="error">{{ error }}</p>
    <button type="submit" class="button" :disabled="busy">Сохранить пароль</button>
  </form>
  <p v-else-if="state === 'missing'" class="error" role="alert" data-test="error">{{ error }}</p>
  <p class="links">
    <RouterLink to="/forgot-password">Запросить новую ссылку</RouterLink>
    <RouterLink to="/login">Войти</RouterLink>
  </p>
</template>
