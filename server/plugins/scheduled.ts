import { defineNitroPlugin } from 'nitropack/runtime';
import { runScheduler } from '../utils/scheduler';

/*
 * Cloudflare Cron Trigger → Nitro 的 cloudflare:scheduled hook。
 * nitropack 2.14 的 _module-handler.mjs 会以 { controller, env, context }
 * 调用该 hook，并用 context.waitUntil 等待它的 promise。
 *
 * trigger 定义在 wrangler.jsonc 的 triggers.crons；
 * 测试环境由 env.DRY_RUN=true 控制，只跑逻辑不真实推送。
 */
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('cloudflare:scheduled', async ({ env, context }) => {
    /* 不在这里拦截 env：runScheduler 会优先用 env，缺失时由 bindingsFromTask(context) 兜底 */
    await runScheduler(env, context);
  });
});
