import type { CloudflareEnv, Court, D1PreparedStatement, D1WriteResult, Venue, WatchConfig } from '../../shared/types';
import { VENUES, fetchSchedule, normalizeCourts } from './schedule';
import { DGSTYZX_VENUES, fetchDgstyzxSchedule } from './schedule-dgstyzx';
import { sha256Hex } from './crypto';
import { pushToFeishu } from './notify';
import { bindingsFromTask } from './cloudflare';

/*
 * 定时监控（由 server/plugins/scheduled.ts 的 cloudflare:scheduled hook 调用）
 *
 * 没有页面与订阅表：监控范围由环境变量固定（WATCH_VENUES / WATCH_START / WATCH_END），
 * 推送开关由 PUSH_VENUES 固定；所有提醒统一推送到 FEISHU_WEBHOOK 对应的飞书群。
 * PUSH_VENUES 只决定哪些场馆的消息允许发出：被关闭的场馆照常抓取、观察、落库，
 * 状态基线持续推进，重新打开开关时不会把存量空位当成「新释放」补发。
 *
 * 只有一类推送：空位释放 —— 某个 slot 从「不可预订」变成「可预订」时，推一遍新释放的时段。
 * 东信放场日报（12:00）与市体育中心新增可订日（00:00）两类日报已取消，连同它们的
 * 日报窗口、放场 burst 轮询一起移除；新放场的排期只建立状态基线，不单独推送。
 *
 * 首次运行只建立状态基线，不把存量空位全量推一遍；
 * 连续、同价且同计费单位的切片合并成一个时段区间，避免把一片场地的多个切片当成多个场次。
 *
 * 抓取失败按「场馆 + 日期」隔离：失败组合沿用库里的旧摘要与旧 slot_state，
 * 其它组合照常判定与推送，不会因一个接口抖动掐掉全部提醒。
 *
 * slot_state 只记录每个 slot 的当前状态，用于检测状态跳变；
 * 状态在推送之前用条件更新认领，推送失败或并发 Cron 都不会重复推送同一批时段；
 * 推送失败的消息进入 monitor_state.pending_push 队列，下一轮用条件更新认领后重试。
 *
 * 时间字段（slot_state.updated_at、monitor_state.last_push_at）统一写北京时间字符串。
 */

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/* 常规轮询频率：周一~周五的场地每分钟抓一次，周六/周日的场地每 5 分钟抓一次 */
const WEEKEND_CHECK_MINUTES = 5;
const MAX_LINES_PER_VENUE = 8;
/* 推送失败后的重试上限与队列上限，避免一条坏消息无限重试或队列无限增长 */
const MAX_PUSH_ATTEMPTS = 3;
const MAX_PENDING_MESSAGES = 10;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/* 两个数据源共用同一套 Court[] 契约：调度与推送不区分协议，只在抓取时按 source 分发 */
const ALL_VENUES: Venue[] = [...VENUES, ...DGSTYZX_VENUES];

type ScheduleCache = Map<string, Court[] | null>;
type SlotStatus = 'free' | 'unavailable';
type VenueSource = 'dongxin' | 'dgstyzx';

interface SlotMeta {
  venue: string;
  date: string;
  court: string;
  start: string;
  end: string;
  price: number;
  /** 该时段的计费时长（分钟），用于推送卡片里的价格单位 */
  unitMinutes: number;
  /** 上游时段的原始时长（分钟），未按监控窗口裁剪；连续预订时段按它算总价 */
  minutes: number;
  /** 该时段必须整段连续预订：卡片展示总价而不是单价 */
  continuous: boolean;
  /** 所属连续预订块标识：只有同一块内的时段才合并成一行 */
  bookingBlock: string;
  /** 数据源，用于区分合并时段的计费口径 */
  source: VenueSource;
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
  unitMinutes: number;
  /** 合并进来的上游时段总时长（分钟），连续预订时段按它算总价 */
  totalMinutes: number;
  /** 必须整段连续预订：卡片展示总价 */
  continuous: boolean;
  /** 所属连续预订块标识 */
  bookingBlock: string;
  source: VenueSource;
  slotCount: number;
  slotKeys: string[];
}

interface PushMessage {
  title: string;
  body: string;
}

