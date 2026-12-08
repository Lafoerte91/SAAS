<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import type { ChatSummary } from '@saas/shared';
import { fetchChats } from '../api/chats.ts';
import { errorText } from '../api/client.ts';
import { messageText, visitorTitle, visitSource } from '../chat-format.ts';
import { formatDateTime } from '../format.ts';

// Страница «Чаты» (ТЗ 7.5, 7.6, 7.10; TASK-025): чаты посетителей с ботами, новые сверху.
// Имена, тексты и источники выводятся только через {{ }}: Vue вставляет их как текст.

const chats = ref<ChatSummary[]>([]);
const nextCursor = ref<string | null>(null);
const loading = ref(true);
const loadingMore = ref(false);
const pageError = ref('');

const platformNames = { telegram: 'Telegram', max: 'MAX' } as const;

async function load() {
  try {
    const page = await fetchChats();
    chats.value = page.chats;
    nextCursor.value = page.nextCursor;
  } catch (caught) {
    pageError.value = errorText(caught);
  } finally {
    loading.value = false;
  }
}

async function loadMore() {
  if (nextCursor.value === null) {
    return;
  }
  loadingMore.value = true;
  pageError.value = '';
  try {
    const page = await fetchChats(nextCursor.value);
    // Чат мог сдвинуться между страницами (пришло сообщение): повторы не добавляем.
    const known = new Set(chats.value.map((chat) => chat.id));
    chats.value = [...chats.value, ...page.chats.filter((chat) => !known.has(chat.id))];
    nextCursor.value = page.nextCursor;
  } catch (caught) {
    pageError.value = errorText(caught);
  } finally {
    loadingMore.value = false;
  }
}

onMounted(load);
</script>

<template>
  <h1>Чаты</h1>
  <p v-if="pageError !== ''" class="error" role="alert" data-test="page-error">{{ pageError }}</p>
  <p v-if="loading">Загружаем…</p>
  <template v-else>
    <div v-if="chats.length === 0 && pageError === ''" class="empty" data-test="chats-empty">
      <p>Чатов пока нет. Они появятся, когда посетители напишут вашему боту.</p>
      <p>
        Подключите бота на странице <RouterLink to="/bots">«Боты»</RouterLink> и поставьте виджет на
        сайт (страница <RouterLink to="/sites">«Сайты»</RouterLink>).
      </p>
    </div>
    <ul class="chat-list">
      <li v-for="chat in chats" :key="chat.id" class="chat-row" data-test="chat-row">
        <RouterLink :to="{ name: 'chat', params: { chatId: chat.id } }" class="chat-link">
          <span class="chat-head">
            <span class="visitor">{{ visitorTitle(chat) }}</span>
            <span v-if="chat.hasUnread" class="unread" data-test="chat-unread">новое</span>
            <span class="time">{{ formatDateTime(chat.lastMessageAt) }}</span>
          </span>
          <span class="last-message">
            {{ chat.lastMessage === null ? '' : messageText(chat.lastMessage) }}
          </span>
          <span class="meta">
            {{ platformNames[chat.platform] }} · @{{ chat.botUsername }} ·
            <template v-if="chat.lastVisit !== null">{{ chat.lastVisit.siteDomain }} · </template>
            {{ visitSource(chat.lastVisit) }}
          </span>
        </RouterLink>
      </li>
    </ul>
    <button
      v-if="nextCursor !== null"
      type="button"
      class="button"
      :disabled="loadingMore"
      data-test="load-more"
      @click="loadMore"
    >
      Показать ещё
    </button>
  </template>
</template>

<style scoped>
.chat-list {
  padding: 0;
  margin: 0 0 16px;
  list-style: none;
}

.chat-row {
  border-bottom: 1px solid #e5e7eb;
}

.chat-link {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 0;
  color: inherit;
  text-decoration: none;
  overflow-wrap: anywhere;
}

.chat-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
}

.visitor {
  font-weight: 600;
}

.unread {
  padding: 0 6px;
  font-size: 0.85rem;
  color: #fff;
  background: #2563eb;
  border-radius: 8px;
}

.time,
.meta {
  color: #6b7280;
}

.time {
  margin-left: auto;
}

.last-message {
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
</style>
