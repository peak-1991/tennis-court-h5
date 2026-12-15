/** 前后端共享类型：Cloudflare 绑定、排期数据 */

/** D1 写操作的返回值，只取并发认领需要的变更行数 */
export interface D1WriteResult {
  meta?: { changes?: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<D1WriteResult>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1WriteResult[]>;
}

/** wrangler.jsonc 的 vars + D1 绑定 + secret */
export interface CloudflareEnv {
  DB: D1Database;
  ASSETS?: unknown;
  /** 群机器人 Webhook：所有提醒统一推送到这个飞书群 */
  FEISHU_WEBHOOK?: string;
  /** 机器人开启「签名校验」时必填 */
  FEISHU_WEBHOOK_SECRET?: string;
  DONGXIN_PRIVATE_KEY?: string;
  ENV_NAME?: string;
  DRY_RUN?: string;
  /** 监控的场馆 key，逗号分隔；留空表示全部 */
  WATCH_VENUES?: string;
  /** 允许推送的场馆 key，逗号分隔；只影响发消息，不影响监控与状态基线 */
  PUSH_VENUES?: string;
  /** 监控时段起止，格式 HH:MM */
  WATCH_START?: string;
  WATCH_END?: string;
}

/** 服务端固定的监控配置 */
export interface WatchConfig {
  venues: string[];
  start: string;
  end: string;
}

export interface Slot {
  start: string;
  end: string;
  price: number;
  status: 'free' | 'booked' | 'closed';
  /** 该时段必须按整段连续预订（如「两小时起订」）：推送卡片展示整段总价而不是单价 */
  continuous?: boolean;
  /** 所属连续预订块的标识（如 `18:00-20:00`）：同块内的时段必须一起订，卡片按块换行 */
  bookingBlock?: string;
}

export interface Court {
  id: number | string;
  name: string;
  /** 单个时段的计费时长（分钟）；缺省按东信的 30 分钟处理 */
  unitMinutes?: number;
  slots: Slot[];
}

export interface Venue {
  id: number;
  key: string;
  short: string;
  /** 上游数据协议；缺省为东信加密排期 */
  source?: 'dongxin' | 'dgstyzx';
}
