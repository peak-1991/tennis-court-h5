import { encryptSecret, maskKey, sha256Hex } from '../utils/crypto';
import {
  authed,
  fail,
  getEnv,
  json,
  parseConfig,
  publicSubscription,
} from '../utils/subscription';

/* PUT /api/subscriptions —— 更新配置（sendKey 留空表示不修改） */
export default defineEventHandler(async (event) => {
  const env = getEnv(event);
  if (!env.DB) return fail('D1 未绑定，请先完成部署配置', 500);
  if (!env.SENDKEY_ENC_KEY) return fail('服务端未配置 SENDKEY_ENC_KEY', 500);

  const row = await authed(event);
  if (!row) return fail('管理凭证无效或已失效，请用同一 SendKey 重新订阅', 401);

  let body;
  try {
    body = await readBody(event);
  } catch {
    return fail('请求体不是合法 JSON');
  }
  const parsed = parseConfig(body || {});
  if (!parsed.ok) return fail(parsed.error);
  const { value } = parsed;

  let keyHash = row.sendkey_hash;
  let ciphertext = row.sendkey_enc;
  let iv = row.sendkey_iv;
  let hint = row.sendkey_hint;

  if (value.sendKey) {
    keyHash = await sha256Hex(value.sendKey);
    const conflict = await env.DB.prepare('SELECT id FROM subscriptions WHERE sendkey_hash = ? AND id <> ?')
      .bind(keyHash, row.id)
      .first();
    if (conflict) return fail('这个 SendKey 已被另一个订阅使用', 409);

    const encrypted = await encryptSecret(value.sendKey, env.SENDKEY_ENC_KEY);
    ciphertext = encrypted.ciphertext;
    iv = encrypted.iv;
    hint = maskKey(value.sendKey);
  }

  const now = new Date().toISOString();
  const venues = JSON.stringify(value.venues);
  await env.DB.prepare(
    `UPDATE subscriptions SET sendkey_hash = ?, sendkey_enc = ?, sendkey_iv = ?, sendkey_hint = ?,
     venues = ?, start_time = ?, end_time = ?, open_at = ?, enabled = ?, updated_at = ?
     WHERE id = ?`
  )
    .bind(keyHash, ciphertext, iv, hint, venues, value.start, value.end, value.openAt, value.enabled, now, row.id)
    .run();

  return json(
    publicSubscription(
      {
        ...row,
        sendkey_hint: hint,
        venues,
        start_time: value.start,
        end_time: value.end,
        open_at: value.openAt,
        enabled: value.enabled,
        updated_at: now,
      },
      env
    )
  );
});
