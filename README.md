# 网球场空位提醒 · tennis-court-h5

> 项目名沿用最初的 H5 版本，但当前**没有前端页面**。它是一个纯服务端定时监控服务：抓取场馆排期，发现「不可订 → 可订」的空位释放后，把合并后的时段以飞书卡片推送到**同一个飞书群**。
>
> 更新日期：2026-12-24

- 技术栈：Next.js 16（`@opennextjs/cloudflare` / OpenNext 适配器）+ 自定义 Worker 入口（`worker.ts`）+ Cloudflare D1 + Cron Trigger（每分钟）+ 飞书群自定义机器人
- 唯一对外接口 `GET /` 是健康检查，返回 `{"ok":true,"service":"tennis-court-alerts"}`
- 没有订阅表、用户配置和开放 API：监控范围与推送开关都是 `wrangler.jsonc` 里的固定配置，改完需重新部署
- 所有提醒发到同一个飞书群；入群方式由你分享群二维码 / 邀请完成，与本服务无关

**先读哪份文档**：本文件是环境准备、命令、配置入口与部署的唯一入口；推送判定、时段合并、状态存储、并发去重、失败重试、迁移顺序等实现细节以 [docs/push-logic.md](docs/push-logic.md) 为准。

## 1. 环境要求

| 项 | 要求 |
| --- | --- |
| Node.js | 需满足 Next.js 16 的 `>=20.9.0`；Wrangler 4 另要求 `>=22.12.0`。本仓库验证环境：`v26.13.1` |
| npm | 随 Node 提供（验证环境 `11.20.0`），依赖锁定在 `package-lock.json` |
| Cloudflare 账号 | 仅首次建库、远程迁移与部署需要，先执行 `npx wrangler login` |
| Wrangler | `4.172.0`，已包含在 `devDependencies`，通过 `npx wrangler` 调用 |
| 飞书群机器人 | 需要 Webhook；机器人开启「签名校验」时还需要签名密钥 |

> `package.json` 没有 `test` / `lint` / `format` 脚本，可执行的只有第 3 节列出的命令。

## 2. 首次本地运行

```bash
npm install                  # 安装 Next.js / OpenNext / Wrangler 依赖
cp .dev.vars.example .dev.vars
npm run d1:local              # 给 D1 本地副本建表 / 应用迁移
npm run preview               # opennextjs-cloudflare build + preview --test-scheduled，端口 8787
```

PowerShell 下第二行改用 `Copy-Item .dev.vars.example .dev.vars`。`.dev.vars` 已被 `.gitignore` 忽略；模板中 `DRY_RUN=true`，只把消息打进日志、不请求飞书，因此本地跑通逻辑不需要填真实 Webhook。

