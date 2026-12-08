import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { chatListResponseSchema, chatMessagesResponseSchema, type ChatSummary } from '@saas/shared';
import { parseTelegramEvent } from '../src/modules/platforms/telegram/updates.ts';
import { cabinetCall } from './helpers/bots-app.ts';
import { chatSetup, deliver, type ChatSetup } from './helpers/chat-fixtures.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-025 (tester): приём сообщений посетителя для чатов кабинета: имя и ник собеседника,
// имя файла документа. Событие идёт через настоящий вебхук и разбор, Telegram — заглушка.

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

async function onlyChat(s: ChatSetup): Promise<ChatSummary> {
  const response = await cabinetCall(s.app, 'GET', '/api/chats', s.owner);
  const { chats } = chatListResponseSchema.parse(response.json());
  expect(chats).toHaveLength(1);
  const [chat] = chats;
  if (chat === undefined) {
    throw new Error('чата нет');
  }
  return chat;
}

async function historyOf(s: ChatSetup, chatId: string) {
  const response = await cabinetCall(s.app, 'GET', `/api/chats/${chatId}/messages`, s.owner);
  return chatMessagesResponseSchema.parse(response.json()).messages;
}

function senderOf(from: Record<string, unknown>) {
  const event = parseTelegramEvent({
    update_id: 1,
    message: {
      message_id: 1,
      date: 1,
      chat: { id: 5, type: 'private' },
      from: { id: 5, is_bot: false, ...from },
      text: 'x',
    },
  });
  if (event.type !== 'message') {
    throw new Error('событие не сообщение');
  }
  return event.sender;
}

describe('собеседник', () => {
  it('имя и ник обновляются следующим сообщением', async () => {
    const s = await chatSetup(opened, database);
    await deliver(s, { text: 'раз' }, 555, { first_name: 'Анна', username: 'anna_old' });
    expect(await onlyChat(s)).toMatchObject({ visitorName: 'Анна', visitorUsername: 'anna_old' });

    await deliver(s, { text: 'два' }, 555, {
      first_name: 'Анна',
      last_name: 'Петрова',
      username: 'anna_new',
    });

    expect(await onlyChat(s)).toMatchObject({
      visitorName: 'Анна Петрова',
      visitorUsername: 'anna_new',
    });
  });

  it('ник убран в Telegram: следующим сообщением ник становится null', async () => {
    const s = await chatSetup(opened, database);
    await deliver(s, { text: 'раз' }, 556, { first_name: 'Борис', username: 'boris_b' });

    await deliver(s, { text: 'два' }, 556, { first_name: 'Борис' });

    expect(await onlyChat(s)).toMatchObject({ visitorName: 'Борис', visitorUsername: null });
  });

  // TASK-027 (рекомендация 2 reviewer TASK-025): бывают 4-символьные коллекционные ники,
  // теперь они сохраняются; имя показывается как раньше.
  it('ник из 4 символов: сохраняется, имя тоже', async () => {
    const s = await chatSetup(opened, database);

    await deliver(s, { text: 'привет' }, 557, { first_name: 'Ира', username: 'abcd' });

    expect(await onlyChat(s)).toMatchObject({ visitorName: 'Ира', visitorUsername: 'abcd' });
  });

  it.each([
    ['3 символа', 'abc', null],
    ['4 символа', 'abcd', 'abcd'],
    ['5 символов', 'abcde', 'abcde'],
    ['32 символа', 'a'.repeat(32), 'a'.repeat(32)],
    ['33 символа', 'a'.repeat(33), null],
    ['с разметкой', '<script>x</script>', null],
    ['с @', '@anna_li', null],
    ['с пробелом', 'anna li', null],
    ['кириллица', 'анна_ли_1', null],
    ['пустой', '', null],
  ])('ник %s: %j -> %j', (_name, username, expected) => {
    expect(senderOf({ first_name: 'А', username }).username).toBe(expected);
  });

  it.each([
    ['только фамилия', { last_name: 'Ли' }, 'Ли'],
    ['пробелы в имени', { first_name: '   ', last_name: 'Ли' }, 'Ли'],
    ['нет имени', {}, null],
    ['пустое имя', { first_name: '' }, null],
    ['длинное имя: 128 символов', { first_name: 'я'.repeat(300) }, 'я'.repeat(128)],
    [
      'разметка в имени как есть',
      { first_name: '<img src=x onerror=alert(1)>' },
      '<img src=x onerror=alert(1)>',
    ],
  ])('имя: %s', (_name, from, expected) => {
    expect(senderOf(from).name).toBe(expected);
  });

  it('имя не той формы (число, не по документации): разбор не бросает, событие пропускается', () => {
    const event = parseTelegramEvent({
      update_id: 1,
      message: {
        message_id: 1,
        date: 1,
        chat: { id: 5, type: 'private' },
        from: { id: 5, is_bot: false, first_name: 12345 },
        text: 'x',
      },
    });
    // Зафиксировано: схема User требует строку, такое событие целиком пропускается.
    expect(event.type).toBe('ignored');
  });

  it('имя с разметкой приходит в кабинет как есть (строкой)', async () => {
    const s = await chatSetup(opened, database);
    const evil = '<script>alert(1)</script>';

    await deliver(s, { text: 'привет' }, 558, { first_name: evil });

    expect((await onlyChat(s)).visitorName).toBe(evil);
  });
});

describe('документ: имя файла', () => {
  it.each([
    ['разметка', '<script>alert(1)</script>.pdf'],
    ['путь unix', '../../etc/passwd'],
    ['путь windows', '..\\..\\windows\\system32\\a.exe'],
    ['кавычки', `a"'\`.txt`],
    ['перевод строки', 'a\nb.txt'],
  ])('имя файла «%s» сохраняется как есть и отдаётся строкой', async (_name, fileName) => {
    const s = await chatSetup(opened, database);

    await deliver(s, {
      document: { file_id: 'DOCFILEID', file_unique_id: 'u', file_name: fileName },
    });
    const chat = await onlyChat(s);

    const [line] = await historyOf(s, chat.id);
    expect(line).toMatchObject({ type: 'document', fileName, text: null });
    expect(JSON.stringify(await historyOf(s, chat.id))).not.toContain('DOCFILEID');
  });

  it('документ без имени файла: fileName null', async () => {
    const s = await chatSetup(opened, database);

    await deliver(s, { document: { file_id: 'd', file_unique_id: 'u' } });
    const chat = await onlyChat(s);

    expect((await historyOf(s, chat.id))[0]).toMatchObject({ type: 'document', fileName: null });
  });

  it('другое вложение (стикер): строка «[вложение: sticker]»', async () => {
    const s = await chatSetup(opened, database);

    await deliver(s, { sticker: { file_id: 's', file_unique_id: 'u' } });
    const chat = await onlyChat(s);

    expect((await historyOf(s, chat.id))[0]).toMatchObject({
      type: 'other',
      text: '[вложение: sticker]',
    });
    expect(chat.lastMessage?.text).toBe('[вложение: sticker]');
  });
});
