-- 每个订阅独立记录观察到的 slot 状态，用于检测「不可订 → 可订」。
-- 按订阅存储是为了让单个订阅推送失败时可以独立重试，不影响其他人。
CREATE TABLE IF NOT EXISTS slot_state (
  subscription_id TEXT NOT NULL,
  slot_key        TEXT NOT NULL,
  status          TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (subscription_id, slot_key)
);

CREATE INDEX IF NOT EXISTS idx_slot_state_updated ON slot_state(updated_at);

-- 每天 12:00 放第 4 天排期时只推一次汇总
ALTER TABLE subscriptions ADD COLUMN last_open_push_day TEXT;

-- 旧的「已通知」表由 slot_state 取代
DROP TABLE IF EXISTS notified_slots;
