import { createApp } from 'vue';
import { createWebHistory } from 'vue-router';
import App from './App.vue';
import { createAppRouter } from './router.ts';
import './styles.css';

createApp(App).use(createAppRouter(createWebHistory())).mount('#app');
