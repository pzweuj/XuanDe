import { createApp } from 'vue'
import App from './App.vue'
import './style.css'

window.addEventListener('unhandledrejection', (event) => {
  if (event.reason?.name === 'AbortError') return
  window.dispatchEvent(new CustomEvent('workbench-error', { detail: event.reason }))
})
window.addEventListener('vite:preloadError', () => {
  window.dispatchEvent(
    new CustomEvent('workbench-error', {
      detail: new Error('页面资源已更新，请刷新浏览器加载最新版本'),
    }),
  )
})

const app = createApp(App)
app.config.errorHandler = (error) =>
  window.dispatchEvent(new CustomEvent('workbench-error', { detail: error }))
app.mount('#app')
