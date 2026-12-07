<script setup lang="ts">
import { ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { emailSchema, newPasswordSchema } from '@saas/shared';
import { register } from '../api/auth.ts';
import { errorText } from '../api/client.ts';
import { rememberEmailToVerify } from '../session.ts';

const router = useRouter();

const email = ref('');
const password = ref('');
const error = ref('');
const busy = ref(false);

// Проверка до запроса по тем же схемам, что и на сервере: подсказка сразу и своим текстом.
function checkForm(): { email: string; password: string } | string {
  const parsedEmail = emailSchema.safeParse(email.value);
  if (!parsedEmail.success) {
    return 'Проверьте адрес почты.';
  }
  const parsedPassword = newPasswordSchema.safeParse(password.value);
  if (!parsedPassword.success) {
    return password.value.length < 10 ? 'Пароль не короче 10 символов.' : 'Пароль слишком длинный.';
  }
  return { email: parsedEmail.data, password: parsedPassword.data };
}

async function submit() {
  error.value = '';
  const form = checkForm();
  if (typeof form === 'string') {
    error.value = form;
    return;
  }
  busy.value = true;
  try {
    // Ответ одинаковый, занята почта или нет: сервер не раскрывает, кто зарегистрирован.
    await register(form);
    rememberEmailToVerify(form.email);
    await router.push({ name: 'check-email' });
  } catch (caught) {
    error.value = errorText(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <h1>Регистрация</h1>
  <form class="form" novalidate @submit.prevent="submit">
    <label class="field">
      Почта
      <input v-model="email" type="email" autocomplete="email" data-test="email" />
    </label>
    <label class="field">
      Пароль (не короче 10 символов)
      <input v-model="password" type="password" autocomplete="new-password" data-test="password" />
    </label>
    <p v-if="error !== ''" class="error" role="alert" data-test="error">{{ error }}</p>
    <button type="submit" class="button" :disabled="busy">Зарегистрироваться</button>
  </form>
  <p class="links">
    <RouterLink to="/login">Уже есть аккаунт? Войти</RouterLink>
  </p>
</template>
