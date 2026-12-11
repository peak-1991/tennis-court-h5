# 网球场空位提醒 · 推送逻辑与当前配置

> 更新日期：2026-12-11
> 项目形态：Cloudflare Worker（Nuxt/Nitro）+ D1 + 每分钟 Cron，无前端页面；提醒统一推送到一个飞书群。

## 1. 整体结构

```
Cloudflare Cron（* * * * * 每分钟）
  └─ server/plugins/scheduled.ts（cloudflare:scheduled hook）
       └─ server/utils/scheduler.ts
            ├─ 读取固定监控配置（WATCH_START / WATCH_END / WATCH_VENUES）
            ├─ 抓取上游排期（server/utils/schedule.ts、schedule-dgstyzx.ts）
            ├─ 对比 slot_state 判断状态跳变
            ├─ 生成东信放场日报 / 市体育中心新增可订日 / 释放提醒
            └─ 推送到飞书群（server/utils/notify.ts）

D1（生产库 tennis-court-h5-prod；本地使用其本地副本）
  ├─ slot_state     全局 slot 快照，用于检测「不可订 → 可订」
  └─ monitor_state  单行状态：状态摘要、推送计数、两类日报日期

Worker 路由
  └─ GET /  仅返回 {"ok":true,"service":"tennis-court-alerts"}，没有页面
```

- 没有订阅表、订阅接口和用户配置：**所有人的提醒都发到同一个群**。
- 入群方式与本服务无关，由你分享飞书群二维码/邀请完成。
- 只有一个 Cloudflare 环境与一个 D1 库（`tennis-court-h5-prod`），本地读写它的本地副本，不碰线上数据。

## 2. 当前配置

### 2.1 Worker 变量（`wrangler.jsonc` 的 `vars`）

| 变量 | 当前值 | 作用 |
| --- | --- | --- |
| `WATCH_VENUES` | `binjiang,tennis-center,sports-center` | 监控的场馆 key，逗号分隔；留空或全非法时回退为全部场馆 |
| `WATCH_START` | `18:00` | 监控时段起点（北京时间，含） |
| `WATCH_END` | `22:00` | 监控时段终点（北京时间，含） |
| `OPEN_AT` | `12:00` | 东信放出第 4 天排期的时间；决定东信放场日报窗口与放场轮询窗口 |
| `NEW_DAY_AT` | `00:00` | 市体育中心第 4 天进入 3 天可订窗口的时间；决定「新增可订日」日报窗口 |
| `DRY_RUN` | 线上 `false`；本地 `.dev.vars` 覆盖为 `true` | `true` 时只把消息打到日志，不真的请求飞书 |
| `ENV_NAME` | `production` | 日志里的环境标识 |

> 修改这些值后需要重新 `npm run deploy` 才生效。

### 2.2 Secrets（值不在仓库里）

| Secret | 必需 | 说明 |
| --- | --- | --- |
| `FEISHU_WEBHOOK` | 是 | 飞书群自定义机器人 Webhook，形如 `https://open.feishu.cn/open-apis/bot/v2/hook/…` |
| `FEISHU_WEBHOOK_SECRET` | 视机器人配置 | 机器人开启「签名校验」时必填；开启后不带签名会被飞书拒绝 |
| `DONGXIN_PRIVATE_KEY` | 否 | 覆盖代码内置的排期解密私钥（一般不设置） |

- 本地开发：写在 `.dev.vars`（已被 `.gitignore` 忽略，另含本地 `DRY_RUN=true`）。
- 线上：`npx wrangler secret put <NAME>`（只有一个生产环境）。

### 2.3 监控场馆

| key | 场馆 | 数据协议 | 上游 ID |
| --- | --- | --- | --- |
| `binjiang` | 滨江体育公园（小球项目，万江） | 东信加密排期 | `stId 100026001001` |
| `tennis-center` | 网球中心（东城区八一路） | 东信加密排期 | `stId 100026001004` |
| `sports-center` | 市体育中心室外网球场（南城体育路3号） | dgstyzx 明文排期 | `gym_id 5` |

