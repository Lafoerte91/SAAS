import { createInterface } from 'node:readline';

// Первая строка стандартного ввода для команд create-user и add-member (пароль).
// Работает и с клавиатурой, и с перенаправлением (echo пароль | ...).
// Конец ввода без строки: пустой пароль, его отклонит проверка.
export function readFirstLine(): Promise<string> {
  return new Promise((resolve) => {
    const lines = createInterface({ input: process.stdin });
    let answered = false;
    const answer = (line: string) => {
      if (!answered) {
        answered = true;
        lines.close();
        resolve(line);
      }
    };
    lines.once('line', answer);
    lines.once('close', () => answer(''));
  });
}
