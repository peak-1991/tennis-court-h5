import { authed, fail, getEnv, json } from '../utils/subscription';

/* DELETE /api/subscriptions —— 删除订阅及其去重记录 */
export default defineEventHandler(async (event) => {
  const env = getEnv(event);
  if (!env.DB) return fail('D1 未绑定，请先完成部署配置', 500);

  const row = await authed(event);
  if (!row) return fail('管理凭证无效或已失效', 401);

  await env.DB.prepare('DELETE FROM slot_state WHERE subscription_id = ?').bind(row.id).run();
  await env.DB.prepare('DELETE FROM subscriptions WHERE id = ?').bind(row.id).run();
  return json({ deleted: true });
});
