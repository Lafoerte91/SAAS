import { buildApp } from './app.ts';

// Запуск: из папки study команда `npm run dev`, затем открыть http://127.0.0.1:3001/health
// Порт 3001, потому что 3000 занят настоящим сервером проекта.
const app = buildApp();
await app.listen({ host: '127.0.0.1', port: 3001 });
console.log('Учебный сервер слушает http://127.0.0.1:3001');
