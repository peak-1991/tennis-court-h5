import type {
  CloudflareEnv,
  Court,
  D1PreparedStatement,
  SubscriptionRow,
} from '../../shared/types';
import { VENUES, fetchSchedule, normalizeCourts } from './schedule';
import { decryptSecret, sha256Hex } from './crypto';
import { pushToWechat } from './notify';
import { bindingsFromTask } from './cloudflare';

/*
 * 定时监控（由 server/plugins/scheduled.ts 的 cloudflare:scheduled hook 调用）
 *
 * 只有两类推送：
 *  1. 放场日报：每天 12:00 放出第 4 天排期时，推一遍该日可订时段（每订阅每天一次）
 *  2. 空位释放：某个 slot 从「不可预订」变成「可预订」时，推一遍新释放的时段
 *
 * 首次订阅只建立状态基线，不把存量空位全量推一遍；
 * 连续 30 分钟切片合并成一个时段区间，避免把一片场地的 8 个半小时当成 8 个场次。
 *
 * slot_state 只记录每个 slot 的当前状态，用于检测状态跳变：
 *  - 只有状态真正变化的行才写库，空位没变化时本轮 0 行写入；
 *  - 状态在推送之前落库，推送失败/达到上限也不会在下一轮重复推送同一批时段。
 */

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BURST_WINDOW_SEC = 150;
const BURST_ROUNDS = 5;
const BURST_GAP_MS = 5000;
/* 放场日报只在放场时间之后的这个窗口内推送，错过就等第二天 */
const OPEN_REPORT_WINDOW_SEC = 30 * 60;
const MAX_LINES_PER_VENUE = 8;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

type ScheduleCache = Map<string, Court[] | null>;
type SlotStatus = 'free' | 'unavailable';

interface SlotMeta {
  venue: string;
  date: string;
  court: string;
  start: string;
  end: string;
  price: number;
  status: SlotStatus;
}

interface SlotStateRow {
  slot_key: string;
  status: string;
}

interface FreeRange {
  venue: string;
  date: string;
  court: string;
  start: string;
  end: string;
  price: number;
  slotCount: number;
  slotKeys: string[];
}

interface Observation {
  slots: Map<string, SlotMeta>;
  hasOpenDaySlots: boolean;
  failed: number;
}

