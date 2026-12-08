<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import {
  replyTextLimits,
  replyTextSchema,
  type ChatDetailResponse,
  type ChatMessage,
} from '@saas/shared';
import { fetchChat, fetchMessages, markChatRead, sendReply } from '../api/chats.ts';
import { errorText } from '../api/client.ts';
import {
  deliveryText,
  messageText,
  newClientKey,
  visitorTitle,
  visitSource,
} from '../chat-format.ts';
import ChatVisits from '../components/ChatVisits.vue';
import { formatDateTime } from '../format.ts';

// Страница чата (ТЗ 7.5, 7.6, решение В-11; TASK-025): история, «Откуда пришёл», ответ.
// Все тексты посетителя и менеджера выводятся только через {{ }}: Vue вставляет их как текст.
//
// Новые сообщения и статусы доставки: опрос сервера раз в 5 секунд, пока страница открыта
// и вкладка видна (решение TASK-025: без WebSocket в первой версии). Скрытая вкладка
// не опрашивает; когда вкладку снова открыли, опрос идёт сразу.

const POLL_INTERVAL_MS = 5000;

const props = defineProps<{ chatId: string }>();

const detail = ref<ChatDetailResponse | null>(null);
// На экране от старых к новым; сервер отдаёт страницы от новых к старым.
const messages = ref<ChatMessage[]>([]);
const olderCursor = ref<string | null>(null);
const loading = ref(true);
const loadingOlder = ref(false);
const pageError = ref('');

const text = ref('');
const sending = ref(false);
const replyError = ref('');
// Ключ повтора текущего ответа. Остаётся прежним при повторе после ошибки (сервер не создаст
// второе сообщение), сбрасывается, когда текст меняется или ответ отправлен.
let clientKey: string | null = null;

const history = ref<HTMLElement | null>(null);
let pollTimer: ReturnType<typeof setInterval> | undefined;
let polling = false;

const platformNames = { telegram: 'Telegram', max: 'MAX' } as const;

const visitsById = computed(
  () => new Map((detail.value?.visits ?? []).map((visit) => [visit.id, visit])),
);

// Строка /start: «Посетитель начал чат» и откуда (сайт, источник) или «без источника».
function startSource(message: ChatMessage): string {
  const visit = message.visitId === null ? undefined : visitsById.value.get(message.visitId);
  return visit === undefined ? 'без источника' : `${visit.siteDomain}, ${visitSource(visit)}`;
}

// Добавить или обновить сообщения (статус доставки мог смениться) и упорядочить по времени.
// Возвращает, были ли среди них новые входящие.
function merge(fresh: ChatMessage[]): boolean {
  const byId = new Map(messages.value.map((message) => [message.id, message]));
  const hasNewIncoming = fresh.some(
    (message) => message.direction === 'in' && !byId.has(message.id),
  );
  for (const message of fresh) {
    byId.set(message.id, message);
  }
  messages.value = [...byId.values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  return hasNewIncoming;
}

async function scrollToEnd() {
  await nextTick();
  if (history.value !== null) {
    history.value.scrollTop = history.value.scrollHeight;
  }
}

async function load() {
  try {
    const [chat, page] = await Promise.all([fetchChat(props.chatId), fetchMessages(props.chatId)]);
    detail.value = chat;
    merge(page.messages);
    olderCursor.value = page.nextCursor;
  } catch (caught) {
    pageError.value = errorText(caught);
    return;
  } finally {
    loading.value = false;
  }
  await scrollToEnd();
  await markRead();
}

// Отметка «просмотрено» не главное: её сбой странице не мешает и не показывается.
async function markRead() {
  try {
    await markChatRead(props.chatId);
  } catch {
    // Ошибка 401 уже обработана общим клиентом (переход на вход).
  }
}

async function loadOlder() {
  if (olderCursor.value === null) {
    return;
  }
  loadingOlder.value = true;
  pageError.value = '';
  try {
    const page = await fetchMessages(props.chatId, olderCursor.value);
    merge(page.messages);
    olderCursor.value = page.nextCursor;
  } catch (caught) {
    pageError.value = errorText(caught);
  } finally {
    loadingOlder.value = false;
  }
}

async function poll() {
  if (polling || document.visibilityState !== 'visible' || detail.value === null) {
    return;
  }
  polling = true;
  try {
    const page = await fetchMessages(props.chatId);
    if (merge(page.messages)) {
      await scrollToEnd();
      await markRead();
    }
  } catch {
    // Сбой опроса не показываем: следующий опрос через несколько секунд.
  } finally {
    polling = false;
  }
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') {
    void poll();
  }
}

