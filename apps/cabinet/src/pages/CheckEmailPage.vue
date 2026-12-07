<script setup lang="ts">
import { ref } from 'vue';
import { RouterLink } from 'vue-router';
import { emailSchema } from '@saas/shared';
import { resendVerification } from '../api/auth.ts';
import { errorText } from '../api/client.ts';
import { rememberEmailToVerify, session } from '../session.ts';

// Почта из регистрации или входа. Страницу открыли напрямую (или обновили): поле почты.
const knownEmail = session.emailToVerify;
const email = ref(knownEmail);
const error = ref('');
const info = ref('');
const busy = ref(false);

async function resend() {
  error.value = '';
  info.value = '';
  const parsed = emailSchema.safeParse(email.value);
  if (!parsed.success) {
    error.value = 'Проверьте адрес почты.';
    return;
  }
  busy.value = true;
  try {
    await resendVerification({ email: parsed.data });
    rememberEmailToVerify(parsed.data);
    info.value = 'Письмо отправлено ещё раз.';
  } catch (caught) {
    error.value = errorText(caught);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <h1>Подтвердите почту</h1>
  <p v-if="knownEmail !== ''">
    Мы отправили письмо на <strong>{{ knownEmail }}</strong>. Откройте ссылку из письма, она
    действует 24 часа.
  </p>
  <p v-else>Откройте ссылку из письма, она действует 24 часа.</p>
  <p>Письма нет? Проверьте папку «Спам» или пришлите письмо ещё раз.</p>
  <form class="form" novalidate @submit.prevent="resend">
    <label v-if="knownEmail === ''" class="field">
      Почта
      <input v-model="email" type="email" autocomplete="email" data-test="email" />
    </label>
    <p v-if="error !== ''" class="error" role="alert" data-test="error">{{ error }}</p>
    <p v-if="info !== ''" class="info" role="status" data-test="info">{{ info }}</p>
    <button type="submit" class="button" :disabled="busy">Прислать письмо ещё раз</button>
  </form>
  <p class="links">
    <RouterLink to="/login">Войти</RouterLink>
  </p>
</template>