/** 推送失败后存进队列的消息，attempts 为已尝试发送的次数 */
interface PendingMessage extends PushMessage {
  attempts: number;
  /** 该消息涉及的场馆 key，重试时按当前开关决定是否丢弃 */
  venueKeys: string[];
}

interface MonitorState {
  state_hash: string | null;
  push_count_day: string | null;
  push_count_today: number;
  /** monitor_state.pending_push：JSON 序列化的 PendingMessage[] */
  pending_push: string | null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* D1 的条件更新只在实际改动行时算「认领成功」，用于并发 Cron 下去重 */
function changesOf(result: D1WriteResult | undefined): number {
  return result?.meta?.changes ?? 0;
}

function cnNow(): Date {
  return new Date(Date.now() + CN_OFFSET_MS);
}

/* D1 里的时间统一存为北京时间（UTC+8）的 YYYY-MM-DD HH:mm:ss.SSS，字典序即时间序 */
function cnTimestamp(ms = Date.now()): string {
  return new Date(ms + CN_OFFSET_MS).toISOString().replace('T', ' ').replace('Z', '');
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

function normalizeHHMM(value: string | undefined, fallback: string): string {
  if (!value || !/^\d{2}:\d{2}$/.test(value)) return fallback;
  const [hour = 0, minute = 0] = value.split(':').map(Number);
  return hour < 24 && minute < 60 ? value : fallback;
}

/* 北京时间某日 hh:mm 对应的真实时间戳 */
function cnStamp(dateKey: string, hhmm: string): number {
  const [year = 0, month = 1, day = 1] = dateKey.split('-').map(Number);
  const [hour = 0, minute = 0] = hhmm.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour - 8, minute);
}

/* 日期字符串的星期（0=周日…6=周六），按 UTC 日历算，不受运行时区影响 */
function dateWeekday(dateKey: string): number {
  const [year = 1970, month = 1, day = 1] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function isWeekendDate(dateKey: string): boolean {
  const weekday = dateWeekday(dateKey);
  return weekday === 0 || weekday === 6;
}

function formatDateCN(dateKey: string): string {
  const [, month = 1, day = 1] = dateKey.split('-').map(Number);
  const weekday = WEEKDAYS[dateWeekday(dateKey)] ?? '';
  return `${month} 月 ${day} 日（${weekday}）`;
}

/* HH:MM（或 HH:MM:SS）转成当天的分钟数 */
function minutesOf(hhmm: string): number {
  const [hour = 0, minute = 0] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
}

/* 时段时长（分钟）；跨零点时按次日算，零长度时段返回 0 */
function durationMinutes(start: string, end: string): number {
  const diff = minutesOf(end) - minutesOf(start);
  return diff >= 0 ? diff : diff + 24 * 60;
}

/* 总价保留两位小数，避免浮点误差出现 59.999999 这类展示 */
function formatAmount(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/* 固定监控范围：未知场馆与非法时间回退到默认值，避免配置错误导致空跑 */
function watchConfig(env: CloudflareEnv): WatchConfig {
  const allowed = ALL_VENUES.map((venue) => venue.key);
  const configured = (env.WATCH_VENUES || '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => allowed.includes(item));
  const venues = configured.length ? [...new Set(configured)] : allowed;

  const start = normalizeHHMM(env.WATCH_START, '18:00');
  const end = normalizeHHMM(env.WATCH_END, '22:00');
  return start < end ? { venues, start, end } : { venues, start: '18:00', end: '22:00' };
}

/*
 * 推送开关：只列在 PUSH_VENUES 里的场馆允许发飞书消息。
 * 未配置或全非法时回退为全部允许（与 WATCH_VENUES 相同口径，避免配置笔误静默停发）；
 * 显式写 none/off 则关闭全部推送，监控与状态基线照常运行。
 */
function pushVenues(env: CloudflareEnv): Set<string> {
  const raw = (env.PUSH_VENUES ?? '').trim();
  if (/^(none|off)$/i.test(raw)) return new Set();
  const allowed = ALL_VENUES.map((venue) => venue.key);
  const configured = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => allowed.includes(item));
  return new Set(configured.length ? configured : allowed);
}

/* slot_key 的第一段是场馆 id，用它判断该时段属于哪个推送开关 */
function venueKeyOf(slotKey: string): string {
  const id = Number(slotKey.split('|')[0]);
  return ALL_VENUES.find((venue) => venue.id === id)?.key ?? '';
}

/* 已合并时段用的是场馆简称，映射回 key 供重试消息记录推送开关归属 */
function venueKeysOf(ranges: FreeRange[]): string[] {
  return [
    ...new Set(ranges.map((range) => ALL_VENUES.find((venue) => venue.short === range.venue)?.key ?? '')),
  ].filter(Boolean);
}

/* 按 (venueId|date) 去重抓取，避免同一轮重复请求上游；按 source 分发到各自的数据协议 */
async function fetchSchedules(env: CloudflareEnv, pairs: Set<string>): Promise<ScheduleCache> {
  const cache: ScheduleCache = new Map();
  await Promise.all(
    [...pairs].map(async (key) => {
      const [venueId, date] = key.split('|');
      try {
        const venue = ALL_VENUES.find((item) => item.id === Number(venueId));
        const courts =
          venue && venue.source === 'dgstyzx'
            ? await fetchDgstyzxSchedule(venue.id, date ?? '')
            : normalizeCourts(await fetchSchedule(Number(venueId), date ?? '', env));
        cache.set(key, courts);
      } catch (err) {
        console.error(`[scheduler] 排期抓取失败 ${key}: ${errorMessage(err)}`);
        cache.set(key, null);
      }
    })
  );
  return cache;
}

/*
 * 收集监控时段内每个 slot 的状态。
 * cache 为 null 的 (场馆, 日期) 组合直接跳过，其旧摘要与旧 slot_state
 * 由 runOnce 原样保留，避免抓取失败被记成「不可订」；其它组合照常观察。
 */
function observe(cfg: WatchConfig, cache: ScheduleCache, dates: string[], nowMs: number): Map<string, SlotMeta> {
  const allowed = new Set(cfg.venues);
  const slots = new Map<string, SlotMeta>();

  for (const venue of ALL_VENUES) {
    if (!allowed.has(venue.key)) continue;
    const source: VenueSource = venue.source === 'dgstyzx' ? 'dgstyzx' : 'dongxin';
    for (const date of dates) {
      const pair = `${venue.id}|${date}`;
      if (!cache.has(pair)) continue;
      const courts = cache.get(pair);
      if (!courts) continue;

      for (const court of courts) {
        const unitMinutes = court.unitMinutes ?? 30;
        const ordered = [...(court.slots || [])].sort((a, b) => a.start.localeCompare(b.start));
        for (const slot of ordered) {
          /* 与监控窗口取交集：跨界时段不再整段丢弃，只观察落在窗口内的部分 */
          const start = slot.start < cfg.start ? cfg.start : slot.start;
          const end = slot.end > cfg.end ? cfg.end : slot.end;
          if (start >= end) continue;
          if (cnStamp(date, end) <= nowMs) continue;

          /* slot_key 仍用上游原始起点，保证裁剪前后状态与摘要稳定 */
          const key = `${venue.id}|${date}|${court.id}|${slot.start}`;
          slots.set(key, {
            venue: venue.short,
            date,
            court: court.name,
            start,
            end,
            price: slot.price,
            unitMinutes,
            /* 连续预订必须订满整段，总价按上游原始时长算，不受窗口裁剪影响 */
            minutes: durationMinutes(slot.start, slot.end),
            continuous: slot.continuous === true,
            bookingBlock: slot.bookingBlock ?? '',
            source,
            status: slot.status === 'free' ? 'free' : 'unavailable',
          });
        }
      }
    }
  }

  return slots;
}

/*
 * 整理可订时段：
 *  - 必须连续预订的时段（如「两小时起订」的块）：相邻、同价、同计费单位的合并成整段；
 *  - 其余时段：按单个时段各自成行，不合并。
 */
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
      current.court === item.court &&
      current.unitMinutes === item.unitMinutes &&
      current.continuous === item.continuous &&
      current.source === item.source;

    /* 只有必须连续预订的时段才合并，普通时段可以单独预订，逐个分行展示 */
    const mergeable =
      item.continuous &&
      current !== null &&
      sameCourt &&
      /* 只在同一个预订块内合并：滨江晚间 18:00–20:00 与 20:00–22:00 是两块，各占一行 */
      current.bookingBlock === item.bookingBlock &&
      current.end === item.start &&
      current.price === item.price;

    if (current && mergeable) {
      current.end = item.end;
      current.totalMinutes += item.minutes;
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
        unitMinutes: item.unitMinutes,
        totalMinutes: item.minutes,
        continuous: item.continuous,
        bookingBlock: item.bookingBlock,
        source: item.source,
        slotCount: 1,
        slotKeys: [item.key],
      };
      ranges.push(current);
    }
  }

