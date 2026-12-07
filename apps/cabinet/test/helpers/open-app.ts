import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createWebHistory } from 'vue-router';
import App from '../../src/App.vue';
import { createAppRouter } from '../../src/router.ts';

type OpenOptions = {
  // true: история в адресной строке (happy-dom), чтобы проверить сам адрес страницы.
  // По умолчанию история в памяти.
  addressBar?: boolean;
  devPages?: boolean;
};

const opened: { unmount: () => void }[] = [];

// Закрыть все открытые приложения: они прикреплены к document.body. Вызывать в afterEach.
export function closeApps(): void {
  for (const wrapper of opened.splice(0)) {
    wrapper.unmount();
  }
}

// Открывает приложение кабинета на адресе path и ждёт ответов заглушки сервера.
export async function openApp(path: string, options: OpenOptions = {}) {
  let history;
  if (options.addressBar === true) {
    window.history.replaceState(null, '', path);
    history = createWebHistory();
  } else {
    history = createMemoryHistory();
  }
  const router = createAppRouter(history, { devPages: options.devPages ?? false });
  if (options.addressBar !== true) {
    await router.push(path);
  }
  const wrapper = mount(App, { global: { plugins: [router] }, attachTo: document.body });
  opened.push(wrapper);
  await router.isReady();
  await flushPromises();
  return { wrapper, router };
}
