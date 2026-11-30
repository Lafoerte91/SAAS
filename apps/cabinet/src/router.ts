import { createRouter, type RouterHistory } from 'vue-router';
import CabinetPage from './pages/CabinetPage.vue';
import LoginPage from './pages/LoginPage.vue';
import NotFoundPage from './pages/NotFoundPage.vue';

// История передаётся снаружи: в браузере это адресная строка (main.ts),
// в тестах история в памяти.
export function createAppRouter(history: RouterHistory) {
  return createRouter({
    history,
    routes: [
      { path: '/', name: 'cabinet', component: CabinetPage },
      { path: '/login', name: 'login', component: LoginPage },
      // Любой другой адрес. Запись из документации Vue Router для страницы 404.
      { path: '/:pathMatch(.*)*', name: 'not-found', component: NotFoundPage },
    ],
  });
}