另开一个终端手动触发一次 Cron：

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
curl "http://127.0.0.1:8787/"
```

- 本地 `wrangler dev` 不会自动按 Cron 跑，必须用 `__scheduled` 手动触发。
- `wrangler dev` 运行的是 `.open-next/` 构建产物（通过 `worker.ts` 自定义入口引入），**改过源码后必须先重新构建**（`npm run build:worker` / `opennextjs-cloudflare build`），否则验证的是旧产物；`npm run preview` 已包含这一步。
- `npm run dev`（Next.js 开发服务器，端口 3000）也可用，同样没有页面，也只读写 D1 本地副本；定时任务（Cron）不会被 `next dev` 触发，验证 Cron 请用 `npm run preview` + `__scheduled`。
- 本地状态落在 `.wrangler/state`，不会读写线上库；不要为本地单独建 Cloudflare 环境或数据库。

## 3. 命令清单

以下均来自 `package.json`：

| 命令 | 作用 |
| --- | --- |
| `npm install` | 安装依赖（无 postinstall 步骤） |
| `npm run dev` | Next.js 开发服务器（3000），无页面 |
| `npm run build` | `next build`，只构建 Next.js 应用（供 OpenNext 构建调用） |
| `npm run build:worker` | `opennextjs-cloudflare build`：构建 Next.js 并生成 `.open-next/` Worker 产物，`wrangler.jsonc` 的 `main`（`worker.ts`）引入它 |
| `npm run typecheck` | `tsc --noEmit`（本仓库验证通过） |
| `npm run preview` | 先 `opennextjs-cloudflare build`，再启动 `opennextjs-cloudflare preview --test-scheduled`（即 `wrangler dev --test-scheduled`，8787） |
| `npm run deploy` | 先 `opennextjs-cloudflare build`，再 `opennextjs-cloudflare deploy`（内部执行 `wrangler deploy`） |
| `npm run d1:setup` | 首次创建/复用线上 D1、回填 `database_id` 并应用远程迁移 |
| `npm run d1:local` | 把迁移应用到 D1 本地副本 |
| `npm run d1:prod` | 把迁移应用到线上 D1 |

## 4. 配置

### 4.1 在哪里改

| 配置 | 位置 | 说明 |
| --- | --- | --- |
| Worker 变量 | `wrangler.jsonc` 的 `vars` | 改完必须 `npm run deploy` 才生效 |
| 线上 Secrets | `npx wrangler secret put <NAME>` | 值不进仓库，只有一个生产环境 |
| 本地覆盖 | `.dev.vars`（从 `.dev.vars.example` 复制） | 覆盖同名 vars / secrets，本地固定 `DRY_RUN=true` |

变量名与用途（**当前取值与默认值见 `wrangler.jsonc` 和 [docs/push-logic.md](docs/push-logic.md) 第 2 节**）：

| 名称 | 用途 |
| --- | --- |
| `WATCH_VENUES` | 监控的场馆 key，逗号分隔 |
| `PUSH_VENUES` | 允许发飞书消息的场馆 key；只控制发消息，不控制监控 |
| `WATCH_START` / `WATCH_END` | 监控时段起止（北京时间 `HH:MM`） |
| `DRY_RUN` | `true` 时只打日志、不请求飞书 |
| `ENV_NAME` | 日志中的环境标识 |
| `FEISHU_WEBHOOK` | 必填，群机器人 Webhook |
| `FEISHU_WEBHOOK_SECRET` | 机器人开启签名校验时必填 |
| `DONGXIN_PRIVATE_KEY` | 可选，覆盖代码内置的排期解密私钥，一般不设置 |

### 4.2 场馆与推送开关

`WATCH_VENUES` / `PUSH_VENUES` 只能使用 `server/utils/schedule.ts` 的 `VENUES` 与 `server/utils/schedule-dgstyzx.ts` 的 `DGSTYZX_VENUES` 中定义的 key。被 `PUSH_VENUES` 关闭的场馆仍照常抓取、观察并推进状态基线，因此重新打开时不会补发期间积累的存量空位。

## 5. 数据与迁移

- 只有一个生产库 `tennis-court-h5-prod`（D1 绑定名 `DB`）；本地使用同名库的本地副本，没有 dev 环境。
- `slot_state`：一行一个时段的状态快照；`monitor_state`：单行状态（分段摘要、推送计数、失败重试队列 `pending_push`）。
- 迁移文件在 `migrations/`（0001–0010），只允许新增；`wrangler d1 migrations apply` 不会重跑已应用的迁移。
- 涉及加列 / 删列时**先应用迁移、再部署新代码**，顺序与已有迁移的影响见 [docs/push-logic.md](docs/push-logic.md) 第 10 节。

## 6. 部署

首次部署：

```bash
npx wrangler login
npm run d1:setup
npx wrangler secret put FEISHU_WEBHOOK
npx wrangler secret put FEISHU_WEBHOOK_SECRET   # 机器人未开启签名校验时可跳过
npm run deploy
```

`npm run d1:setup` 由 `scripts/setup-d1.mjs` 实现：创建或复用线上 D1、把 `database_id` 回填到 `wrangler.jsonc`、应用远程迁移，所以首次不必再跑 `npm run d1:prod`。

日常改动：

```bash
npm run d1:prod    # 仅当有新增迁移，且必须在部署新代码之前
npm run deploy
```

部署后第一轮只建立状态基线，不会把当前已有空位一次性推送。

线上访问地址为自定义域名 `https://tennis.vexex.vip`，由 `wrangler.jsonc` 的 `routes`（`custom_domain: true`）绑定；`vexex.vip` 需与 Worker 在同一 Cloudflare 账号下，部署时自动创建 DNS 记录与证书。修改域名后重新执行 `npm run deploy` 即可。

