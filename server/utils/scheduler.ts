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
 * 所有提醒统一推送到 FEISHU_WEBHOOK 对应的飞书群。
 *
 * 三类推送：
 *  1. 放场日报：东信每天 OPEN_AT（12:00）放出第 4 天排期时推送（每天一次）
 *  2. 新增可订日：dgstyzx 每天 NEW_DAY_AT（00:00）第 4 天进入 3 天可订窗口时推送（每天一次）
 *  3. 空位释放：某个 slot 从「不可预订」变成「可预订」时，推一遍新释放的时段
 *
 * 两类日报按数据源分开：放场日报只看东信时段，新增可订日只看 dgstyzx 时段，
 * 各自用独立的日期占位字段，互不顶掉。
 *
 * 首次运行只建立状态基线，不把存量空位全量推一遍；
 * 连续、同价且同计费单位的切片合并成一个时段区间，避免把一片场地的多个切片当成多个场次。
 *
 * 抓取失败按「场馆 + 日期」隔离：失败组合沿用库里的旧摘要与旧 slot_state，
 * 其它组合照常判定与推送，不会因一个接口抖动掐掉全部提醒。
 *
 * slot_state 只记录每个 slot 的当前状态，用于检测状态跳变；
 * 状态在推送之前用条件更新认领，推送失败或并发 Cron 都不会重复推送同一批时段。
 */

const CN_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BURST_WINDOW_SEC = 150;
const BURST_ROUNDS = 5;
const BURST_GAP_MS = 5000;
/* 常规轮询频率：周一~周五的场地每分钟抓一次，周六/周日的场地每 5 分钟抓一次 */
const WEEKEND_CHECK_MINUTES = 5;
/* 放场日报只在放场时间之后的这个窗口内推送，错过就等第二天 */
const OPEN_REPORT_WINDOW_SEC = 30 * 60;
/* dgstyzx 的「新增可订日」日报窗口（NEW_DAY_AT 之后），与放场日报互不重叠 */
const NEW_DAY_REPORT_WINDOW_SEC = 30 * 60;
const MAX_LINES_PER_VENUE = 8;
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
  /** 数据源，用于把两类日报分开 */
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
  source: VenueSource;
  slotCount: number;
  slotKeys: string[];
}

interface Observation {
  slots: Map<string, SlotMeta>;
  /** 第 4 天抓到排期的数据源；按来源决定当天哪份日报可以发 */
  openDaySources: Set<VenueSource>;
}

interface PushMessage {
  title: string;
  body: string;
}

interface MonitorState {
  state_hash: string | null;
  last_push_at: string | null;
  push_count_day: string | null;
  push_count_today: number;
  last_open_push_day: string | null;
  last_new_day_push_day: string | null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* D1 的条件更新只在实际改动行时算「认领成功」，用于并发 Cron 下去重 */
function changesOf(result: D1WriteResult | undefined): number {
  return result?.meta?.changes ?? 0;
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

function normalizeHHMM(value: string | undefined, fallback: string): string {
  return value && /^\d{2}:\d{2}$/.test(value) ? value : fallback;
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
function observe(cfg: WatchConfig, cache: ScheduleCache, dates: string[], nowMs: number, openDate: string): Observation {
  const allowed = new Set(cfg.venues);
  const slots = new Map<string, SlotMeta>();
  const openDaySources = new Set<VenueSource>();

  for (const venue of ALL_VENUES) {
    if (!allowed.has(venue.key)) continue;
    const source: VenueSource = venue.source === 'dgstyzx' ? 'dgstyzx' : 'dongxin';
    for (const date of dates) {
      const pair = `${venue.id}|${date}`;
      if (!cache.has(pair)) continue;
      const courts = cache.get(pair);
      if (!courts) continue;
      if (date === openDate && courts.length > 0) openDaySources.add(source);

      for (const court of courts) {
        const unitMinutes = court.unitMinutes ?? 30;
        const ordered = [...(court.slots || [])].sort((a, b) => a.start.localeCompare(b.start));
        for (const slot of ordered) {
          if (slot.start < cfg.start || slot.end > cfg.end) continue;
          if (cnStamp(date, slot.end) <= nowMs) continue;

          const key = `${venue.id}|${date}|${court.id}|${slot.start}`;
          slots.set(key, {
            venue: venue.short,
            date,
            court: court.name,
            start: slot.start,
            end: slot.end,
            price: slot.price,
            unitMinutes,
            source,
            status: slot.status === 'free' ? 'free' : 'unavailable',
          });
        }
      }
    }
  }

  return { slots, openDaySources };
}

/* 把连续、同价、同计费单位的可订切片合并成一个时段区间 */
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
      current.source === item.source;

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
        unitMinutes: item.unitMinutes,
        source: item.source,
        slotCount: 1,
        slotKeys: [item.key],
      };
      ranges.push(current);
    }
  }

  return ranges;
}

