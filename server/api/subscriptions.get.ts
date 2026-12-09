import { authed, fail, getEnv, json, publicSubscription } from '../utils/subscription';

/* GET /api/subscriptions —— 读取自己的配置（不含 SendKey） */
export default defineEventHandler(async (event) => {
  const env = getEnv(event);
  if (!env.DB) return fail('D1 未绑定，请先完成部署配置', 500);

  const row = await authed(event);
  if (!row) return fail('管理凭证无效或已失效，请用同一 SendKey 重新订阅', 401);

  return json(publicSubscription(row, env));
});
