import { createApp } from 'vue';
import { createWebHistory } from 'vue-router';
import App from './App.vue';
import { createAppRouter } from './router.ts';
import './styles.css';

// import.meta.env.DEV: true только в режиме разработки Vite (npm run dev:cabinet), в сборке false.
const router = createAppRouter(createWebHistory(), { devPages: import.meta.env.DEV });

createApp(App).use(router).mount('#app');