场馆定义在 `server/utils/schedule.ts` 的 `VENUES` 和 `server/utils/schedule-dgstyzx.ts` 的 `DGSTYZX_VENUES`，由 `scheduler.ts` 合并为 `ALL_VENUES`；`WATCH_VENUES` 只能使用这两处的 key。

## 3. 时间与监控窗口

| 项目 | 规则 |
| --- | --- |
| 时区 | 全部按北京时间（UTC+8）计算；代码用 `Date.now() + 8h` 处理 |
| 监控天数 | 今天起 4 天（今天 / +1 / +2 / +3） |
| 第 4 天 | `openDate = 今天 + 3`；东信在 12:00 放场，市体育中心在 00:00 进入 3 天可订窗口 |
| 常规轮询 | Cron 每分钟 1 轮，按**排期日期的星期**分流：日期为周一~周五的场地每 1 分钟抓一次；日期为周六/周日的场地每 5 分钟（北京时间分钟数能被 5 整除时）抓一次 |
| 放场轮询 | 距 `OPEN_AT` ±150 秒内进入 burst：只抓 `openDate`，连跑 5 轮、每轮间隔 5 秒；burst 不受周末降频影响，保证东信放场时刻不被漏掉 |
| 东信放场日报窗口 | `OPEN_AT` 之后 30 分钟内有效；错过当天就不再补发 |
| 新增可订日日报窗口 | `NEW_DAY_AT` 之后 30 分钟内有效；错过当天就不再补发 |
| 日报强制抓第 4 天 | 两个日报窗口内，即使 `openDate` 是周末也每轮抓取，避免降频导致当天唯一一次日报被漏掉 |

## 4. 上游排期抓取

### 4.1 东信（滨江、网球中心）

- 接口：`POST https://api3.dongxinwl.cn/api-app/anon/book/field/list`
  请求体：`{ stId, projectId: 1, scheduleDate }`
- 响应是加密的 `enData` + `enKey`：
  1. `enKey` 用内置 PKCS#1 私钥做 RSA 解密，得到 AES 密钥；
  2. `enData` 用 AES-256-ECB 解密（Web Crypto 无 ECB，用 AES-CBC 构造等价实现）；
  3. 解析出 `fieldList[].timeList[]`。
- 状态映射：`fieldStatus === 1` → 可订；`=== 2` → 已订；其它 → 关闭。
- 时段为 30 分钟，`Court.unitMinutes` 缺省即 30。

### 4.2 dgstyzx（市体育中心室外网球场）

- 接口：`GET https://api.dgstyzx.com/api/wechat/gym/reserve?gym_id=5&type=site&date=YYYY-MM-DD`
- 匿名只读、明文 JSON，`code === 200` 表示成功，无需 token 与解密；独立实现在 `server/utils/schedule-dgstyzx.ts`，不复用东信的 RSA/AES。
- 场馆配置 `GET https://api.dgstyzx.com/api/wechat/gym/info?gym_id=5`：`site_bill_unit = 60`（价格按「元/小时」，返回字符串）、`site_reserve_before_date = 3`（可提前 3 天预订）。
- `data[]` 每项是一片场地（`site.id/name`）加 `sch[]` 时段：
  - 白天 08:00–18:00 为 1 小时切片、1 小时起订；
  - 晚间按场馆公示「18:00–20:00、20:00–22:00 两个时段，两小时起订」，上游把 20:00–22:00 拆成 `20:00–21:00`、`21:00–22:00` 两行。