interface PushMessage {
  title: string;
  desp: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function cnNow(): Date {
  return new Date(Date.now() + CN_OFFSET_MS);
}

function cnSecondsOfDay(): number {
  const now = cnNow();
  return now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds();
}

function cnDateKey(offsetDays = 0): string {
  const now = cnNow();
  const base = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(base + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

function buildDates(): string[] {
  return Array.from({ length: 4 }, (_, index) => cnDateKey(index));
}

function parseHHMM(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value || '');
  if (!match) return 12 * 3600;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60;
}

/* 北京时间某日 hh:mm 对应的真实时间戳 */
function cnStamp(dateKey: string, hhmm: string): number {
  const [year = 0, month = 1, day = 1] = dateKey.split('-').map(Number);
  const [hour = 0, minute = 0] = hhmm.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour - 8, minute);
}

function isBurst(openSec: number): boolean {
  const diff = Math.abs(cnSecondsOfDay() - openSec);
  return Math.min(diff, 86400 - diff) <= BURST_WINDOW_SEC;
}

function formatDateCN(dateKey: string): string {
  const [year = 1970, month = 1, day = 1] = dateKey.split('-').map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? '';
  return `${month} 月 ${day} 日（${weekday}）`;
}

/* 按 (venueId|date) 去重抓取，所有订阅共享，避免用户数增长时打爆上游 */
async function fetchSchedules(env: CloudflareEnv, pairs: Set<string>): Promise<ScheduleCache> {
  const cache: ScheduleCache = new Map();
  await Promise.all(
    [...pairs].map(async (key) => {
      const [venueId, date] = key.split('|');
      try {
        const raw = await fetchSchedule(Number(venueId), date ?? '', env);
        cache.set(key, normalizeCourts(raw));
      } catch (err) {
        console.error(`[scheduler] 排期抓取失败 ${key}: ${errorMessage(err)}`);
        cache.set(key, null);
      }
    })
  );
  return cache;
}

/* 收集监控时段内每个 slot 的状态；抓取失败的排期不计入，避免误判为「不可订」 */
function observe(sub: SubscriptionRow, cache: ScheduleCache, dates: string[], nowMs: number, openDate: string): Observation {
  const allowed = new Set<string>(JSON.parse(sub.venues || '[]') as string[]);
  const slots = new Map<string, SlotMeta>();
  let hasOpenDaySlots = false;
  let failed = 0;

  for (const venue of VENUES) {
    if (!allowed.has(venue.key)) continue;
    for (const date of dates) {
      const pair = `${venue.id}|${date}`;
      if (!cache.has(pair)) continue;
      const courts = cache.get(pair);
      if (!courts) {
        failed += 1;
        continue;
      }
      if (date === openDate && courts.length > 0) hasOpenDaySlots = true;

      for (const court of courts) {
        const ordered = [...(court.slots || [])].sort((a, b) => a.start.localeCompare(b.start));
        for (const slot of ordered) {
          if (slot.start < sub.start_time || slot.end > sub.end_time) continue;
          if (cnStamp(date, slot.end) <= nowMs) continue;

          const key = `${venue.id}|${date}|${court.id}|${slot.start}`;
          slots.set(key, {
            venue: venue.short,
            date,
            court: court.name,
            start: slot.start,
            end: slot.end,
            price: slot.price,
            status: slot.status === 'free' ? 'free' : 'unavailable',
          });
        }
      }
    }
  }

  return { slots, hasOpenDaySlots, failed };
}

/* 把连续、同价的可订半小时切片合并成一个时段区间 */
function mergeRanges(slots: Map<string, SlotMeta>, allowedKeys?: Set<string>): FreeRange[] {
  const items = [...slots.entries()]
    .filter(([key, meta]) => meta.status === 'free' && (!allowedKeys || allowedKeys.has(key)))
    .map(([key, meta]) => ({ key, ...meta }))
    .sort((a, b) =>
      `${a.venue}|${a.date}|${a.court}|${a.start}`.localeCompare(`${b.venue}|${b.date}|${b.court}|${b.start}`)
    );

  const ranges: FreeRange[] = [];
  let current: FreeRange | null = null;

  for (const item of items) {
    const sameCourt =
      current !== null &&
      current.venue === item.venue &&
      current.date === item.date &&
      current.court === item.court;

    if (current && sameCourt && current.end === item.start && current.price === item.price) {
      current.end = item.end;
      current.slotCount += 1;
      current.slotKeys.push(item.key);
    } else {
      current = {
        venue: item.venue,
        date: item.date,
        court: item.court,
        start: item.start,
        end: item.end,
        price: item.price,
        slotCount: 1,
        slotKeys: [item.key],
      };
      ranges.push(current);
    }
  }

  return ranges;
}

function buildMessage(kind: 'open' | 'change', ranges: FreeRange[], sub: SubscriptionRow, openDate: string): PushMessage {
  const isOpen = kind === 'open';
  const count = ranges.length;
  const shortDate = openDate.slice(5).replace('-', '/');
  const title = isOpen
    ? count > 0
      ? `12:00 放场 · ${shortDate} 有 ${count} 个可订时段`
      : `12:00 放场 · ${shortDate} 暂无可订时段`
    : `新释放 ${count} 个可订时段`;

  const lines: string[] = [];
  lines.push(isOpen ? '### 网球场空位提醒 · 放场日报' : '### 网球场空位提醒 · 空位释放');
  lines.push('');
  lines.push(
    isOpen
      ? `**${formatDateCN(openDate)}** 的第 4 天排期已开放。`
      : '以下时段刚刚由「不可预订」变为「可预订」。'
  );
  lines.push(`监控时段 **${sub.start_time}–${sub.end_time}** · 共 **${count}** 个可订时段（连续半小时已合并）。`);
  lines.push('');
  lines.push('---');
  lines.push('');

  if (count === 0) {
    lines.push('当前没有符合条件的可订时段。');
    lines.push('');
  } else {
    const groups = new Map<string, FreeRange[]>();
    for (const range of ranges) {
      const key = `${range.venue}|${range.date}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(range);
    }

    for (const [key, items] of groups) {
      const [venue = '', date = openDate] = key.split('|');
      lines.push(`**${venue} · ${formatDateCN(date)}**`);
      for (const range of items.slice(0, MAX_LINES_PER_VENUE)) {
        const price = range.price ? ` · ¥${range.price}/30分钟` : '';
        lines.push(`- ${range.court} \`${range.start}–${range.end}\`${price}`);
      }
      if (items.length > MAX_LINES_PER_VENUE) {
        lines.push(`- 另有 ${items.length - MAX_LINES_PER_VENUE} 个时段，详见订场页`);
      }
      lines.push('');
    }
  }

  lines.push('---');
  lines.push('');
  lines.push(`[立即去订场](${VENUES[0]?.bookUrl ?? ''})`);
  lines.push('');
  lines.push('> 请在微信内打开 · 实际可订情况以订场页为准');

  return { title, desp: lines.join('\n') };
}

