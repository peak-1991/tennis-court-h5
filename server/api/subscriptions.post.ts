import { encryptSecret, maskKey, randomToken, sha256Hex } from '../utils/crypto';
import {
  checkRateLimit,
  fail,
  getEnv,
  json,
  parseConfig,
  publicSubscription,
} from '../utils/subscription';

/* POST /api/subscriptions —— 创建订阅；同一 SendKey 已存在则「认领」并重置管理凭证 */
export default defineEventHandler(async (event) => {
  const env = getEnv(event);
  if (!env.DB) return fail('D1 未绑定，请先完成部署配置', 500);
  if (!env.SENDKEY_ENC_KEY) return fail('服务端未配置 SENDKEY_ENC_KEY', 500);
  if (!(await checkRateLimit(event))) return fail('操作太频繁，请一分钟后再试', 429);

  let body;
  try {
    body = await readBody(event);
  } catch {
    return fail('请求体不是合法 JSON');
  }
  if (!body || body.consent !== true) return fail('请先阅读并同意存储与使用条款');

  const parsed = parseConfig(body);
  if (!parsed.ok) return fail(parsed.error);
  const { value } = parsed;
  if (!value.sendKey) return fail('请填写 SendKey');

  const keyHash = await sha256Hex(value.sendKey);
  const existing = await env.DB.prepare('SELECT id FROM subscriptions WHERE sendkey_hash = ?')
    .bind(keyHash)
    .first<{ id: string }>();

  const { ciphertext, iv } = await encryptSecret(value.sendKey, env.SENDKEY_ENC_KEY);
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const id = existing ? existing.id : crypto.randomUUID();
  const now = new Date().toISOString();
  const hint = maskKey(value.sendKey);
  const venues = JSON.stringify(value.venues);

  if (existing) {
    /* 重新提交同一个 SendKey 即可在换设备后找回管理权 */
    await env.DB.prepare(
      `UPDATE subscriptions SET token_hash = ?, sendkey_enc = ?, sendkey_iv = ?, sendkey_hint = ?,
       venues = ?, start_time = ?, end_time = ?, open_at = ?, enabled = ?, updated_at = ?,
       state_hash = NULL
       WHERE id = ?`
    )
      .bind(tokenHash, ciphertext, iv, hint, venues, value.start, value.end, value.openAt, value.enabled, now, id)
      .run();
    await env.DB.prepare('DELETE FROM slot_state WHERE subscription_id = ?').bind(id).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO subscriptions
       (id, token_hash, sendkey_hash, sendkey_enc, sendkey_iv, sendkey_hint, venues,
        start_time, end_time, open_at, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, tokenHash, keyHash, ciphertext, iv, hint, venues, value.start, value.end, value.openAt, value.enabled, now, now)
      .run();
  }

  const row = {
    id,
    sendkey_hint: hint,
    venues,
    start_time: value.start,
    end_time: value.end,
    open_at: value.openAt,
    enabled: value.enabled,
    created_at: now,
    updated_at: now,
    last_push_at: null,
    push_count_today: 0,
  };

  return json({ token, recovered: Boolean(existing), ...publicSubscription(row, env) }, existing ? 200 : 201);
});
