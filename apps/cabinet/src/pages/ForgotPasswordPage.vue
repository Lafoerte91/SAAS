<script setup lang="ts">
import { ref } from 'vue';
import { RouterLink } from 'vue-router';
import { emailSchema } from '@saas/shared';
import { requestPasswordReset } from '../api/auth.ts';
import { errorText } from '../api/client.ts';

const email = ref('');
const error = ref('');
const info = ref('');
const busy = ref(false);

async function submit() {
  error.value = '';
  info.value = '';
  const parsed = emailSchema.safeParse(email.value);
  if (!parsed.success) {
    error.value = 'Проверьте адрес почты.';
    return;
  }
  busy.value = true;
  try {
    await requestPasswordReset({ email: parsed.data });
    // Текст одинаковый для любой почты: сервер не раскрывает, кто зарегистрирован.
    info.value =
      'Если такая почта зарегистрирована, мы отправили на неё ссылку. Ссылка действует 1 час.';
  } catch (caught) {
    error.value = errorText(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <h1>Восстановление пароля</h1>
  <p>Укажите почту, на которую зарегистрирован аккаунт. Мы пришлём ссылку для нового пароля.</p>
  <form class="form" novalidate @submit.prevent="submit">
    <label class="field">
      Почта
      <input v-model="email" type="email" autocomplete="email" data-test="email" />
    </label>
    <p v-if="error !== ''" class="error" role="alert" data-test="error">{{ error }}</p>
    <p v-if="info !== ''" class="info" role="status" data-test="info">{{ info }}</p>
    <button type="submit" class="button" :disabled="busy">Прислать ссылку</button>
  </form>
  <p class="links">
    <RouterLink to="/login">Войти</RouterLink>
  </p>
</template>
