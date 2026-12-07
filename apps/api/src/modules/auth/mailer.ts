// Отправка писем. Настоящий сервис писем подключается позже, после ответа на В-7 (ТЗ 14.1):
// это будет ещё одна реализация Mailer, выбираемая настройкой.

export type Letter = { to: string; subject: string; text: string };

export interface Mailer {
  send(letter: Letter): Promise<void>;
}

// Сколько последних писем хранит заглушка. Почему предел: на сервере заглушка живёт
// всё время работы процесса, и без предела память росла бы с каждой регистрацией.
const MAX_STORED_LETTERS = 100;

// Заглушка для разработки и тестов: письмо сохраняется в памяти процесса, тесты читают
// ссылку отсюда. В журнал письмо не пишется: в нём ссылка с одноразовым токеном.
export class MemoryMailer implements Mailer {
  readonly sent: Letter[] = [];

  async send(letter: Letter): Promise<void> {
    this.sent.push(letter);
    if (this.sent.length > MAX_STORED_LETTERS) {
      this.sent.shift();
    }
  }
}
