-- 去掉页面上按人订阅的模型：服务端按固定配置监控并推送到飞书群。
-- slot_state 改为全局一份；monitor_state 保存单例状态（摘要、推送计数、放场日报日期）。
DROP TABLE IF EXISTS subscriptions;
DROP TABLE IF EXISTS rate_limits;
DROP TABLE IF EXISTS slot_state;

CREATE TABLE slot_state (
  slot_key   TEXT PRIMARY KEY,
  status     TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_slot_state_updated ON slot_state(updated_at);

CREATE TABLE monitor_state (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  state_hash         TEXT,
  last_push_at       TEXT,
  push_count_day     TEXT,
  push_count_today   INTEGER NOT NULL DEFAULT 0,
  last_open_push_day TEXT
);

INSERT INTO monitor_state (id) VALUES (1);
