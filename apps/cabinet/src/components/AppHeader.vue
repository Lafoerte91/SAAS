<script setup lang="ts">
import { ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { logout } from '../api/auth.ts';
import { errorText } from '../api/client.ts';
import { forgetSession, session, switchToAccount } from '../session.ts';

// Рабочее название: имя сервиса владелец ещё не утвердил.
const serviceName = 'Виджет и аналитика';

const router = useRouter();
const error = ref('');

async function onAccountChange(event: Event) {
  const select = event.target as HTMLSelectElement;
  error.value = '';
  try {
    await switchToAccount(select.value);
    await router.push('/');
  } catch (caught) {
    error.value = errorText(caught);
    // Сервер не переключил: вернуть в списке текущий аккаунт.
    select.value = session.me?.currentAccount?.accountId ?? '';
  }
}

async function onLogout() {
  error.value = '';
  try {
    await logout();
  } catch (caught) {
    error.value = errorText(caught);
    return;
  }
  forgetSession();
  await router.push({ name: 'login' });
}
</script>

<template>
  <header class="header">
    <RouterLink to="/" class="service-name" data-test="service-name">{{ serviceName }}</RouterLink>
    <div class="account-switcher" data-test="account-switcher">
      <template v-if="session.me !== null">
        <RouterLink to="/chats" class="nav-link" data-test="nav-chats">Чаты</RouterLink>
        <RouterLink to="/sites" class="nav-link" data-test="nav-sites">Сайты</RouterLink>
        <RouterLink to="/bots" class="nav-link" data-test="nav-bots">Боты</RouterLink>
        <select
          v-if="session.me.accounts.length > 1"
          class="account-select"
          aria-label="Аккаунт"
          data-test="account-select"
          :value="session.me.currentAccount?.accountId ?? ''"
          @change="onAccountChange"
        >
          <option
            v-for="account in session.me.accounts"
            :key="account.accountId"
            :value="account.accountId"
          >
            {{ account.name }}
          </option>
        </select>
        <span v-else>{{ session.me.currentAccount?.name }}</span>
        <span class="user-email">{{ session.me.user.email }}</span>
        <button type="button" class="logout" data-test="logout" @click="onLogout">Выйти</button>
      </template>
    </div>
    <p v-if="error !== ''" class="header-error" role="alert" data-test="header-error">
      {{ error }}
    </p>
  </header>
</template>

<style scoped>
.header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  background: #1f2937;
  color: #fff;
}

.service-name {
  color: inherit;
  font-weight: 600;
  text-decoration: none;
}

.account-switcher {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.nav-link {
  color: inherit;
}

.account-select {
  max-width: 100%;
  font-size: 1rem;
}

.user-email {
  overflow-wrap: anywhere;
  color: #d1d5db;
}

.logout {
  font-size: 1rem;
}

.header-error {
  flex-basis: 100%;
  margin: 0;
  color: #fecaca;
}
</style>