  return ranges;
}

/*
 * 单行价格：
 *  - 需连续预订的场地只能整段订，直接给总价，不展示单个时间段的单价；
 *  - 其余场地仍展示单价与计费单位。
 */
function rangePriceLabel(range: FreeRange): string {
  if (!range.price) return '';
  if (range.continuous && range.totalMinutes > 0 && range.unitMinutes > 0) {
    return ` · ¥${formatAmount((range.price * range.totalMinutes) / range.unitMinutes)}`;
  }
  const unit = range.unitMinutes === 60 ? '/小时' : '/30分钟';
  return ` · ¥${range.price}${unit}`;
}

function buildMessage(ranges: FreeRange[], cfg: WatchConfig): PushMessage {
  const count = ranges.length;
  const title = `新释放 ${count} 个可订时段`;

  const hasContinuous = ranges.some((range) => range.continuous);
  const hasUnitPrice = ranges.some((range) => !range.continuous);

  const lines: string[] = [];
  lines.push('**网球场空位提醒 · 空位释放**');
  lines.push('');
  lines.push('以下时段刚刚由「不可预订」变为「可预订」。');
  const summary = `监控时段 **${cfg.start}–${cfg.end}**，共 **${count}** 个可订时段`;
  lines.push(hasContinuous ? `${summary}（需连续预订的时段已合并为整段）。` : `${summary}。`);
  if (hasContinuous && hasUnitPrice) {
    lines.push('需连续预订的场地价格为该时段的**总价**；其余场地按单个时段分行，价格为**单价**。');
  } else if (hasContinuous) {
    lines.push('以下场地需连续预订，价格为该时段的**总价**。');
  } else {
    lines.push('价格均为该场地的**单价**，不是整个时段的总价。');
  }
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
      const [venue = '', date = ''] = key.split('|');
      lines.push(`**${venue} · ${formatDateCN(date)}**`);
      for (const range of items.slice(0, MAX_LINES_PER_VENUE)) {
        lines.push(`• ${range.court} ${range.start}–${range.end}${rangePriceLabel(range)}`);
      }
      if (items.length > MAX_LINES_PER_VENUE) {
        lines.push(`• 另有 ${items.length - MAX_LINES_PER_VENUE} 个时段，详见订场页`);
      }
      lines.push('');
    }
  }

  lines.push('[打开微信](weixin://)');
  lines.push('');
  lines.push('请在微信中打开订场页 · 实际可订情况以订场页为准');

  return { title, body: lines.join('\n') };
}

