<script setup lang="ts">
import { ref } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { loginRequestSchema } from '@saas/shared';
import { login } from '../api/auth.ts';
import { ApiError, errorText } from '../api/client.ts';
import { safeReturnPath } from '../return-path.ts';
import { rememberEmailToVerify, reloadMe } from '../session.ts';

const route = useRoute();
const router = useRouter();

const email = ref('');
const password = ref('');
const error = ref('');
const notVerified = ref(false);
const busy = ref(false);

async function submit() {
  error.value = '';
  notVerified.value = false;
  const parsed = loginRequestSchema.safeParse({ email: email.value, password: password.value });
  if (!parsed.success) {
    error.value = 'Введите почту и пароль.';
    return;
  }
  busy.value = true;
  try {
    await login(parsed.data);
    if ((await reloadMe()) === null) {
      error.value = 'Не удалось открыть кабинет. Попробуйте ещё раз.';
      return;
    }
    await router.push(safeReturnPath(router, route.query['next']));
  } catch (caught) {
    error.value = errorText(caught);
    if (caught instanceof ApiError && caught.code === 'email_not_verified') {
      rememberEmailToVerify(parsed.data.email);
      notVerified.value = true;
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <h1>Вход</h1>
  <form class="form" novalidate @submit.prevent="submit">
    <label class="field">
      Почта
      <input v-model="email" type="email" autocomplete="email" data-test="email" />
    </label>
    <label class="field">
      Пароль
      <input
        v-model="password"
        type="password"
        autocomplete="current-password"
        data-test="password"
      />
    </label>
    <p v-if="error !== ''" class="error" role="alert" data-test="error">{{ error }}</p>
    <p v-if="notVerified">
      <RouterLink to="/check-email">Прислать письмо ещё раз</RouterLink>
    </p>
    <button type="submit" class="button" :disabled="busy">Войти</button>
  </form>
  <p class="links">
    <RouterLink to="/forgot-password">Забыли пароль?</RouterLink>
    <RouterLink to="/register">Регистрация</RouterLink>
  </p>
</template>
