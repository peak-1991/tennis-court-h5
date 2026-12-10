-- 推送渠道改为服务端统一的飞书群机器人：
-- 订阅只保存提醒条件与管理凭证，不再各自保存 Webhook / 加密密钥，
-- 也去掉 webhook_hash 的唯一约束（多人可以同时订阅，统一推送到同一个群）。
CREATE TABLE subscriptions_next (
  id                TEXT PRIMARY KEY,
  token_hash        TEXT NOT NULL UNIQUE,
  venues            TEXT NOT NULL,
  start_time        TEXT NOT NULL,
  end_time          TEXT NOT NULL,
  open_at           TEXT NOT NULL DEFAULT '12:00',
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  last_push_at      TEXT,
  push_count_day    TEXT,
  push_count_today  INTEGER NOT NULL DEFAULT 0,
  last_open_push_day TEXT,
  state_hash        TEXT
);

INSERT INTO subscriptions_next
  (id, token_hash, venues, start_time, end_time, open_at, enabled, created_at, updated_at,
   last_push_at, push_count_day, push_count_today, last_open_push_day, state_hash)
SELECT
  id, token_hash, venues, start_time, end_time, open_at, enabled, created_at, updated_at,
  last_push_at, push_count_day, push_count_today, last_open_push_day, state_hash
FROM subscriptions;

DROP TABLE subscriptions;
ALTER TABLE subscriptions_next RENAME TO subscriptions;

CREATE INDEX IF NOT EXISTS idx_subscriptions_enabled ON subscriptions(enabled);
