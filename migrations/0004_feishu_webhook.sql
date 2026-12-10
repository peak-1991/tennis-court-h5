-- 推送渠道由 Server酱（微信「方糖」）换成飞书自定义机器人 Webhook。
-- 只重命名列，已有值不变；旧订阅里存的是 Server酱 SendKey，无法用于飞书，
-- 因此先统一停用：用户填入自己的飞书 Webhook 后可在页面上重新启用。
ALTER TABLE subscriptions RENAME COLUMN sendkey_hash TO webhook_hash;
ALTER TABLE subscriptions RENAME COLUMN sendkey_enc TO webhook_enc;
ALTER TABLE subscriptions RENAME COLUMN sendkey_iv TO webhook_iv;
ALTER TABLE subscriptions RENAME COLUMN sendkey_hint TO webhook_hint;

UPDATE subscriptions SET enabled = 0;
