-- 推送失败重试队列：monitor_state.pending_push 存 JSON 序列化的待发消息数组。
-- 只有发送失败的消息才会入队，下一轮用条件更新认领后重试，避免状态已落库却永久漏报。
-- 两个日报占位字段（last_open_push_day / last_new_day_push_day）由 0010 单独清理。
ALTER TABLE monitor_state ADD COLUMN pending_push TEXT;
