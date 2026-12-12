-- D1 里的时间统一为北京时间（UTC+8）字符串：YYYY-MM-DD HH:mm:ss.SSS。
-- 历史值由 JS 的 toISOString() 写入，是 UTC 的 ISO 格式（...T...Z），需要 +8 小时；
-- 只匹配仍是 UTC 格式的行，已是北京时间的行不会再被加 8 小时，可重复执行。
--
-- 日期类字段（slot_key / state_hash 的日期分段 / push_count_day / 日报占位）本来就按北京日期算，无需转换。

UPDATE slot_state
   SET updated_at = strftime('%Y-%m-%d %H:%M:%f', updated_at, '+8 hours')
 WHERE updated_at LIKE '____-__-__T__:__:__%Z';

UPDATE monitor_state
   SET last_push_at = strftime('%Y-%m-%d %H:%M:%f', last_push_at, '+8 hours')
 WHERE last_push_at LIKE '____-__-__T__:__:__%Z';
