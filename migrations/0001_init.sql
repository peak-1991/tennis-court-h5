-- 订阅表：SendKey 只以 AES-GCM 密文入库，token 只存哈希
CREATE TABLE IF NOT EXISTS subscriptions (
  id                TEXT PRIMARY KEY,
  token_hash        TEXT NOT NULL UNIQUE,
  sendkey_hash      TEXT NOT NULL UNIQUE,
  sendkey_enc       TEXT NOT NULL,
  sendkey_iv        TEXT NOT NULL,
  sendkey_hint      TEXT NOT NULL,
  venues            TEXT NOT NULL,
  start_time        TEXT NOT NULL,
  end_time          TEXT NOT NULL,
  open_at           TEXT NOT NULL DEFAULT '12:00',
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  last_push_at      TEXT,
  push_count_day    TEXT,
  push_count_today  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_enabled ON subscriptions(enabled);

-- 每个订阅独立去重，避免同一场次重复推送
CREATE TABLE IF NOT EXISTS notified_slots (
  subscription_id TEXT NOT NULL,
  slot_key        TEXT NOT NULL,
  notified_at     TEXT NOT NULL,
  PRIMARY KEY (subscription_id, slot_key)
);

CREATE INDEX IF NOT EXISTS idx_notified_subscription ON notified_slots(subscription_id);

-- 按 IP + 分钟限流，防止接口被滥用
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket     TEXT PRIMARY KEY,
  hits       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
