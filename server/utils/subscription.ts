import type { H3Event } from 'h3';
import type {
  CloudflareEnv,
  SubscriptionRow,
  SubscriptionView,
  SubscriptionViewInput,
  WatchConfig,
} from '../../shared/types';
import { sha256Hex } from './crypto';
import { bindingsFromEvent, envName } from './cloudflare';

export const VENUE_KEYS: string[] = ['binjiang', 'tennis-center'];

export type ParseResult =
  | { ok: true; value: WatchConfig }
  | { ok: false; error: string };

export function getEnv(event: H3Event): CloudflareEnv {
  return bindingsFromEvent(event);
}

interface RequestLike {
  headers?: { get?(name: string): string | null };
  req?: { headers?: { get?(name: string): string | null } };
  node?: { req?: { headers?: Record<string, string | string[] | undefined> } };
}

/* 不依赖 h3 版本，兼容 Node 风格与 Web 风格的请求头 */
function header(event: H3Event, name: string): string {
  const key = name.toLowerCase();
  const source = event as unknown as RequestLike;
  const nodeValue = source.node?.req?.headers?.[key];
  return (
    source.headers?.get?.(key) ??
    source.req?.headers?.get?.(key) ??
    (Array.isArray(nodeValue) ? nodeValue[0] : nodeValue) ??
    ''
  );
}

/* 保持与原 API 相同的响应体，前端无需改动 */
export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function fail(message: string, status = 400): Response {
  return json({ error: message }, status);
}

/* sendKey 为空表示「不修改」，用于 PUT 时只改配置 */
export function parseConfig(body: Record<string, unknown>): ParseResult {
  const sendKey = typeof body.sendKey === 'string' ? body.sendKey.trim() : '';
  if (sendKey && /^sctp/i.test(sendKey)) {
    return { ok: false, error: 'Server酱³ 的 sctp AppKey 不适用，请用 SCT 开头的 Turbo SendKey' };
  }
  if (sendKey && !/^SCT[A-Za-z0-9]{10,}$/i.test(sendKey)) {
    return { ok: false, error: 'SendKey 格式不正确，应为 SCT 开头' };
  }

  const start = typeof body.start === 'string' ? body.start : '18:00';
  const end = typeof body.end === 'string' ? body.end : '22:00';
  const openAt = typeof body.openAt === 'string' ? body.openAt : '12:00';
  if (![start, end, openAt].every((value) => /^\d{2}:\d{2}$/.test(value))) {
    return { ok: false, error: '时间格式应为 HH:MM' };
  }
  if (start >= end) return { ok: false, error: '结束时间需晚于开始时间' };

  const venues: string[] = Array.isArray(body.venues)
    ? [...new Set((body.venues as unknown[]).filter((value): value is string => typeof value === 'string' && VENUE_KEYS.includes(value)))]
    : [];
  if (!venues.length) return { ok: false, error: '至少选择一个有效场馆' };

  return {
    ok: true,
    value: { sendKey, start, end, openAt, venues, enabled: body.enabled === false ? 0 : 1 },
  };
}

/* 管理 token 只以哈希入库；请求必须带 Authorization: Bearer <token> */
export async function authed(event: H3Event): Promise<SubscriptionRow | null> {
  const auth = header(event, 'authorization');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const db = getEnv(event).DB;
  if (!token || !db) return null;

  const hash = await sha256Hex(token);
  return db.prepare('SELECT * FROM subscriptions WHERE token_hash = ?').bind(hash).first<SubscriptionRow>();
}

/* 每 IP 每分钟限制写入次数；scope 区分不同操作，避免互相挤占额度 */
export async function checkRateLimit(event: H3Event, limit = 5, scope = 'write'): Promise<boolean> {
  const db = getEnv(event).DB;
  if (!db) return true;

  const ip = header(event, 'cf-connecting-ip') || 'local';
  const bucket = `${scope}:${ip}:${Math.floor(Date.now() / 60000)}`;
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO rate_limits (bucket, hits, updated_at) VALUES (?, 1, ?)
       ON CONFLICT(bucket) DO UPDATE SET hits = hits + 1, updated_at = excluded.updated_at`
    )
    .bind(bucket, now)
    .run();

  const row = await db.prepare('SELECT hits FROM rate_limits WHERE bucket = ?').bind(bucket).first<{ hits: number }>();
  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await db.prepare('DELETE FROM rate_limits WHERE updated_at < ?').bind(cutoff).run();

  return !row || row.hits <= limit;
}

export function publicSubscription(row: SubscriptionViewInput, env: CloudflareEnv | string): SubscriptionView {
  /* 只暴露环境名，绝不把 env 对象（含加密密钥与绑定）序列化给客户端 */
  return {
    env: envName(env),
    id: row.id,
    hint: row.sendkey_hint,
    venues: JSON.parse(row.venues || '[]') as string[],
    start: row.start_time,
    end: row.end_time,
    openAt: row.open_at,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastPushAt: row.last_push_at || '',
    pushCountToday: row.push_count_today || 0,
  };
}