- `normalizeSlots` 把晚间归一化成两个 2 小时可订块：只有**块内切片时间连续、同价、且全部可订**（`is_reserved=false` 且 `is_disabled=false`）才输出 `free`；晚间原始 1 小时行一律不单独输出，避免推送「21:00–22:00 单小时」这类按规则订不了的时段。上游缺行或时间不连续时该块不输出，宁可漏观察也不误报。
- 状态映射：`is_reserved` → 已订；`is_disabled` → 关闭；两者皆否 → 可订。已过去的时段由 `observe` 按结束时间统一过滤。
- `Court.unitMinutes = 60` 是**计费单位**（卡片价格显示 `/小时`），不是时段长度；东信为 30（`/30分钟`）。只有同计费单位的连续时段才合并。
- 归一化后晚间 `slot_key` 的起点只有 `18:00`、`20:00` 两个（旧版为 `18:00`、`20:00`、`21:00`）；升级后旧行被删除、新行作为基线插入，不会把存量空位重复推一遍。

### 4.3 共用规则

- 两套协议都归一化成同一份 `Court[]`，`scheduler.ts` 的观察、合并与推送不区分来源，只在 `fetchSchedules` 按 `venue.source` 分发。
- `slot_key` 用场馆 id 作前缀（东信为 12 位 stId，dgstyzx 为 5），互不冲突。
- 同一轮内按 `场馆 id|日期` 去重，两场比赛共享抓取结果。
- 任一排期抓取失败：**按「场馆 + 日期」组合隔离**。失败组合本轮不参与观察与推送，其旧 `slot_state` 行会补进该日的 `state_hash` 分段并禁止删除；同一天其它成功抓取的场馆照常判定与推送。旧实现「任一失败就整轮跳过」会让一个数据源的抖动掐掉全部场馆的提醒，已修复（失败轮会多一次 `slot_state` 全量读取）。

## 5. 三类推送

### 5.1 东信放场日报（每天最多一次）

触发条件（同时满足）：

1. 当前北京时间在 `OPEN_AT` 之后 30 分钟内；
2. `monitor_state.last_open_push_day !== 今天`；
3. `openDate` 当天东信场馆抓到了排期（`courts.length > 0`）。

流程：

1. 先把 `last_open_push_day = 今天` 落库占位（保证只发一次）；
2. 取 `openDate` 当天、落在 `WATCH_START–WATCH_END` 内、**来源为东信**的可订时段；
3. 合并连续时段后推送；如果没有任何可订时段，也发一条「暂无可订时段」。

标题示例：

```
12:00 放场 · 12/13 有 4 个可订时段
12:00 放场 · 12/13 暂无可订时段
```

### 5.2 市体育中心新增可订日（每天最多一次）

上游 `site_reserve_before_date = 3`，第 4 天在 `NEW_DAY_AT`（00:00）进入可订窗口，与东信 12:00 放场不是同一节奏；因此单独一份日报、单独一个占位字段，标题也不再写「12:00 放场」。

触发条件（同时满足）：

1. 当前北京时间在 `NEW_DAY_AT` 之后 30 分钟内；
2. `monitor_state.last_new_day_push_day !== 今天`；
3. `openDate` 当天 dgstyzx 场馆抓到了排期。

流程：

1. 先把 `last_new_day_push_day = 今天` 落库占位；
2. 取 `openDate` 当天、落在 `WATCH_START–WATCH_END` 内、**来源为 dgstyzx** 的可订时段（已按 2 小时块归一化）；
3. 合并连续时段后推送；没有可订时段也发「暂无可订时段」。

标题示例：

```
新增可订日 · 12/14 有 4 个可订时段
新增可订日 · 12/14 暂无可订时段
```

两个日报窗口互不重叠（00:00–00:30 / 12:00–12:30），各自占位、互不顶掉；放场日报不含市体育中心时段，新增可订日不含东信时段。

### 5.3 空位释放（不可订 → 可订）

触发条件：

1. 本轮 `slot_state` 与当前观察结果存在状态跳变；
2. 某个 slot 上一轮是 `unavailable`、这一轮是 `free`；
3. 不是 burst 轮（东信放场窗口由日报覆盖，避免重复）；
4. 不是首次建基线。

说明：