async function loadState(env: CloudflareEnv): Promise<MonitorState> {
  const row = await env.DB.prepare(
    `SELECT state_hash, push_count_day, push_count_today, pending_push
       FROM monitor_state WHERE id = 1`
  ).first<MonitorState>();
  if (row) return row;

  await env.DB.prepare('INSERT INTO monitor_state (id) VALUES (1) ON CONFLICT(id) DO NOTHING').run();
  return {
    state_hash: null,
    push_count_day: null,
    push_count_today: 0,
    pending_push: null,
  };
}

async function send(
  env: CloudflareEnv,
  message: PushMessage,
  dryRun: boolean,
  today: string,
  state: MonitorState
): Promise<boolean> {
  if (dryRun) {
    /* 测试环境不真发飞书，但把将要推送的内容打到日志，便于核对排版与数据 */
    console.log(`[scheduler][dry-run] ${message.title}\n${message.body}`);
    return true;
  }

  try {
    await pushToFeishu(env.FEISHU_WEBHOOK ?? '', env.FEISHU_WEBHOOK_SECRET, message);
  } catch (err) {
    console.error(`[scheduler] 推送失败: ${errorMessage(err)}`);
    return false;
  }

  /* 计数用 SQL 自增，避免并发推送时后写覆盖先写 */
  await env.DB.prepare(
    `UPDATE monitor_state
       SET last_push_at = ?,
           push_count_day = ?,
           push_count_today = CASE WHEN push_count_day = ? THEN push_count_today + 1 ELSE 1 END
     WHERE id = 1`
  )
    .bind(cnTimestamp(), today, today)
    .run();
  const count = state.push_count_day === today ? state.push_count_today || 0 : 0;
  state.push_count_day = today;
  state.push_count_today = count + 1;
  return true;
}

