-- 市体育中心（dgstyzx）的第 4 天在 00:00 进入 3 天可订窗口，
-- 与东信 12:00 放场不同；用独立的日期占位字段，避免两类日报互相顶掉。
ALTER TABLE monitor_state ADD COLUMN last_new_day_push_day TEXT;
