/** 前后端共享类型：Cloudflare 绑定、订阅数据、排期数据 */

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

/** wrangler.jsonc 的 vars + D1 绑定 + secret */
export interface CloudflareEnv {
  DB: D1Database;
  ASSETS?: unknown;
  SENDKEY_ENC_KEY?: string;
  DONGXIN_PRIVATE_KEY?: string;
  ENV_NAME?: string;
  REF_URL?: string;
  MAX_PUSH_PER_DAY?: string;
  OPEN_AT?: string;
  DRY_RUN?: string;
}

/** subscriptions 表完整行 */
export interface SubscriptionRow {
  id: string;
  token_hash: string;
  sendkey_hash: string;
  sendkey_enc: string;
  sendkey_iv: string;
  sendkey_hint: string;
  venues: string;
  start_time: string;
  end_time: string;
  open_at: string;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_push_at: string | null;
  push_count_day: string | null;
  push_count_today: number;
  last_open_push_day: string | null;
  /** slot 状态摘要，未变化时跳过 slot_state 的逐行读取 */
  state_hash: string | null;
}

/** publicSubscription 需要的最小字段（新建订阅时也能构造） */
export interface SubscriptionViewInput {
  id: string;
  sendkey_hint: string;
  venues: string;
  start_time: string;
  end_time: string;
  open_at: string;
  enabled: number | boolean;
  created_at: string;
  updated_at: string;
  last_push_at?: string | null;
  push_count_today?: number;
}

export interface WatchConfig {
  sendKey: string;
  start: string;
  end: string;
  openAt: string;
  venues: string[];
  enabled: number;
}

/** 返回给浏览器的订阅视图，绝不包含 SendKey */
export interface SubscriptionView {
  env: string;
  id: string;
  hint: string;
  venues: string[];
  start: string;
  end: string;
  openAt: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastPushAt: string;
  pushCountToday: number;
}

export interface SubscriptionCreated extends SubscriptionView {
  token: string;
  recovered: boolean;
}

export interface Slot {
  start: string;
  end: string;
  price: number;
  status: 'free' | 'booked' | 'closed';
}

export interface Court {
  id: number | string;
  name: string;
  step: number;
  slots: Slot[];
}

export interface FreeSlot {
  venue: string;
  date: string;
  court: string;
  start: string;
  end: string;
  price: number;
}

export interface Venue {
  id: number;
  key: string;
  name: string;
  short: string;
  bookUrl: string;
}