async function send() {
  replyError.value = '';
  const parsed = replyTextSchema.safeParse(text.value);
  if (!parsed.success) {
    replyError.value = parsed.error.issues[0]?.message ?? 'Проверьте текст ответа.';
    return;
  }
  clientKey ??= newClientKey();
  sending.value = true;
  try {
    const message = await sendReply(props.chatId, parsed.data, clientKey);
    merge([message]);
    text.value = '';
    clientKey = null;
    await scrollToEnd();
  } catch (caught) {
    replyError.value = errorText(caught);
  } finally {
    sending.value = false;
  }
}

watch(text, () => {
  if (!sending.value) {
    clientKey = null;
  }
});

onMounted(() => {
  void load();
  pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);
  document.addEventListener('visibilitychange', onVisibilityChange);
});

onBeforeUnmount(() => {
  clearInterval(pollTimer);
  document.removeEventListener('visibilitychange', onVisibilityChange);
});
</script>

<template>
  <p><RouterLink to="/chats">← Все чаты</RouterLink></p>
  <p v-if="pageError !== ''" class="error" role="alert" data-test="page-error">{{ pageError }}</p>
  <p v-if="loading">Загружаем…</p>
  <template v-else-if="detail !== null">
    <h1 class="title">{{ visitorTitle(detail.chat) }}</h1>
    <p class="meta">
      {{ platformNames[detail.chat.platform] }} · бот @{{ detail.chat.botUsername }}
      <template v-if="detail.chat.visitorUsername !== null">
        · собеседник @{{ detail.chat.visitorUsername }}
      </template>
    </p>

    <div class="layout">
      <section class="conversation">
        <button
          v-if="olderCursor !== null"
          type="button"
          class="link-button older"
          :disabled="loadingOlder"
          data-test="load-older"
          @click="loadOlder"
        >
          Показать раньше
        </button>
        <ol ref="history" class="history">
          <li
            v-for="message in messages"
            :key="message.id"
            :class="['message', message.direction, { service: message.type === 'start' }]"
            data-test="message"
          >
            <template v-if="message.type === 'start'">
              {{ messageText(message) }} · {{ startSource(message) }}
            </template>
            <template v-else>
              <span class="message-text">{{ messageText(message) }}</span>
            </template>
            <span class="message-meta">
              {{ formatDateTime(message.createdAt) }}
              <span
                v-if="message.direction === 'out' && message.status !== null"
                :class="['delivery', message.status]"
                data-test="delivery"
              >
                · {{ deliveryText(message) }}
              </span>
            </span>
          </li>
        </ol>

        <p v-if="!detail.botActive" class="error" data-test="bot-inactive">
          Бот отключён: ответить из кабинета нельзя. Подключите бота заново на странице
          <RouterLink to="/bots">«Боты»</RouterLink>.
        </p>
        <form v-else class="reply" novalidate data-test="reply-form" @submit.prevent="send">
          <label class="field">
            Ответ посетителю (отправить: кнопка или Ctrl+Enter)
            <textarea
              v-model="text"
              rows="3"
              :maxlength="replyTextLimits.max"
              :disabled="sending"
              data-test="reply-text"
              @keydown.ctrl.enter.prevent="send"
              @keydown.meta.enter.prevent="send"
            ></textarea>
          </label>
          <p v-if="replyError !== ''" class="error" role="alert" data-test="reply-error">
            {{ replyError }}
          </p>
          <button type="submit" class="button" :disabled="sending" data-test="reply-send">
            {{ sending ? 'Отправляем…' : 'Отправить' }}
          </button>
        </form>
      </section>

      <ChatVisits :visits="detail.visits" />
    </div>
  </template>
</template>

<style scoped>
.title,
.meta {
  overflow-wrap: anywhere;
}

.meta {
  margin: 0 0 16px;
  color: #6b7280;
}

.layout {
  display: flex;
  flex-wrap: wrap;
  gap: 16px 32px;
}

.conversation {
  flex: 1 1 320px;
  min-width: 0;
}

.layout > :last-child {
  flex: 1 1 260px;
  min-width: 0;
}

.history {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 60vh;
  margin: 0 0 16px;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}

.message {
  max-width: 85%;
  padding: 6px 10px;
  border-radius: 8px;
  overflow-wrap: anywhere;
}

.message.in {
  align-self: flex-start;
  background: #f3f4f6;
}

.message.out {
  align-self: flex-end;
  background: #dbeafe;
}

.message.service {
  align-self: center;
  max-width: 100%;
  color: #6b7280;
  background: none;
  font-size: 0.9rem;
}

.message-text {
  display: block;
  white-space: pre-wrap;
}

.message-meta {
  display: block;
  font-size: 0.8rem;
  color: #6b7280;
}

.delivery.failed {
  color: #b91c1c;
}

.older {
  margin-bottom: 8px;
  color: #2563eb;
}

.reply {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>