- **首次运行/迁移后只建基线**，不会把存量空位全量推一遍。
- 状态在推送之前用条件更新认领：只有真正把 `slot_state.status` 从 `unavailable` 改成 `free` 的轮次才拿到该时段的推送权；推送失败或进程异常时，下一轮也不会重复推同一批时段。
- 标题示例：`新释放 3 个可订时段`。

### 5.4 时段合并规则

把连续切片合并为一个区间，需同时满足：

- 同一场馆、同一天、同一片场地、同一数据源；
- 计费单位相同（`Court.unitMinutes`：东信 30 分钟 / dgstyzx 60 分钟）；
- 前一段的 `end` 等于后一段的 `start`；
- 价格相同。

例如东信的 `18:00-18:30`、`18:30-19:00`、`19:00-19:30` 合并为 `18:00–19:30`；市体育中心的 `18:00–20:00`、`20:00–22:00` 两个 2 小时块都空闲时合并为 `18:00–22:00`。

### 5.5 推送频率与去重

- **不限制每天条数**：检测到状态变化就推送，每轮最多 1 条释放提醒；两类日报各每天 1 条、合计最多 2 条日报。
- 工作日日期的场每分钟抓 1 次、周末日期的场每 5 分钟抓 1 次，因此工作日空位释放最迟 1 分钟、周末最迟 5 分钟被检测到并推送；burst 期间连跑 5 轮，但释放提醒在 burst 轮不推（由日报覆盖）。
- 常规轮只抓当期日期的排期：非 5 分钟刻度时 `pairs` 里不含周末日期，日志显示「常规(仅工作日)」，5 分钟刻度显示「常规+周末」；日报窗口内强制补上 `openDate`。
- 同一批时段不会被重复推送：状态先落库、`state_hash` 比对、推送失败也不会在下一轮重试同批。
- 推送成功后写 `monitor_state.last_push_at` 与当日计数（`push_count_*` 仅用于日志统计，不再参与限制）；`DRY_RUN=true` 时只打日志，不计入条数，但两类日报的日期占位仍会写入。
- 抓取失败按「场馆 + 日期」隔离，失败组合沿用旧状态，不会因一个数据源失败而停掉其它场馆的释放提醒。

### 5.6 并发重复推送的根因与修复

现象：同一分钟出现多张内容相近的「新释放 N 个可订时段」卡片（例如两张各列出不同场地）。

根因：旧实现是「先读后写」的非原子流程。若同一分钟有两次 Cron 执行（定时重试、重复触发或部署切换期间的重叠），两次都可能读到同一份 `slot_state` / `monitor_state`，然后各自无条件写回并推送；`state_hash` 和 `last_open_push_day` 的普通 `UPDATE` 也没有排他性。

修复：关键占位全部改为 D1 条件更新（compare-and-set）：

| 位置 | 条件更新 | 效果 |
| --- | --- | --- |
| `slot_state` 状态跳变 | `UPDATE ... WHERE slot_key = ? AND status = ?`（旧状态） | 只有实际改动 1 行的轮次才认领该 slot；失败者不会推送同一时段 |
| `monitor_state.state_hash` | `UPDATE ... WHERE COALESCE(state_hash,'') = ?`（旧摘要） | 旧轮次不能把已推进的摘要写回去 |
| `monitor_state.last_open_push_day` | `UPDATE ... WHERE last_open_push_day IS NULL OR last_open_push_day <> ?` | 东信放场日报每天只有一个轮次能占位成功 |
| `monitor_state.last_new_day_push_day` | `UPDATE ... WHERE last_new_day_push_day IS NULL OR last_new_day_push_day <> ?` | 新增可订日日报每天只有一个轮次能占位成功 |
| `push_count_today` | SQL `CASE WHEN push_count_day = ? THEN push_count_today + 1 ELSE 1 END` | 并发推送不会互相覆盖计数 |

因此：**同一个 slot 只会被一个轮次认领和推送**。如果两个不同场地确实是在不同抓取时刻先后释放，仍会各自成为一条提醒，这是两次独立状态变化，不是重复推送。

## 6. 状态存储

### 6.1 `slot_state`（全局，一行一个时段）

