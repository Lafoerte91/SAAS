import { readFileSync } from 'node:fs';
import type { BrowserContext, Request, Route } from '@playwright/test';

// Подмена сети для сквозных тестов: сайт клиента https://site.test, сервер сервиса
// https://api.test и t.me отвечают из этого файла, в интернет запросы не уходят.
// Скрипт виджета: настоящая сборка dist/widget.js.

export const SITE = 'https://site.test';
export const API = 'https://api.test';
export const SITE_KEY = 'Ab3'.repeat(8);
export const VISIT_CODE = 'Code0123456789ab';
export const CLIENT_ID = '1712345678901234567';

const script = readFileSync(new URL('../dist/widget.js', import.meta.url), 'utf8');

// Страница сайта: код вставки из кабинета и заглушка Метрики ym, которая записывает
// вызовы и отвечает ClientID (сам tag.js Метрики в тестах не грузится).
const sitePage = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>Сайт клиента</title>
<script>
  window.ymCalls = [];
  window.ym = function (counter, method, argument) {
    window.ymCalls.push([counter, method, typeof argument === 'function' ? 'callback' : argument]);
    if (method === 'getClientID') argument('${CLIENT_ID}');
  };
</script>
</head><body style="height: 3000px">
<h1>Сайт клиента</h1>
<script async src="${API}/api/widget.js" data-site-key="${SITE_KEY}"></script>
</body></html>`;

export const settings = {
  settings: {
    style: 'strict',
    button: {
      corner: 'bottom-right',
      offsetX: 20,
      offsetY: 20,
      color: '#2563EB',
      content: 'icon',
      text: 'Написать нам',
      showOnDesktop: true,
      showOnMobile: true,
    },
    chooser: { title: 'Напишите нам', text: 'Выберите, где вам удобнее.' },
    timerPopup: { enabled: true, minutes: 1, title: 'Остались вопросы?', text: 'Напишите нам.' },
    exitPopup: {
      enabled: true,
      title: 'Уже уходите?',
      text: 'Напишите нам в мессенджер.',
      mobileFastScrollUp: true,
    },
  },
  metrikaCounterId: '12345678',
  messengers: [{ platform: 'telegram', username: 'shop_bot' }],
};

// Что пришло на сервер и куда ушёл посетитель.
export type Recorded = { events: unknown[]; visits: unknown[]; loads: number; botUrls: string[] };

// Ответ сервера виджета, как у настоящего (TASK-022): CORS только для Origin сайта.
const cors = { 'access-control-allow-origin': SITE, vary: 'Origin' };

export async function fakeNetwork(context: BrowserContext): Promise<Recorded> {
  const recorded: Recorded = { events: [], visits: [], loads: 0, botUrls: [] };
  await context.route(`${SITE}/**`, (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: sitePage }),
  );
  await context.route(`${API}/api/widget.js`, (route) =>
    route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script }),
  );
  await context.route(`${API}/api/widget/${SITE_KEY}/*`, (route, request) =>
    answerWidgetApi(route, request, recorded),
  );
  await context.route('https://t.me/**', (route, request) => {
    recorded.botUrls.push(request.url());
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<p>Бот</p>' });
  });
  return recorded;
}

function answerWidgetApi(route: Route, request: Request, recorded: Recorded): Promise<void> {
  const path = new URL(request.url()).pathname.split('/').pop();
  const body: unknown = request.postData() === null ? null : JSON.parse(request.postData() ?? '');
  if (path === 'settings') {
    return route.fulfill({ status: 200, headers: cors, json: settings });
  }
  if (path === 'visits') {
    recorded.visits.push(body);
    return route.fulfill({ status: 201, headers: cors, json: { code: VISIT_CODE } });
  }
  if (path === 'events') {
    recorded.events.push(body);
  } else {
    recorded.loads += 1;
  }
  return route.fulfill({ status: 204, headers: cors });
}
