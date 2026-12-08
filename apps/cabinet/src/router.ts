import { createRouter, type RouteRecordRaw, type RouterHistory } from 'vue-router';
import BotsPage from './pages/BotsPage.vue';
import CabinetPage from './pages/CabinetPage.vue';
import ChatPage from './pages/ChatPage.vue';
import ChatsPage from './pages/ChatsPage.vue';
import CheckEmailPage from './pages/CheckEmailPage.vue';
import ForgotPasswordPage from './pages/ForgotPasswordPage.vue';
import LoginPage from './pages/LoginPage.vue';
import NotFoundPage from './pages/NotFoundPage.vue';
import RegisterPage from './pages/RegisterPage.vue';
import ResetPasswordPage from './pages/ResetPasswordPage.vue';
import VerifyEmailPage from './pages/VerifyEmailPage.vue';
import SitePage from './pages/SitePage.vue';
import SitesPage from './pages/SitesPage.vue';
import { onUnauthorized } from './api/client.ts';
import { forgetSession, loadMe } from './session.ts';

declare module 'vue-router' {
  interface RouteMeta {
    // Страница только для вошедших. Без сессии маршрутизатор ведёт на вход.
    requiresAuth?: boolean;
  }
}

export type RouterOptions = {
  // Страницы для разработки (последние письма). main.ts включает их только в режиме
  // разработки Vite; в сборке для сайта их нет вовсе (devRoutes ниже).
  devPages?: boolean;
};

// Адреса /verify-email, /reset-password, /login и /forgot-password стоят в письмах сервера
// (apps/api/src/modules/auth/letters.ts): менять их только вместе.
const routes: RouteRecordRaw[] = [
  { path: '/', name: 'cabinet', component: CabinetPage, meta: { requiresAuth: true } },
  { path: '/sites', name: 'sites', component: SitesPage, meta: { requiresAuth: true } },
  {
    path: '/sites/:siteId',
    name: 'site',
    component: SitePage,
    meta: { requiresAuth: true },
    props: true,
  },
  { path: '/bots', name: 'bots', component: BotsPage, meta: { requiresAuth: true } },
  { path: '/chats', name: 'chats', component: ChatsPage, meta: { requiresAuth: true } },
  {
    path: '/chats/:chatId',
    name: 'chat',
    component: ChatPage,
    meta: { requiresAuth: true },
    props: true,
  },
  { path: '/login', name: 'login', component: LoginPage },
  { path: '/register', name: 'register', component: RegisterPage },
  { path: '/check-email', name: 'check-email', component: CheckEmailPage },
  { path: '/verify-email', name: 'verify-email', component: VerifyEmailPage },
  { path: '/forgot-password', name: 'forgot-password', component: ForgotPasswordPage },
  { path: '/reset-password', name: 'reset-password', component: ResetPasswordPage },
];

// import.meta.env.DEV при сборке для сайта Vite заменяет на false и выбрасывает страницу
// из сборки целиком. В тестах DEV = true, там страницу включает параметр devPages.
const devRoutes: RouteRecordRaw[] = import.meta.env.DEV
  ? [
      {
        path: '/dev/letters',
        name: 'dev-letters',
        component: () => import('./pages/DevLettersPage.vue'),
      },
    ]
  : [];

// Любой другой адрес. Запись из документации Vue Router для страницы 404. Всегда последней.
const notFound: RouteRecordRaw = {
  path: '/:pathMatch(.*)*',
  name: 'not-found',
  component: NotFoundPage,
};

// История передаётся снаружи: в браузере это адресная строка (main.ts),
// в тестах история в памяти.
export function createAppRouter(history: RouterHistory, options: RouterOptions = {}) {
  const router = createRouter({
    history,
    routes: [...routes, ...(options.devPages === true ? devRoutes : []), notFound],
  });

  // Закрытая страница без сессии: на вход, исходный адрес в next (возврат после входа).
  router.beforeEach(async (to) => {
    if (to.meta.requiresAuth !== true) {
      return true;
    }
    if ((await loadMe()) !== null) {
      return true;
    }
    return { name: 'login', query: { next: to.fullPath } };
  });

  // Сервер ответил 401 unauthorized на запрос закрытой страницы (сессия истекла или удалена):
  // забыть, кто вошёл, и перейти на вход, вернуться потом на эту же страницу (next).
  // На открытых страницах (вход, регистрация) уходить некуда: ошибку покажет сама страница.
  onUnauthorized(() => {
    forgetSession();
    const current = router.currentRoute.value;
    if (current.meta.requiresAuth === true) {
      void router.push({ name: 'login', query: { next: current.fullPath } });
    }
  });

  return router;
}