async function send(
  env: CloudflareEnv,
  sub: SubscriptionRow,
  message: PushMessage,
  dryRun: boolean,
  today: string,
  maxPush: number
): Promise<boolean> {
  const count = sub.push_count_day === today ? sub.push_count_today || 0 : 0;
  if (count >= maxPush) {
    console.warn(`[scheduler] 订阅 ${sub.id} 今日推送已达上限 ${maxPush}`);
    return false;
  }
  if (dryRun) {
    /* 测试环境不真发微信，但把将要推送的内容打到日志，便于核对排版与数据 */
    console.log(`[scheduler][dry-run] ${message.title}\n${message.desp}`);
    return true;
  }

  let sendKey = '';
  try {
    sendKey = await decryptSecret(sub.sendkey_enc, sub.sendkey_iv, env.SENDKEY_ENC_KEY ?? '');
  } catch (err) {
    console.error(`[scheduler] 订阅 ${sub.id} 解密失败: ${errorMessage(err)}`);
    return false;
  }

  try {
    await pushToWechat(sendKey, message);
  } catch (err) {
    console.error(`[scheduler] 订阅 ${sub.id} 推送失败: ${errorMessage(err)}`);
    return false;
  }

  await env.DB.prepare(
    'UPDATE subscriptions SET last_push_at = ?, push_count_day = ?, push_count_today = ? WHERE id = ?'
  )
    .bind(new Date().toISOString(), today, count + 1, sub.id)
    .run();
  return true;
}

function slotKeyDate(key: string): string {
  return key.split('|')[1] ?? '';
}

/*
 * 本轮观察结果的摘要：key + status，排序后取 SHA-256。
 * 和 subscriptions.state_hash 一致说明 slot 集合与状态都没变，
 * 可以直接跳过 slot_state 的逐行读取（每个订阅约 800 行/轮），
 * 把每轮读放大到「1 行订阅 + 变化时 800 行」。
 */
async function stateHash(slots: Map<string, SlotMeta>): Promise<string> {
  const items = [...slots.entries()].sort(([a], [b]) => a.localeCompare(b));
  return sha256Hex(items.map(([key, meta]) => `${key}=${meta.status}`).join('\n'));
}

/*
 * 只把「新增」或「状态变化」的 slot 写进 slot_state：
 *  - 状态没变 -> 不写，常规轮询在空位没有变化时是 0 行写入；
 *  - 本轮抓取过的日期里消失的 slot -> 删除（场地/时段调整）；
 *  - 超出 4 天窗口的旧日期 -> 删除（跨天清理）；
 *  - 放场窗口只抓了第 4 天，其他日期的行这一轮没有观察数据，保留不动。
 */
