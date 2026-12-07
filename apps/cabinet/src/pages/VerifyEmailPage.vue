<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { verifyEmail } from '../api/auth.ts';
import { errorText } from '../api/client.ts';
import { takeTokenFromAddress } from '../link-token.ts';
import { reloadMe } from '../session.ts';

// Страница ссылки из письма: /verify-email#token=…

const route = useRoute();
const router = useRouter();

const checking = ref(true);
const error = ref('');

onMounted(async () => {
  // Токен убирается из адреса до запроса к серверу.
  const token = await takeTokenFromAddress(router, route);
  if (token === null) {
    error.value = 'В ссылке нет кода подтверждения. Откройте ссылку из письма целиком.';
    checking.value = false;
    return;
  }
  try {
    // Сервер подтверждает почту и сразу открывает сессию (cookie).
    await verifyEmail({ token });
    await reloadMe();
    await router.replace('/');
  } catch (caught) {
    error.value = errorText(caught);
    checking.value = false;
  }
});
</script>

<template>
  <h1>Подтверждение почты</h1>
  <p v-if="checking">Проверяем ссылку…</p>
  <template v-else>
    <p class="error" role="alert" data-test="error">{{ error }}</p>
    <p class="links">
      <RouterLink to="/check-email">Прислать письмо ещё раз</RouterLink>
      <RouterLink to="/login">Войти</RouterLink>
    </p>
  </template>
</template>
