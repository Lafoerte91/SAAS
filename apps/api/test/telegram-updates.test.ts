import { describe, expect, it } from 'vitest';
import { createTelegramPlatform } from '../src/modules/platforms/telegram/client.ts';

// TASK-024: разбор событий Telegram (объекты Update и Message,
// https://core.telegram.org/bots/api#update). Сеть не нужна.

const platform = createTelegramPlatform({
  fetch: async () => {
    throw new Error('сеть в этом тесте не нужна');
  },
});

const user = { id: 555000111, is_bot: false, first_name: 'Анна' };
const privateChat = { id: 555000111, type: 'private', first_name: 'Анна' };

function update(message: Record<string, unknown>) {
  return {
    update_id: 900,
    message: { message_id: 1, date: 1795693057, chat: privateChat, from: user, ...message },
  };
}

describe('общая форма события (вебхук)', () => {
  it('номер события из update_id', () => {
    expect(platform.updateIdOf({ update_id: 900, message: {} })).toBe(900);
    expect(platform.updateIdOf({ update_id: 0 })).toBe(0);
  });

  it.each([
    ['не объект', 'строка'],
    ['массив', [1]],
    ['null', null],
    ['без update_id', { message: {} }],
    ['update_id строкой', { update_id: '900' }],
    ['update_id дробный', { update_id: 1.5 }],
    ['update_id отрицательный', { update_id: -1 }],
  ])('%s: null', (_name, payload) => {
    expect(platform.updateIdOf(payload)).toBeNull();
  });
});

describe('разбор сообщения посетителя', () => {
  it('текст', () => {
    expect(platform.parseEvent(update({ text: 'Здравствуйте, <b>есть</b> доставка?' }))).toEqual({
      type: 'message',
      chatId: '555000111',
      sender: { name: 'Анна', username: null },
      content: { type: 'text', text: 'Здравствуйте, <b>есть</b> доставка?' },
    });
  });

  it('/start с кодом и без', () => {
    expect(platform.parseEvent(update({ text: '/start v_AbCdEfGh12345678' }))).toEqual({
      type: 'message',
      chatId: '555000111',
      sender: { name: 'Анна', username: null },
      content: { type: 'start', payload: 'v_AbCdEfGh12345678' },
    });
    expect(platform.parseEvent(update({ text: '/start' }))).toMatchObject({
      content: { type: 'start', payload: null },
    });
  });

  it('/startx и текст, где /start не в начале: обычный текст', () => {
    expect(platform.parseEvent(update({ text: '/startx' }))).toMatchObject({
      content: { type: 'text', text: '/startx' },
    });
    expect(platform.parseEvent(update({ text: 'нажал /start' }))).toMatchObject({
      content: { type: 'text' },
    });
  });

  it('фото: file_id самого крупного размера и подпись', () => {
    const photo = [
      { file_id: 'small', file_unique_id: 's', width: 90, height: 90 },
      { file_id: 'big', file_unique_id: 'b', width: 1280, height: 1280 },
    ];
    expect(platform.parseEvent(update({ photo, caption: 'вот так' }))).toMatchObject({
      content: { type: 'photo', fileRef: 'big', caption: 'вот так' },
    });
  });

  it('файл и голосовое: file_id, подписи нет', () => {
    expect(
      platform.parseEvent(update({ document: { file_id: 'doc1', file_unique_id: 'd' } })),
    ).toMatchObject({
      content: { type: 'document', fileRef: 'doc1', caption: null, fileName: null },
    });
    expect(
      platform.parseEvent(update({ voice: { file_id: 'v1', file_unique_id: 'v', duration: 3 } })),
    ).toMatchObject({ content: { type: 'voice', fileRef: 'v1', caption: null } });
  });

  // TASK-025: имя файла (Document.file_name, https://core.telegram.org/bots/api#document).
  it('файл с именем: имя сохраняется для строки «[файл: имя]»', () => {
    const document = { file_id: 'doc2', file_unique_id: 'd', file_name: 'прайс <1>.pdf' };
    expect(platform.parseEvent(update({ document }))).toMatchObject({
      content: { type: 'document', fileRef: 'doc2', fileName: 'прайс <1>.pdf' },
    });
  });

  // TASK-025: собеседник (User: first_name, last_name, username,
  // https://core.telegram.org/bots/api#user).
  it('собеседник: имя и фамилия через пробел, ник', () => {
    const from = { id: 1, is_bot: false, first_name: 'Анна', last_name: 'Ли', username: 'anna_li' };
    expect(platform.parseEvent(update({ text: 'x', from }))).toMatchObject({
      sender: { name: 'Анна Ли', username: 'anna_li' },
    });
  });

  it('ник не того вида не сохраняется; очень длинное имя обрезается', () => {
    const from = { id: 1, is_bot: false, first_name: 'Я'.repeat(500), username: 'bad nick' };
    const event = platform.parseEvent(update({ text: 'x', from }));
    expect(event).toMatchObject({ sender: { username: null } });
    expect(event.type === 'message' ? event.sender.name?.length : 0).toBe(128);
  });

  it('стикер, видео, анимация (у неё есть и document): «другое» с видом вложения', () => {
    expect(
      platform.parseEvent(update({ sticker: { file_id: 'st', file_unique_id: 's' } })),
    ).toMatchObject({ content: { type: 'other', kind: 'sticker' } });
    expect(
      platform.parseEvent(
        update({
          animation: { file_id: 'a', file_unique_id: 'a' },
          document: { file_id: 'a', file_unique_id: 'a' },
        }),
      ),
    ).toMatchObject({ content: { type: 'other', kind: 'animation' } });
    expect(platform.parseEvent(update({ location: { latitude: 1, longitude: 2 } }))).toMatchObject({
      content: { type: 'other', kind: 'location' },
    });
  });

  it('сообщение без известного содержимого: «другое», вид unknown', () => {
    expect(platform.parseEvent(update({ new_thing: {} }))).toMatchObject({
      content: { type: 'other', kind: 'unknown' },
    });
  });
});

describe('события, которые не разбираются', () => {
  it.each([
    ['edited_message', { update_id: 1, edited_message: update({ text: 'x' }).message }],
    ['my_chat_member', { update_id: 1, my_chat_member: {} }],
    ['группа', update({ text: 'x', chat: { id: -100, type: 'group', title: 'Г' } })],
    ['от бота', update({ text: 'x', from: { id: 1, is_bot: true, first_name: 'b' } })],
    [
      'без from',
      { update_id: 1, message: { message_id: 1, date: 1, chat: privateChat, text: 'x' } },
    ],
    ['message не той формы', { update_id: 1, message: { chat: 'x' } }],
    ['текст не строка', update({ text: 5 })],
  ])('%s: ignored', (_name, payload) => {
    expect(platform.parseEvent(payload)).toEqual({ type: 'ignored' });
  });
});
