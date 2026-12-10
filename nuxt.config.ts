export default defineNuxtConfig({
  /* Cloudflare Workers：只有健康检查与定时任务，不再提供前端页面 */
  compatibilityDate: '2026-12-06',
  devtools: { enabled: false },

  nitro: {
    preset: 'cloudflare_module',
    cloudflare: {
      nodeCompat: true,
      /* 本地 dev 使用 wrangler.jsonc 顶层的生产绑定：
         D1 是 tennis-court-h5-prod 的本地副本，不会读写线上库。 */
      dev: {
        persistDir: '.wrangler/state/v3',
      },
    },
  },
  /* Cron 由 server/plugins/scheduled.ts 的 cloudflare:scheduled hook 处理；
     trigger 定义在 wrangler.jsonc 的 triggers.crons。 */
});
