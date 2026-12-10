/* 飞书群自定义机器人推送（Workers fetch） */

import { isFeishuWebhook } from '../../shared/feishu';

const encoder = new TextEncoder();

export interface PushOptions {
  title: string;
  body: string;
}

export interface FeishuResponse {
  code?: number;
  msg?: string;
  StatusCode?: number;
  StatusMessage?: string;
  [key: string]: unknown;
}

/* 用一张宽屏卡片承载内容：标题在头部，正文按 lark_md 渲染 */
function buildCard({ title, body }: PushOptions): Record<string, unknown> {
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        template: 'green',
        title: { tag: 'plain_text', content: title },
      },
      elements: [{ tag: 'div', text: { tag: 'lark_md', content: body } }],
    },
  };
}

/*
 * 机器人开启「签名校验」时需要带 timestamp + sign：
 * 飞书的算法是 key = `${timestamp}\n${secret}`，对空字符串做 HmacSHA256，再 Base64。
 */
async function signRequest(secret: string, timestamp: string): Promise<string> {
  const stringToSign = `${timestamp}\n${secret}`;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(stringToSign),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign('HMAC', key, new Uint8Array(0));
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function pushToFeishu(
  webhook: string,
  secret: string | undefined,
  options: PushOptions
): Promise<FeishuResponse> {
  const url = (webhook || '').trim();
  if (!url) throw new Error('未配置飞书群机器人 Webhook');
  /* 只允许打飞书官方域名，避免配置被替换成任意请求目标 */
  if (!isFeishuWebhook(url)) throw new Error('Webhook 不是飞书自定义机器人地址');
  if (!options.title) throw new Error('标题不能为空');

  const payload = buildCard(options);
  if (secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    payload.timestamp = timestamp;
    payload.sign = await signRequest(secret, timestamp);
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  let json: FeishuResponse;
  try {
    json = (await res.json()) as FeishuResponse;
  } catch {
    throw new Error(`飞书返回异常（HTTP ${res.status}），请检查 Webhook 是否有效`);
  }

  /* HTTP 200 不代表成功，必须同时判断飞书的业务码 */
  const accepted = json.code === 0 || json.StatusCode === 0;
  if (!res.ok || !accepted) {
    throw new Error(json.msg || json.StatusMessage || `飞书 HTTP ${res.status}`);
  }
  return json;
}
