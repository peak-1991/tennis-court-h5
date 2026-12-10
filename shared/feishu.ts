/* 飞书自定义机器人 Webhook 的格式校验，前后端共用 */

const WEBHOOK_RE = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{8,}$/;

export function isFeishuWebhook(value: unknown): value is string {
  return typeof value === 'string' && WEBHOOK_RE.test(value.trim());
}
