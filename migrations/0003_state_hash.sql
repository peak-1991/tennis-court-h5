-- 状态摘要：每轮先用它判断 slot 状态是否变化。
-- 摘要一致时跳过 slot_state 的逐行读取（每个订阅约 800 行/轮），
-- 只在真正变化时才读状态表做「不可订 → 可订」判定。
ALTER TABLE subscriptions ADD COLUMN state_hash TEXT;