## 7. 验证与排障

| 场景 | 做法 |
| --- | --- |
| 确认 Worker 在线 | `curl https://tennis.vexex.vip/`，应返回 `{"ok":true,"service":"tennis-court-alerts"}` |
| 看线上实时日志 | `npx wrangler tail tennis-court-h5` |
| 本地改动没生效 | 先重新构建：`npm run build:worker`（`npm run preview` 已包含）；`wrangler dev` 跑的是 `.open-next/` 构建产物 |
| 想看消息内容又不发群 | 保持 `DRY_RUN=true`，日志里找 `[scheduler][dry-run]` |
| 群里没收到消息 | 依次检查 `PUSH_VENUES`、`DRY_RUN`、`FEISHU_WEBHOOK` / 签名密钥、监控时段、是否首次建基线；周末日期的场每 5 分钟才观察一次 |
| 查线上状态量 | `npx wrangler d1 execute tennis-court-h5-prod --remote --command "SELECT COUNT(*) FROM slot_state"` |
| 本地真的发一次 | 把 `.dev.vars` 的 `DRY_RUN` 改为 `false`，注意会发到真实群 |

汇总日志会带 `DRY-RUN` / `LIVE`、排期数、推送开关、释放数、开关拦截数、待重试数、抓取失败数，可用于核对配置是否生效；字段含义见 [docs/push-logic.md](docs/push-logic.md) 第 8、9 节。

## 8. 目录结构

```text
app/
  route.ts                    GET / 健康检查（Next.js Route Handler）
worker.ts                     自定义 Worker 入口：复用 OpenNext 的 fetch，Cron scheduled → runScheduler
server/
  utils/scheduler.ts          监控主流程、状态对比、去重、推送与重试
  utils/schedule.ts           东信加密排期抓取与场馆定义
  utils/schedule-dgstyzx.ts  市体育中心明文排期与晚间时段归一化
  utils/notify.ts            飞书卡片、签名与错误处理
  utils/crypto.ts            Web Crypto SHA-256 摘要
  utils/cloudflare.ts         定时任务 env 缺失时的绑定兜底
shared/                       共享类型（D1 绑定、排期结构）与 Webhook 格式校验
migrations/                   D1 迁移 0001–0010
scripts/setup-d1.mjs          首次建库并回填 database_id
docs/push-logic.md            推送逻辑与当前配置的权威细节文档
wrangler.jsonc                vars、D1 绑定、Cron 触发器、Worker 入口与静态资源
next.config.ts                Next.js 配置（Turbopack 根目录 + initOpenNextCloudflareForDev）
open-next.config.ts           OpenNext Cloudflare 配置（默认 dummy 缓存）
```

## 9. 文档索引

- [README.md](README.md)：环境、命令、配置入口、部署与排障（本文件）
- [docs/push-logic.md](docs/push-logic.md)：推送逻辑、配置口径、上游协议、状态存储、并发去重、失败重试、迁移与部署顺序、已知限制
- [.dev.vars.example](.dev.vars.example)：本地变量模板

新增或调整运行命令、环境变量、部署步骤时，同步更新本文件；改动推送规则时，更新 `docs/push-logic.md` 并注明更新日期。