| 字段 | 说明 |
| --- | --- |
| `slot_key` | 主键，格式 `场馆id\|日期\|场地id\|开始时间` |
| `status` | `free` / `unavailable` |
| `updated_at` | 最后变化时间 |

写入策略：

- 只有「新增」或「状态变化」的 slot 才写库；空位没变化时常规轮询是 0 行写入；
- 所有写入都带旧状态条件（`WHERE status = ?` / `ON CONFLICT DO NOTHING`），并发轮次不会互相覆盖；
- 本轮成功抓取过的日期里消失的 slot → 删除（同样带旧状态条件）；
- 超出 4 天窗口的日期 → 删除；
- burst 轮只抓第 4 天，其它日期的旧行保留不动；抓取失败的 `(场馆, 日期)` 组合与降频跳过的日期，旧行也保留不动。

### 6.2 `monitor_state`（单行 `id = 1`）

| 字段 | 说明 |
| --- | --- |
| `state_hash` | 按日期分段的摘要，每行 `<YYYY-MM-DD>=<该日 slot key+status 的 SHA-256>`；一致时跳过 `slot_state` 全量读取 |
| `last_push_at` | 最近一次成功推送时间 |
| `push_count_day` | 计数所属的北京时间日期 |
| `push_count_today` | 当天已推送条数 |
| `last_open_push_day` | 最近一次发**东信放场日报**的日期 |
| `last_new_day_push_day` | 最近一次发**市体育中心新增可订日**的日期（迁移 `0007` 增加） |

摘要相同说明 slot 集合与状态都没变，直接跳过逐行对比，降低 D1 读取量；摘要写回也带旧摘要条件，避免并发旧轮次回写。

分段是为了配合周末降频与失败隔离：本轮没抓的日期沿用库里已有的分段摘要；只抓了部分场馆的日期，用库里失败组合的旧行补进该日分段，再整体比较。这样「只抓工作日日期」或「某数据源失败」的轮次不会因少了几行数据被误判成状态变化，也不会反复触发 `slot_state` 全量读取。失败轮会额外读一次 `slot_state` 来取这些旧行。旧版单一 SHA-256 值无法拆分，会被当作空摘要，随后 1–2 轮自动重建为分段格式。超出 4 天窗口的旧分段会在拼装时丢弃。

## 7. 飞书消息格式

- 消息类型：`interactive` 卡片；
- 头部标题：纯文本（即推送标题），主题色 `green`；
- 正文：一个 `div`，文本类型 `lark_md`，支持加粗与链接，不支持 `###` 标题和行内代码；
- 请求体上限 20 KB（当前消息远低于上限）。

离线示例（dry-run 日志）：

```
12:00 放场 · 12/13 有 4 个可订时段
**网球场空位提醒 · 放场日报**

12 月 13 日（周日） 的第 4 天排期已开放。
监控时段 **18:00–22:00**，共 **4** 个可订时段（连续时段已合并）。

**滨江体育公园 · 12 月 13 日（周日）**
• 1号场 20:00–22:00 · ¥30/30分钟
• 风雨4号场 20:00–22:00 · ¥50/30分钟
• 风雨5号场 20:00–22:00 · ¥50/30分钟
• 风雨6号场 18:00–20:00 · ¥50/30分钟

[打开微信](weixin://)

请在微信中打开订场页 · 实际可订情况以订场页为准
```

```
新增可订日 · 12/14 有 2 个可订时段
**网球场空位提醒 · 新增可订日**

00:00 起，12 月 14 日（周一） 已进入市体育中心的 3 天可订窗口。
监控时段 **18:00–22:00**，共 **2** 个可订时段（连续时段已合并）。

**市体育中心 · 12 月 14 日（周一）**
• 1号场 20:00–22:00 · ¥60/小时
• 5号场 20:00–22:00 · ¥60/小时

[打开微信](weixin://)

请在微信中打开订场页 · 实际可订情况以订场页为准
```

