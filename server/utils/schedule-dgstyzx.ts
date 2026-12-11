/**
 * 市体育中心小程序排期（独立数据协议，与 server/utils/schedule.ts 的东信加密排期无关）。
 *
 * 上游：GET https://api.dgstyzx.com/api/wechat/gym/reserve?gym_id=5&type=site&date=YYYY-MM-DD
 * 匿名只读、明文 JSON，code === 200 表示成功；data[] 每项是「一片场地 + 该日时段表」。
 * 时段按 60 分钟计费，is_reserved / is_disabled 决定可订状态。
 *
 * 这里直接归一化成共享的 Court[]，让 scheduler.ts 的观察、合并与飞书卡片保持不变。
 */
import type { Court, Slot, Venue } from '../../shared/types';

const API_BASE = 'https://api.dgstyzx.com';

/** 室外网球场共 8 片；id 同时用作 slot_key 的场馆前缀，与东信的 12 位 stId 不冲突 */
export const DGSTYZX_VENUES: Venue[] = [
  {
    id: 5,
    key: 'sports-center',
    name: '市体育中心室外网球场（南城体育路3号）',
    short: '市体育中心',
    bookUrl: 'weixin://',
    source: 'dgstyzx',
  },
];

/** 60 分钟一段，价格即每小时价格 */
const UNIT_MINUTES = 60;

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

/** 抓取某场馆某天的排期；请求失败或业务码异常时抛错，由 scheduler 的失败保护统一处理 */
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
      step: UNIT_MINUTES,
      unitMinutes: UNIT_MINUTES,
      slots: (item.sch ?? [])
        .filter((slot) => Boolean(slot.start_time && slot.end_time))
        .map(toSlot),
    }));
}
