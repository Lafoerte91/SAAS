// Переход к боту клиента (ТЗ 7.5): https://t.me/<бот>?start=v_<код визита>.
// Приставка v_ (ТЗ 6.4): бот разбирает код через parseStartPayload, без приставки код не примет.
//
// Почему так: код визита приходит от сервера уже после клика, а окно, открытое через
// window.open после ожидания ответа, браузер блокирует (оно уже не связано с кликом).
// Поэтому на компьютере пустая вкладка открывается сразу, в обработчике клика,
// а адрес бота ей задаётся после ответа сервера. На телефоне (и если браузер всё же
// заблокировал вкладку) переход идёт в той же вкладке: ссылка t.me открывает приложение
// Telegram, а сайт остаётся в истории, кнопка «назад» вернёт на него.

// Имя бота проверено схемой (латиница, цифры, _), код визита тоже (16 букв и цифр):
// в адрес они попадают как есть.
export function telegramBotUrl(username: string, code: string | null): string {
  const url = `https://t.me/${username}`;
  return code === null ? url : `${url}?start=v_${code}`;
}

// Пустая вкладка для бота, открытая синхронно в обработчике клика. null: заблокирована.
export function openBlankTab(): Window | null {
  try {
    const tab = window.open('', '_blank');
    if (tab !== null) {
      // Страница бота не должна получить доступ к вкладке сайта через window.opener.
      tab.opener = null;
    }
    return tab;
  } catch {
    return null;
  }
}

// Вкладки нет: переход в этой вкладке. Посетитель закрыл пустую вкладку, пока ждал:
// не уводим его с сайта.
export function goToBot(url: string, tab: Window | null): void {
  if (tab === null) {
    window.location.assign(url);
  } else if (!tab.closed) {
    tab.location.href = url;
  }
}