/* ---------- 推送失败重试队列（monitor_state.pending_push） ---------- */

function parsePending(raw: string | null): PendingMessage[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PendingMessage =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as PendingMessage).title === 'string' &&
        typeof (item as PendingMessage).body === 'string' &&
        Number.isFinite((item as PendingMessage).attempts) &&
        Array.isArray((item as PendingMessage).venueKeys)
    );
  } catch {
    console.warn('[scheduler] 待推送队列格式异常，按空队列处理');
    return [];
  }
}

/* 空队列写 NULL；超出上限时只保留最早的若干条 */
function serializePending(queue: PendingMessage[]): string | null {
  return queue.length ? JSON.stringify(queue.slice(0, MAX_PENDING_MESSAGES)) : null;
}

/* 队列的 compare-and-set：旧值被并发轮次改过时不写回，也不算认领成功 */
async function casPending(
  env: CloudflareEnv,
  oldRaw: string,
  next: string | null,
  state: MonitorState
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE monitor_state SET pending_push = ?
      WHERE id = 1 AND COALESCE(pending_push, '') = ?`
  )
    .bind(next, oldRaw)
    .run();
  if (changesOf(result) === 0) return false;
  state.pending_push = next;
  return true;
}

async function reloadPending(env: CloudflareEnv, state: MonitorState): Promise<string> {
  const row = await env.DB.prepare('SELECT pending_push FROM monitor_state WHERE id = 1').first<{
    pending_push: string | null;
  }>();
  state.pending_push = row?.pending_push ?? null;
  return state.pending_push ?? '';
}

/* 按内容移除已认领的队首；并发入队后仍能正确清理 */
async function dropPendingHead(
  env: CloudflareEnv,
  claimed: PendingMessage,
  state: MonitorState
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = await reloadPending(env, state);
    const queue = parsePending(state.pending_push);
    const index = queue.findIndex(
      (item) => item.title === claimed.title && item.body === claimed.body && item.attempts === claimed.attempts
    );
    if (index < 0) return;
    queue.splice(index, 1);
    if (await casPending(env, raw, serializePending(queue), state)) return;
  }
  console.warn('[scheduler] 待推送队列清理遇到并发冲突，下轮会继续处理');
}

/* 每轮开头最多重试队首 1 条，返回成功推送的条数 */
async function retryPending(
  env: CloudflareEnv,
  dryRun: boolean,
  today: string,
  state: MonitorState,
  pushOn: Set<string>
): Promise<number> {
  const queue = parsePending(state.pending_push);
  const head = queue[0];
  if (!head) return 0;

  const allClosed = head.venueKeys.length > 0 && head.venueKeys.every((key) => !pushOn.has(key));
  if (head.attempts >= MAX_PUSH_ATTEMPTS || allClosed) {
    console.warn(`[scheduler] 放弃待推送消息（重试超限或场馆开关全关）：${head.title}`);
    await dropPendingHead(env, head, state);
    return 0;
  }

  const claimed: PendingMessage = { ...head, attempts: head.attempts + 1 };
  const claimedRaw = serializePending([claimed, ...queue.slice(1)])!;
  /* 只有 CAS 成功的轮次才拿到这条消息的发送权 */
  if (!(await casPending(env, state.pending_push ?? '', claimedRaw, state))) return 0;

  if (await send(env, head, dryRun, today, state)) {
    await dropPendingHead(env, claimed, state);
    return 1;
  }
  console.warn(`[scheduler] 推送重试失败（第 ${claimed.attempts}/${MAX_PUSH_ATTEMPTS} 次）：${head.title}`);
  return 0;
}

/* 本轮新消息推送失败时入队；并发冲突时以最新队列值再试一次 */
async function enqueuePending(
  env: CloudflareEnv,
  message: PushMessage,
  venueKeys: string[],
  state: MonitorState
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const raw = state.pending_push ?? '';
    const queue = parsePending(state.pending_push);
    if (queue.length >= MAX_PENDING_MESSAGES) {
      console.error(`[scheduler] 待推送队列已满，丢弃：${message.title}`);
      return;
    }
    queue.push({ ...message, attempts: 1, venueKeys });
    if (await casPending(env, raw, serializePending(queue), state)) {
      console.warn(`[scheduler] 推送失败，消息已入队待重试：${message.title}`);
      return;
    }
    await reloadPending(env, state);
  }
  console.error(`[scheduler] 待推送队列并发冲突，消息未能入队：${message.title}`);
}

function slotKeyDate(key: string): string {
  return key.split('|')[1] ?? '';
}

/*
 * 摘要按日期分段，每段是该日「slot key + status」排序后的 SHA-256。
 * 周末降频跳过的日期沿用库里的分段摘要；抓取失败的 (场馆, 日期) 组合
 * 用库里已有的行补进分段，因此部分抓取的轮次不会被误判成状态变化。
 * 整体摘要一致说明 slot 集合与状态都没变，可以跳过 slot_state 的逐行读取。
 */
async function stateHashParts(
  slots: Map<string, SlotMeta>,
  dates: string[],
  extraLines: Map<string, string[]> = new Map()
): Promise<Map<string, string>> {
  const lines = new Map<string, string[]>(dates.map((date) => [date, []]));
  for (const [date, items] of extraLines) {
    const bucket = lines.get(date);
    if (bucket) bucket.push(...items);
  }
  for (const [key, meta] of slots) lines.get(meta.date)?.push(`${key}=${meta.status}`);

  const parts = new Map<string, string>();
  for (const [date, bucket] of lines) {
    parts.set(date, await sha256Hex(bucket.sort((a, b) => a.localeCompare(b)).join('\n')));
  }
  return parts;
}

/* 兼容旧版单一 SHA-256：无法按日期拆分的旧值视为空，下一轮会重建分段摘要 */
function parseStateHash(raw: string | null): Map<string, string> {
  const parts = new Map<string, string>();
  for (const line of (raw || '').split('\n')) {
    const match = /^(\d{4}-\d{2}-\d{2})=([0-9a-f]{64})$/.exec(line);
    if (match?.[1] && match[2]) parts.set(match[1], match[2]);
  }
  return parts;
}

function serializeStateHash(parts: Map<string, string>): string {
  return [...parts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, hash]) => `${date}=${hash}`)
    .join('\n');
}

interface PersistResult {
  writes: number;
  /* 真正由本轮认领的「不可订 → 可订」slot；其它并发轮次认领的不会重复推送 */
  transitions: string[];
}

/*
 * 用条件更新认领状态变化：
 *  - 更新必须带「读到的旧状态」，并发 Cron 下只有第一个写入者会改动成功；
 *  - 只有 unavailable → free 且实际改动 1 行的 slot 才计入本轮推送；
 *  - 新增、删除同样带旧状态条件，避免过期观察结果覆盖更新的状态；
 *  - 本轮成功抓取过的组合里消失的 slot -> 删除；超出 4 天窗口的旧日期 -> 删除；
 *  - 抓取失败的 (场馆, 日期) 组合、降频跳过的日期：旧行保留不动。
 */
async function persistState(
  env: CloudflareEnv,
  observed: Map<string, SlotMeta>,
  prev: Map<string, string>,
  fetchedDates: Set<string>,
  windowDates: Set<string>,
  protectedKeys: Set<string>,
  now: string
): Promise<PersistResult> {
  const statements: D1PreparedStatement[] = [];
  const transitionIndexes = new Map<number, string>();

  for (const [key, meta] of observed) {
    const prevStatus = prev.get(key);
    if (prevStatus === meta.status) continue;

    if (prevStatus === undefined) {
      statements.push(
        env.DB.prepare(
          'INSERT INTO slot_state (slot_key, status, updated_at) VALUES (?, ?, ?) ON CONFLICT(slot_key) DO NOTHING'
        ).bind(key, meta.status, now)
      );
    } else {
      statements.push(
        env.DB.prepare(
          'UPDATE slot_state SET status = ?, updated_at = ? WHERE slot_key = ? AND status = ?'
        ).bind(meta.status, now, key, prevStatus)
      );
      if (prevStatus === 'unavailable' && meta.status === 'free') {
        transitionIndexes.set(statements.length - 1, key);
      }
    }
  }

  for (const [key, prevStatus] of prev) {
    if (observed.has(key)) continue;
    /* 抓取失败的组合没有新观察数据，旧行不能删 */
    if (protectedKeys.has(key)) continue;
    const date = slotKeyDate(key);
    if (windowDates.has(date) && !fetchedDates.has(date)) continue;
    statements.push(
      env.DB.prepare('DELETE FROM slot_state WHERE slot_key = ? AND status = ?').bind(key, prevStatus)
    );
  }

  if (!statements.length) return { writes: 0, transitions: [] };
  const results = await env.DB.batch(statements);
  const transitions: string[] = [];
  for (const [index, key] of transitionIndexes) {
    if (changesOf(results[index]) > 0) transitions.push(key);
  }
  const writes = results.reduce((sum, result) => sum + changesOf(result), 0);
  return { writes, transitions };
}

async function runOnce(env: CloudflareEnv): Promise<void> {
  if (!env.DB) {
    console.error('[scheduler] 未绑定 D1，跳过本轮');
    return;
  }

  const cfg = watchConfig(env);
  const state = await loadState(env);
  const pushOn = pushVenues(env);
  const dryRun = env.DRY_RUN === 'true';
  const today = cnDateKey();

  /* 轮首：重试上一轮推送失败的消息（每轮最多 1 条，避免刷屏） */
  const retried = parsePending(state.pending_push).length
    ? await retryPending(env, dryRun, today, state, pushOn)
    : 0;

  const allDates = buildDates();
  const secondsOfDay = cnSecondsOfDay();

  /* 常规轮按排期日期分流：周一~周五每分钟查、周六/周日每 5 分钟查一次 */
  const weekendTick = Math.floor(secondsOfDay / 60) % WEEKEND_CHECK_MINUTES === 0;
  const dates = allDates.filter((date) => !isWeekendDate(date) || weekendTick);
  const windowDates = new Set(allDates);
  const allowed = new Set(cfg.venues);
  const pairs = new Set<string>();
  for (const venue of ALL_VENUES) {
    if (!allowed.has(venue.key)) continue;
    for (const date of dates) pairs.add(`${venue.id}|${date}`);
  }
  if (!pairs.size) {
    console.error('[scheduler] 没有可监控的场馆，请检查 WATCH_VENUES');
    return;
  }

  const cache = await fetchSchedules(env, pairs);
  /*
   * 抓取失败按「场馆 + 日期」隔离：失败组合沿用 D1 里旧的 slot_state 行，
   * 既不参与观察与推送，也不被误删；同一天其它成功的场馆照常判定、照常推送。
   * 旧实现遇到任一失败就整轮 return，会让一个数据源的抖动掐掉全部场馆的提醒。
   */
  const failedPairs = [...cache.entries()]
    .filter(([, courts]) => courts === null)
    .map(([key]) => key);
  const failedPrefixes = failedPairs.map((key) => `${key.split('|').slice(0, 2).join('|')}|`);
  if (failedPairs.length > 0) {
    console.warn(
      `[scheduler] ${failedPairs.length} 个排期抓取失败，本轮保留其旧状态: ${failedPairs.slice(0, 6).join(', ')}`
    );
  }

  let stateReads = 0;
  let prevRows: SlotStateRow[] | null = null;
  if (failedPairs.length > 0) {
    stateReads += 1;
    prevRows = (await env.DB.prepare('SELECT slot_key, status FROM slot_state').all<SlotStateRow>()).results;
  }
  /* 失败组合的旧行：补进分段摘要，且本轮不删除 */
  const protectedKeys = new Set<string>();
  const extraLines = new Map<string, string[]>();
  if (prevRows) {
    for (const row of prevRows) {
      if (!failedPrefixes.some((prefix) => row.slot_key.startsWith(prefix))) continue;
      protectedKeys.add(row.slot_key);
      const date = slotKeyDate(row.slot_key);
      const bucket = extraLines.get(date) ?? [];
      bucket.push(`${row.slot_key}=${row.status}`);
      extraLines.set(date, bucket);
    }
  }

  const nowMs = Date.now();
  const now = cnTimestamp(nowMs);
  /* observe 会跳过 cache 为 null 的组合，其余组合全部照常观察 */
  const observed = observe(cfg, cache, dates, nowMs);
  const fetchedDates = new Set(dates);

  const parts = parseStateHash(state.state_hash);
  for (const [date, part] of await stateHashParts(observed, dates, extraLines)) parts.set(date, part);
  /* 超出 4 天窗口的旧分段直接丢弃，避免摘要无限增长 */
  for (const date of parts.keys()) if (!windowDates.has(date)) parts.delete(date);
  const hash = serializeStateHash(parts);
  const expectedHash = state.state_hash || '';
  const dirty = hash !== expectedHash;
  let isBaseline = false;
  let transitions: string[] = [];
  let stateWrites = 0;

  if (dirty) {
    if (!prevRows) {
      stateReads += 1;
      prevRows = (await env.DB.prepare('SELECT slot_key, status FROM slot_state').all<SlotStateRow>()).results;
    }
    const prev = new Map<string, string>(prevRows.map((row) => [row.slot_key, row.status]));
    isBaseline = prev.size === 0;

    /*
     * 状态先落库、且用条件更新认领：
     * 只有真正把 unavailable 改成 free 的轮次才拿到这批 slot 的推送权，
     * 并发 Cron 不会把同一批时段各推一次；推送失败的消息入队，下一轮认领重试。
     */
    const persisted = await persistState(
      env,
      observed,
      prev,
      fetchedDates,
      windowDates,
      protectedKeys,
      now
    );
    stateWrites += persisted.writes;
    transitions = persisted.transitions;

    /* 摘要也带旧值条件，防止旧轮次把已推进的 state_hash 写回去 */
    const claimedHash = await env.DB.prepare(
      'UPDATE monitor_state SET state_hash = ? WHERE id = 1 AND COALESCE(state_hash, \'\') = ?'
    )
      .bind(hash, expectedHash)
      .run();
    if (changesOf(claimedHash) > 0) state.state_hash = hash;
  }

  let changePushed = retried;

  /* 本轮真正认领的不可订 → 可订，按推送开关过滤；关闭的场馆照常落库，只是不发消息 */
  const pushable = transitions.filter((key) => pushOn.has(venueKeyOf(key)));
  const suppressed = transitions.length - pushable.length;
  if (pushable.length > 0) {
    const ranges = mergeRanges(observed, new Set(pushable));
    if (ranges.length > 0) {
      const message = buildMessage(ranges, cfg);
      if (await send(env, message, dryRun, today, state)) changePushed += 1;
      else await enqueuePending(env, message, venueKeysOf(ranges), state);
    }
  }

  const pendingCount = parsePending(state.pending_push).length;
  const todayPushes = state.push_count_day === today ? state.push_count_today : 0;
  console.log(
    `[scheduler] ${env.ENV_NAME || 'local'} · ${dryRun ? 'DRY-RUN' : 'LIVE'} · ` +
      `${pairs.size} 排期 · ${weekendTick ? '常规+周末' : '常规(仅工作日)'} · ` +
      `监控 ${cfg.venues.join('+')} ${cfg.start}–${cfg.end} · ` +
      `推送 ${[...pushOn].join('+') || '全关'} · ` +
      `释放 ${changePushed}（含重试 ${retried}）· 开关拦截 ${suppressed} · 待重试 ${pendingCount} · ` +
      `抓取失败 ${failedPairs.length} · ${isBaseline ? '建基线' : '基线就绪'} · ` +
      `今日推送 ${todayPushes} 条 · 状态读取 ${stateReads} · 状态写入 ${stateWrites}`
  );
}

/*
 * 由 server/plugins/scheduled.ts 的 cloudflare:scheduled hook 调用。
 * Nitro 的 Worker 入口会传 { controller, env, context }，并用
 * context.waitUntil 等待 hook 的 promise，所以这里 await 完即可。
 */
export async function runScheduler(env: CloudflareEnv | undefined, context: unknown): Promise<void> {
  const bindings = env || bindingsFromTask(context);
  try {
    await runOnce(bindings);
  } catch (err) {
    console.error(`[scheduler] 本轮异常: ${errorMessage(err)}`);
  }
}