每个「场馆 + 日期」最多列 8 行，超出显示「另有 N 个时段」；价格为 0 时不显示价格。

### 7.1 签名校验算法

开启签名校验时，请求体额外带上：

```json
{ "timestamp": "<秒级时间戳>", "sign": "<base64>" }
```

计算方式（飞书官方规定）：

```
key  = `${timestamp}\n${secret}`
sign = Base64( HMAC-SHA256(key, 空字符串) )
```

注意这里 **timestamp + "\n" + secret 是 HMAC 的 key**，消息体为空；不是常规的 `HMAC(secret, timestamp+secret)`。

### 7.2 错误处理

- 飞书 HTTP 200 也可能是业务错误：同时检查 `code === 0` 或 `StatusCode === 0`；
- 失败信息写入 Workers 日志，不重试当条消息（状态已落库，不会重复刷）；
- 失败不增加推送计数。

## 8. 单轮执行顺序

1. Cron 触发 → Nitro `cloudflare:scheduled` hook；
2. 判断是否 burst（距 `OPEN_AT` ±150 秒），决定跑 1 轮还是 5 轮；
3. 读取固定配置（非法值回退默认：全部场馆、18:00–22:00）与 `OPEN_AT` / `NEW_DAY_AT`，算出两个日报窗口；
4. 读取 `monitor_state`（不存在则插入）；
5. 确定本轮日期（burst 只第 4 天；常规轮含全部工作日日期，5 分钟刻度再加周末日期；任一日报窗口内强制补上第 4 天），抓取排期；
6. 按「场馆 id|日期」统计抓取失败：失败组合不参与观察，其旧 `slot_state` 行补进该日摘要并禁止删除；同一天其它成功抓取的场馆照常继续；
7. 只重算成功抓取日期的分段摘要，与库里的其它分段拼装后同 `state_hash` 比较；
8. 有变化 → 读旧 `slot_state` → 条件更新认领跳变（只有改动成功的 slot 计入本轮）→ 条件写回 `state_hash`；
9. 在东信放场日报窗口内且该来源有排期 → 条件占位 `last_open_push_day`，占位成功的轮次才发东信放场日报；
10. 在新增可订日窗口内且该来源有排期 → 条件占位 `last_new_day_push_day`，占位成功的轮次才发新增可订日；
11. 非常规轮且本轮认领到跳变 → 发释放提醒；
12. 输出一行汇总日志（环境、模式、排期数、监控范围、两类日报数、释放数、抓取失败数、今日累计条数、状态读写数）。

## 9. 本地运行与验证

```bash
# 1) 本地 D1 应用迁移（创建/更新 tennis-court-h5-prod 的本地副本）
npm run d1:local

# 2) 启动 Worker 预览（带定时任务测试入口，端口 8787）
npx wrangler dev --test-scheduled

# 3) 手动触发一次 Cron
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

- 本地 `.dev.vars` 的 `DRY_RUN=true` 会覆盖线上变量，日志会打印 `[scheduler][dry-run] <标题> + 正文`，不会真的发飞书。
- 常规轮日志标注「常规(仅工作日)」或「常规+周末」，按触发时的北京时间分钟数判定；连续触发可核对周末日期是否只在 5 分钟刻度被抓取（`排期` 数量随之变化）。
- 需要本地真发时，把 `.dev.vars` 里的 `DRY_RUN` 改为 `false`（或用 `--var DRY_RUN:false`），注意会发到真实群。
- 想验证「两类日报」可临时把时间改到当前北京时间附近：

```bash
# 东信放场日报（示例 17:00）
npx wrangler dev --test-scheduled --var OPEN_AT:17:00

# 市体育中心新增可订日（示例 17:00）
npx wrangler dev --test-scheduled --var NEW_DAY_AT:17:00

# 重置当天两类日报占位，便于重复测试
npx wrangler d1 execute tennis-court-h5-prod --local \
  --persist-to .wrangler/state \
  --command "UPDATE monitor_state SET last_open_push_day = NULL, last_new_day_push_day = NULL"
