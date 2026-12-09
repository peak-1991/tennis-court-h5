export default defineNuxtConfig({
  /* Cloudflare Workers + Static Assets，页面/API/定时任务共用同一个 Worker */
  compatibilityDate: '2026-12-06',

  css: ['~/assets/css/main.css'],
  devtools: { enabled: false },

  nitro: {
    preset: 'cloudflare_module',
    cloudflare: {
      nodeCompat: true,
      /* 本地 nuxt dev 通过 Wrangler 的 dev 环境模拟绑定：
         读取 wrangler.jsonc 的 env.dev，D1 指向 tennis-court-h5-dev 的本地副本，
         不会碰到顶层 prod 库，DRY_RUN 也保持 true。 */
      dev: {
        environment: 'dev',
        persistDir: '.wrangler/state/v3',
      },
    },
  },
  /* Cron 由 server/plugins/scheduled.ts 的 cloudflare:scheduled hook 处理；
     trigger 定义在 wrangler.jsonc 的 triggers.crons。 */

  app: {
    head: {
      title: '网球场空位提醒 · 推送配置',
      meta: [
        { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' },
        { name: 'theme-color', content: '#0b3b2c' },
        { name: 'description', content: '配置你自己的 Server酱 SendKey，放场时通过微信接收网球场空位提醒。' },
      ],
    },
  },
});
