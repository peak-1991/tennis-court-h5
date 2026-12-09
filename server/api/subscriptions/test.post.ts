import { decryptSecret } from '../../utils/crypto';
import { pushToWechat } from '../../utils/notify';
import { authed, checkRateLimit, fail, getEnv, json } from '../../utils/subscription';

/* POST /api/subscriptions/test —— 用已保存的 SendKey 发一条测试推送 */
export default defineEventHandler(async (event) => {
  const env = getEnv(event);
  if (!env.DB) return fail('D1 未绑定，请先完成部署配置', 500);
  if (!env.SENDKEY_ENC_KEY) return fail('服务端未配置 SENDKEY_ENC_KEY', 500);
  if (!(await checkRateLimit(event, 3, 'test'))) return fail('测试太频繁，请稍后再试', 429);

  const row = await authed(event);
  if (!row) return fail('管理凭证无效或已失效，请用同一 SendKey 重新订阅', 401);

  let sendKey = '';
  try {
    sendKey = await decryptSecret(row.sendkey_enc, row.sendkey_iv, env.SENDKEY_ENC_KEY);
  } catch {
    return fail('SendKey 解密失败，可能是加密密钥已更换，请重新订阅', 500);
  }

  try {
    await pushToWechat(sendKey, {
      title: '网球场提醒配置成功',
      desp: '你的订阅已生效，之后发现可订场次会由服务端自动推送，无需运行任何脚本。',
    });
  } catch (err) {
    return fail(`推送失败：${err instanceof Error ? err.message : String(err)}`, 502);
  }

  return json({ ok: true, message: '测试推送已发送，请查看微信「方糖」服务号' });
});