```

- `npm run dev`（Nuxt dev，端口 3000）同样只读写本地副本，页面已不存在。
- 定时任务实际由 Cron 每分钟触发；本地 `wrangler dev` 不会自动按 Cron 跑，必须用 `__scheduled` 手动触发。

## 10. 部署

```bash
# 1) 迁移（0007 增加 last_new_day_push_day，必须先于部署执行）
npm run d1:prod

# 2) 飞书凭据（首次或更换机器人时）
npx wrangler secret put FEISHU_WEBHOOK
npx wrangler secret put FEISHU_WEBHOOK_SECRET

# 3) 部署
npm run deploy
```

部署后第一次运行只会建立基线，不会把当前已有空位一次性推完。

> dev 环境与 `tennis-court-h5-dev` 库已删除，不再需要 `deploy:dev` / `d1:dev`。

## 11. 已知限制与注意事项

- 所有提醒发到**同一个飞书群**，群成员会看到全部提醒；没有按人定制。
- 没有页面、没有 API、没有订阅表：改监控条件只能改 `wrangler.jsonc` 后重新部署。
- 迁移 `0006` 删除了旧订阅数据与限流表，此操作不可回滚；迁移 `0007` 为 `monitor_state` 增加 `last_new_day_push_day`，部署前必须先跑 `npm run d1:prod`。
- 两类日报窗口各只有对应时间后 30 分钟；如果 Worker 在这段时间内完全不可用，当天该类日报不会补发。
- 日报的「有排期」判断是当天能抓到场地数据，不要求有可订时段；因此可能收到「暂无可订时段」的日报。
- 飞书机器人限流为 100 次/分钟、5 次/秒；当前每轮最多 1 条释放 + 至多 1 条日报、常规最多每分钟 1 轮，远低于限制。
- `state_hash` 一致时不会读取 `slot_state`，但**摘要计算仍会覆盖本轮成功抓取的所有时段**（最多每分钟一次，属正常开销）。
- 周末日期的场每 5 分钟才观察一次，周末空位释放的最坏发现延迟约 5 分钟；放场 burst 窗口与两个日报窗口不受此限制。
- 并发去重按 `slot` 粒度生效：同一时段不会重复推送；不同场地若确实在不同抓取时刻先后释放，仍会各自成一条提醒。条件更新修复本身不需要迁移，`0007` 只服务于新增可订日日报。
- 市体育中心晚间已按「两小时起订」归一化，只推 2 小时块；`site_reserve_before_date = 3` 与 4 天窗口一致，新日期由 `NEW_DAY_AT` 的「新增可订日」日报覆盖，不再套用东信 12:00 放场的标题与节奏。
- 归一化改变了 dgstyzx 晚间 `slot_key`（3 个起点变 2 个），升级后旧行删除、新行建基线，当天不会补发存量空位。

## 12. 关键文件

| 文件 | 作用 |
| --- | --- |
| `wrangler.jsonc` | 环境变量、D1 绑定、Cron 触发器（每分钟） |
| `nuxt.config.ts` | Nitro `cloudflare_module` 配置，仅保留 Worker |
| `server/plugins/scheduled.ts` | 把 Cron 转给 `runScheduler` |
| `server/utils/scheduler.ts` | 监控主流程、按 source 分发抓取、三类推送判定、失败日期隔离、状态读写 |
| `server/utils/schedule.ts` | 东信排期抓取、RSA/AES 解密、场馆定义 |
| `server/utils/schedule-dgstyzx.ts` | 市体育中心独立数据协议（明文排期、晚间 2 小时块归一化） |
| `server/utils/notify.ts` | 飞书卡片构造、签名、错误判断 |
| `server/utils/cloudflare.ts` | 读取 Workers 绑定（请求与定时任务两条路径） |
| `server/routes/index.get.ts` | 健康检查（无页面） |
| `migrations/` | 0001–0005 历史迁移，0006 全局监控结构，0007 新增可订日日报占位字段 |
