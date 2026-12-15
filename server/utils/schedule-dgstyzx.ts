/**
 * 市体育中心小程序排期（独立数据协议，与 server/utils/schedule.ts 的东信加密排期无关）。
 *
 * 上游：GET https://api.dgstyzx.com/api/wechat/gym/reserve?gym_id=5&type=site&date=YYYY-MM-DD
 * 匿名只读、明文 JSON，code === 200 表示成功；data[] 每项是「一片场地 + 该日时段表」。
 *
 * 计费规则（gym/info?gym_id=5）：
 *  - site_bill_unit = 60，price 是「元/小时」；
 *  - 白天 1 小时起订；
 *  - 晚间 18:00–20:00 上游就是一条 2 小时行，只能整段预订；
 *  - 晚间 20:00–22:00 上游拆成 20:00–21:00、21:00–22:00 两行，
 *    实际支持单小时预订（线上存在「20:00 已订 / 21:00 空闲」的场地），两行各自独立提醒。
 *
 * 这里直接归一化成共享的 Court[]：18:00–20:00 输出 2 小时块，其余保留 1 小时切片，
 * 让 scheduler.ts 的观察、合并与飞书卡片保持不变。
 */
import type { Court, Slot, Venue } from '../../shared/types';

const API_BASE = 'https://api.dgstyzx.com';

/** 室外网球场共 8 片；id 同时用作 slot_key 的场馆前缀，与东信的 12 位 stId 不冲突 */
export const DGSTYZX_VENUES: Venue[] = [
  {
    id: 5,
    key: 'sports-center',
    short: '市体育中心',
    source: 'dgstyzx',
  },
];

/** site_bill_unit=60：价格按小时显示；不是时段长度 */
const BILL_UNIT_MINUTES = 60;

/** 只能整段预订的 2 小时块：上游本身就是一条 2 小时行，拆不开 */
const EVENING_BLOCKS = [{ start: '18:00', end: '20:00' }] as const;

interface RawSlot {
  start_time: string;
  end_time: string;
  price?: number | string;
  is_reserved?: boolean;
  is_disabled?: boolean;
}

interface RawSite {
  site?: { id: number | string; name: string };
  sch?: RawSlot[];
}

interface ReserveResponse {
  code: number;
  message?: string;
  data?: RawSite[] | null;
}

function toSlot(raw: RawSlot): Slot {
  const status: Slot['status'] = raw.is_reserved ? 'booked' : raw.is_disabled ? 'closed' : 'free';
  return {
    start: raw.start_time.slice(0, 5),
    end: raw.end_time.slice(0, 5),
    price: Number(raw.price) || 0,
    status,
  };
}

function priceOf(raw: RawSlot): number {
  return Number(raw.price) || 0;
}

/**
 * 归一化一片场地的时段表：
 *  - EVENING_BLOCKS 覆盖的区间按整段处理：只有「块内切片连续、同价且全部可订」才输出 free；
 *  - 落在块区间内的原始切片一律不单独输出，避免出现订不了的碎片时段；
 *  - 其余时段（白天，以及支持单小时预订的 20:00–21:00、21:00–22:00）保持原始 1 小时切片。
 */
function normalizeSlots(rawSlots: RawSlot[]): Slot[] {
  const byStart = new Map<string, RawSlot>();
  for (const raw of rawSlots) {
    if (!raw.start_time || !raw.end_time) continue;
    byStart.set(raw.start_time.slice(0, 5), raw);
  }

  const inBlock = (raw: RawSlot): boolean => {
    const start = raw.start_time.slice(0, 5);
    const end = raw.end_time.slice(0, 5);
    return EVENING_BLOCKS.some((block) => start >= block.start && end <= block.end);
  };

  const blocks: Slot[] = [];

  for (const block of EVENING_BLOCKS) {
    const parts: RawSlot[] = [];
    let cursor: string = block.start;
    while (cursor < block.end) {
      const part = byStart.get(cursor);
      const end = part?.end_time.slice(0, 5) ?? '';
      if (!part || end <= cursor || end > block.end) break;
      parts.push(part);
      cursor = end;
    }
    /* 上游缺行或时间不连续时，本块不输出，宁可漏观察也不误报 */
    if (cursor !== block.end || parts.length === 0) continue;

    const price = priceOf(parts[0]!);
    const samePrice = parts.every((part) => priceOf(part) === price);
    const allFree = parts.every((part) => !part.is_reserved && !part.is_disabled);
    const anyReserved = parts.some((part) => part.is_reserved);
    blocks.push({
      start: block.start,
      end: block.end,
      price,
      status: allFree && samePrice ? 'free' : anyReserved ? 'booked' : 'closed',
      /* 两小时起订：整块必须连续预订，推送卡片按整段总价展示 */
      continuous: true,
      bookingBlock: `${block.start}-${block.end}`,
    });
  }

  const singles = rawSlots.filter((raw) => Boolean(raw.start_time && raw.end_time) && !inBlock(raw)).map(toSlot);

  return [...singles, ...blocks].sort((a, b) => a.start.localeCompare(b.start));
}

/** 抓取某场馆某天的排期；请求失败或业务码异常时抛错，由 scheduler 按日期隔离失败 */
export async function fetchDgstyzxSchedule(gymId: number, date: string): Promise<Court[]> {
  const url = `${API_BASE}/api/wechat/gym/reserve?gym_id=${gymId}&type=site&date=${encodeURIComponent(date)}`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 MicroMessenger/8.0',
    },
  });
  if (!res.ok) throw new Error(`排期接口 HTTP ${res.status}`);

  const json = (await res.json()) as ReserveResponse;
  if (json.code !== 200) throw new Error(json.message || '排期获取失败');
  if (!Array.isArray(json.data)) throw new Error('接口未返回排期数据');

  return json.data
    .filter((item) => item.site?.id !== undefined && Array.isArray(item.sch))
    .map((item): Court => ({
      id: item.site!.id,
      name: item.site!.name,
      unitMinutes: BILL_UNIT_MINUTES,
      slots: normalizeSlots((item.sch ?? []).filter((slot) => Boolean(slot.start_time && slot.end_time))),
    }));
}