async function persistState(
  env: CloudflareEnv,
  subId: string,
  observed: Map<string, SlotMeta>,
  prev: Map<string, string>,
  fetchedDates: Set<string>,
  windowDates: Set<string>,
  now: string
): Promise<number> {
  const statements: D1PreparedStatement[] = [];
  let changed = 0;

  for (const [key, meta] of observed) {
    if (prev.get(key) === meta.status) continue;
    statements.push(
      env.DB.prepare(
        `INSERT INTO slot_state (subscription_id, slot_key, status, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(subscription_id, slot_key)
         DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`
      ).bind(subId, key, meta.status, now)
    );
    changed += 1;
  }

  for (const key of prev.keys()) {
    if (observed.has(key)) continue;
    const date = slotKeyDate(key);
    if (windowDates.has(date) && !fetchedDates.has(date)) continue;
    statements.push(
      env.DB.prepare('DELETE FROM slot_state WHERE subscription_id = ? AND slot_key = ?').bind(subId, key)
    );
    changed += 1;
  }

  if (!statements.length) return 0;
  await env.DB.batch(statements);
  return changed;
}

async function runOnce(env: CloudflareEnv, burst: boolean): Promise<void> {
  if (!env.DB) {
    console.error('[scheduler] 未绑定 D1，跳过本轮');
    return;
  }

  const subscriptions = (
    await env.DB.prepare('SELECT * FROM subscriptions WHERE enabled = 1').all<SubscriptionRow>()
  ).results;

  /* 删除订阅时接口已经会清状态行；这里每小时兜底一次，防止历史漏删的数据一直堆在表里 */
  if (cnSecondsOfDay() % 3600 < 60) {
    await env.DB.prepare(
      'DELETE FROM slot_state WHERE subscription_id NOT IN (SELECT id FROM subscriptions)'
    ).run();
  }
  if (!subscriptions.length) return;

  const today = cnDateKey();
  const allDates = buildDates();
  const openDate = allDates[3] ?? allDates[allDates.length - 1] ?? today;
  /* 放场窗口只查第 4 天，减少上游请求；常规轮查全部 4 天以检测状态变化 */
  const dates = burst ? [openDate] : allDates;
  const fetchedDates = new Set(dates);
  const windowDates = new Set(allDates);
  const pairs = new Set<string>();
  for (const sub of subscriptions) {
    const allowed = new Set<string>(JSON.parse(sub.venues || '[]') as string[]);
    for (const venue of VENUES) {
      if (!allowed.has(venue.key)) continue;
      for (const date of dates) pairs.add(`${venue.id}|${date}`);
    }
  }

  const cache = await fetchSchedules(env, pairs);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const maxPush = Number(env.MAX_PUSH_PER_DAY) || 4;
  const dryRun = env.DRY_RUN === 'true';
  const openSec = parseHHMM(env.OPEN_AT || '12:00');
  /* 放场日报只在放场时间之后的一小段时间内推送，避免在放场前先推一份空日报 */
  const sinceOpen = (cnSecondsOfDay() - openSec + 86400) % 86400;
  const inReportWindow = sinceOpen <= OPEN_REPORT_WINDOW_SEC;
  let openPushed = 0;
  let changePushed = 0;
  let baselines = 0;
  let stateReads = 0;
  let stateWrites = 0;

  for (const sub of subscriptions) {
    try {
      const observed = observe(sub, cache, dates, nowMs, openDate);
      /* 有排期抓取失败时不动快照，否则失败会被记成「不可订」，恢复时误报 */
      if (observed.failed > 0) continue;

      const hash = await stateHash(observed.slots);
      const dirty = hash !== (sub.state_hash || '');
      let isBaseline = false;
      let prev = new Map<string, string>();
      const transitions: string[] = [];

      if (dirty) {
        stateReads += 1;
        const prevRows = (
          await env.DB.prepare('SELECT slot_key, status FROM slot_state WHERE subscription_id = ?')
            .bind(sub.id)
            .all<SlotStateRow>()
        ).results;
        prev = new Map<string, string>(prevRows.map((row) => [row.slot_key, row.status]));
        isBaseline = prev.size === 0;

        /* 事件 B 的候选：上一轮不可订、这一轮可订 */
        if (!isBaseline) {
          for (const [key, meta] of observed.slots) {
            if (meta.status === 'free' && prev.get(key) === 'unavailable') transitions.push(key);
          }
        }

        /*
         * 先把新状态落库，再推送：
         * 推送失败、达到每日上限或中途异常时，下一轮不会把同一批时段再次判定为「新释放」，
         * 从根上避免同一分钟级重复推送。
         */
        stateWrites += await persistState(env, sub.id, observed.slots, prev, fetchedDates, windowDates, now);
        /* 状态落库成功后才更新摘要；写失败时下一轮会重新读状态表重试 */
        await env.DB.prepare('UPDATE subscriptions SET state_hash = ? WHERE id = ?').bind(hash, sub.id).run();
      }

      /* 事件 A：放场日报，每订阅每天一次 */
      if (inReportWindow && sub.last_open_push_day !== today && observed.hasOpenDaySlots) {
        /* 先占位再发送，保证同一份日报最多只发一次 */
        await env.DB.prepare('UPDATE subscriptions SET last_open_push_day = ? WHERE id = ?').bind(today, sub.id).run();
        const ranges = mergeRanges(observed.slots).filter((range) => range.date === openDate);
        if (await send(env, sub, buildMessage('open', ranges, sub, openDate), dryRun, today, maxPush)) {
          openPushed += 1;
        }
      }

      /* 事件 B：不可订 → 可订（首次只建基线；放场窗口由事件 A 覆盖，不重复推） */
      if (dirty) {
        if (isBaseline) {
          baselines += 1;
        } else if (!burst && transitions.length > 0) {
          const ranges = mergeRanges(observed.slots, new Set(transitions));
          if (await send(env, sub, buildMessage('change', ranges, sub, openDate), dryRun, today, maxPush)) {
            changePushed += 1;
          }
        }
      }
    } catch (err) {
      console.error(`[scheduler] 订阅 ${sub.id} 处理失败: ${errorMessage(err)}`);
    }
  }

  console.log(
    `[scheduler] ${env.ENV_NAME || 'local'} · ${dryRun ? 'DRY-RUN' : 'LIVE'} · ` +
      `${subscriptions.length} 订阅 · ${pairs.size} 排期 · ${burst ? '放场窗口' : '常规'} · ` +
      `放场 ${openPushed} · 释放 ${changePushed} · 建基线 ${baselines} · 状态读取 ${stateReads} · 状态写入 ${stateWrites}`
  );
}

/*
 * 由 server/plugins/scheduled.ts 的 cloudflare:scheduled hook 调用。
 * Nitro 的 Worker 入口会传 { controller, env, context }，并用
 * context.waitUntil 等待 hook 的 promise，所以这里 await 完即可。
 */
export async function runScheduler(env: CloudflareEnv | undefined, context: unknown): Promise<void> {
  const bindings = env || bindingsFromTask(context);
  const openSec = parseHHMM(bindings.OPEN_AT || '12:00');
  const burst = isBurst(openSec);
  const rounds = burst ? BURST_ROUNDS : 1;

  for (let round = 0; round < rounds; round += 1) {
    try {
      await runOnce(bindings, burst);
    } catch (err) {
      console.error(`[scheduler] 第 ${round + 1} 轮异常: ${errorMessage(err)}`);
    }
    if (round < rounds - 1) await sleep(BURST_GAP_MS);
  }
}
