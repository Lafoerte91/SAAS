// Отказ в запросе с постоянным кодом для клиента: { "error": code }.
// Бросается из маршрутов и обёрток (вход, сессия, права), отвечает на него общий
// обработчик ошибок (error-handlers.ts). Почему отдельный класс: код в ответе задаёт
// только наш код, а не текст чужого исключения (правило 3 docs/security/TASK-016.md).
export class HttpError extends Error {
  override name = 'HttpError';
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string) {
    super(code);
    this.statusCode = statusCode;
    this.code = code;
  }
}
