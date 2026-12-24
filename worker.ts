/*
 * 自定义 Worker 入口（@opennextjs/cloudflare 的 Custom Worker）：
 *  - fetch：复用 OpenNext 生成的 Next.js Worker，处理 GET / 健康检查等路由；
 *  - scheduled：处理 Cloudflare Cron Trigger（trigger 定义在 wrangler.jsonc 的 triggers.crons）。
 *
 * Cloudflare 以 (controller, env, ctx) 调用 scheduled，这里直接把 env 与 ctx 交给
 * runScheduler；env 缺失时 runScheduler 会用 bindingsFromTask(context) 兜底。
 * 测试环境由 env.DRY_RUN=true 控制，只跑逻辑不真实推送。
 */
// @ts-ignore `.open-next/worker.js` 由 `opennextjs-cloudflare build` 生成
import { default as handler } from './.open-next/worker.js';
import { runScheduler } from './server/utils/scheduler';
import type { CloudflareEnv } from './shared/types';

export default {
  fetch: handler.fetch,
  async scheduled(_controller: unknown, env: CloudflareEnv, ctx: unknown): Promise<void> {
    await runScheduler(env, ctx);
  },
};