function buildMessage(
  kind: 'open' | 'newDay' | 'change',
  ranges: FreeRange[],
  cfg: WatchConfig,
  openDate: string,
  at: string
): PushMessage {
  const isOpen = kind === 'open';
  const isNewDay = kind === 'newDay';
  const count = ranges.length;
  const shortDate = openDate.slice(5).replace('-', '/');
  const title = isOpen
    ? count > 0
      ? `${at} 放场 · ${shortDate} 有 ${count} 个可订时段`
      : `${at} 放场 · ${shortDate} 暂无可订时段`
    : isNewDay
      ? count > 0
        ? `新增可订日 · ${shortDate} 有 ${count} 个可订时段`
        : `新增可订日 · ${shortDate} 暂无可订时段`
      : `新释放 ${count} 个可订时段`;

  const lines: string[] = [];
  lines.push(`**网球场空位提醒 · ${isOpen ? '放场日报' : isNewDay ? '新增可订日' : '空位释放'}**`);
  lines.push('');
  lines.push(
    isOpen
      ? `${formatDateCN(openDate)} 的第 4 天排期已开放。`
      : isNewDay
        ? `${at} 起，${formatDateCN(openDate)} 已进入市体育中心的 3 天可订窗口。`
        : '以下时段刚刚由「不可预订」变为「可预订」。'
  );
  lines.push(`监控时段 **${cfg.start}–${cfg.end}**，共 **${count}** 个可订时段（连续时段已合并）。`);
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
        const unit = range.unitMinutes === 60 ? '/小时' : '/30分钟';
        const price = range.price ? ` · ¥${range.price}${unit}` : '';
        lines.push(`• ${range.court} ${range.start}–${range.end}${price}`);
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
    `SELECT state_hash, last_push_at, push_count_day, push_count_today,
            last_open_push_day, last_new_day_push_day
       FROM monitor_state WHERE id = 1`
  ).first<MonitorState>();
  if (row) return row;

  await env.DB.prepare('INSERT INTO monitor_state (id) VALUES (1) ON CONFLICT(id) DO NOTHING').run();
  return {
    state_hash: null,
    last_push_at: null,
    push_count_day: null,
    push_count_today: 0,
    last_open_push_day: null,
    last_new_day_push_day: null,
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
    .bind(new Date().toISOString(), today, today)
    .run();
  const count = state.push_count_day === today ? state.push_count_today || 0 : 0;
  state.push_count_day = today;
  state.push_count_today = count + 1;
  return true;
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

async function runOnce(env: CloudflareEnv, burst: boolean): Promise<void> {
  if (!env.DB) {
    console.error('[scheduler] 未绑定 D1，跳过本轮');
    return;
  }

  const cfg = watchConfig(env);
  const state = await loadState(env);
  const today = cnDateKey();
  const allDates = buildDates();
  const openDate = allDates[3] ?? allDates[allDates.length - 1] ?? today;
  const secondsOfDay = cnSecondsOfDay();
  const openAt = normalizeHHMM(env.OPEN_AT, '12:00');
  const openSec = parseHHMM(openAt);
  const newDayAt = normalizeHHMM(env.NEW_DAY_AT, '00:00');
  const newDaySec = parseHHMM(newDayAt);
  /* 放场日报只在放场时间之后的一小段时间内推送，避免在放场前先推一份空日报 */
  const sinceOpen = (secondsOfDay - openSec + 86400) % 86400;
  const inReportWindow = sinceOpen <= OPEN_REPORT_WINDOW_SEC;
  /* dgstyzx 的第 4 天在 NEW_DAY_AT 进入 3 天可订窗口，单独一个日报窗口 */
  const sinceNewDay = (secondsOfDay - newDaySec + 86400) % 86400;
  const inNewDayWindow = sinceNewDay <= NEW_DAY_REPORT_WINDOW_SEC;

  /*
   * 常规轮按排期日期分流：周一~周五每分钟查、周六/周日每 5 分钟查一次；
   * 放场窗口是例外，只查第 4 天并连跑 5 轮，避免放场时刻被降频漏掉。
   * 两个日报窗口内也强制抓第 4 天：即使它是周末，也不会因降频错过当天唯一一次日报。
   */
  const weekendTick = Math.floor(secondsOfDay / 60) % WEEKEND_CHECK_MINUTES === 0;
  const regularDates = allDates.filter((date) => !isWeekendDate(date) || weekendTick);
  const forceOpenDate = inReportWindow || inNewDayWindow;
  const dates = burst
    ? [openDate]
    : forceOpenDate
      ? [...new Set([...regularDates, openDate])].sort()
      : regularDates;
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
  const now = new Date(nowMs).toISOString();
  const dryRun = env.DRY_RUN === 'true';
  /* observe 会跳过 cache 为 null 的组合，其余组合全部照常观察 */
  const observed = observe(cfg, cache, dates, nowMs, openDate);
  const fetchedDates = new Set(dates);

  const parts = parseStateHash(state.state_hash);
  for (const [date, part] of await stateHashParts(observed.slots, dates, extraLines)) parts.set(date, part);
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
     * 并发 Cron / 重试不会把同一批时段各推一次。推送失败也不重试。
     */
    const persisted = await persistState(
      env,
      observed.slots,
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

  let openPushed = 0;
  let newDayPushed = 0;
  let changePushed = 0;

  /* 事件 A：东信放场日报，每天一次；占位用条件更新，并发时只有一个轮次发 */
  if (inReportWindow && observed.openDaySources.has('dongxin')) {
    const claimed = await env.DB.prepare(
      `UPDATE monitor_state SET last_open_push_day = ?
       WHERE id = 1 AND (last_open_push_day IS NULL OR last_open_push_day <> ?)`
    )
      .bind(today, today)
      .run();
    if (changesOf(claimed) > 0) {
      state.last_open_push_day = today;
      const ranges = mergeRanges(observed.slots).filter(
        (range) => range.date === openDate && range.source === 'dongxin'
      );
      if (await send(env, buildMessage('open', ranges, cfg, openDate, openAt), dryRun, today, state)) {
        openPushed += 1;
      }
    }
  }

  /* 事件 B：dgstyzx 新增可订日，每天一次；3 天可订窗口在 NEW_DAY_AT 打开 */
  if (inNewDayWindow && observed.openDaySources.has('dgstyzx')) {
    const claimed = await env.DB.prepare(
      `UPDATE monitor_state SET last_new_day_push_day = ?
       WHERE id = 1 AND (last_new_day_push_day IS NULL OR last_new_day_push_day <> ?)`
    )
      .bind(today, today)
      .run();
    if (changesOf(claimed) > 0) {
      state.last_new_day_push_day = today;
      const ranges = mergeRanges(observed.slots).filter(
        (range) => range.date === openDate && range.source === 'dgstyzx'
      );
      if (await send(env, buildMessage('newDay', ranges, cfg, openDate, newDayAt), dryRun, today, state)) {
        newDayPushed += 1;
      }
    }
  }

  /* 事件 C：本轮真正认领的不可订 → 可订（两个日报窗口由事件 A/B 覆盖，不重复推） */
  if (!burst && transitions.length > 0) {
    const ranges = mergeRanges(observed.slots, new Set(transitions));
    if (await send(env, buildMessage('change', ranges, cfg, openDate, openAt), dryRun, today, state)) {
      changePushed += 1;
    }
  }

  const todayPushes = state.push_count_day === today ? state.push_count_today : 0;
  console.log(
    `[scheduler] ${env.ENV_NAME || 'local'} · ${dryRun ? 'DRY-RUN' : 'LIVE'} · ` +
      `${pairs.size} 排期 · ${burst ? '放场窗口' : weekendTick ? '常规+周末' : '常规(仅工作日)'} · ` +
      `监控 ${cfg.venues.join('+')} ${cfg.start}–${cfg.end} · ` +
      `放场 ${openPushed} · 新增可订日 ${newDayPushed} · 释放 ${changePushed} · ` +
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
