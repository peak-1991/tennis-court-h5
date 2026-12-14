-- 清理两类日报遗留的日期占位字段：当前代码不再读写，也没有索引或约束引用这两列。
ALTER TABLE monitor_state DROP COLUMN last_open_push_day;
ALTER TABLE monitor_state DROP COLUMN last_new_day_push_day;
