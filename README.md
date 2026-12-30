# CodeBuddy 积分（codebuddy-credits）

在 Orca 左侧状态栏（内置用量条旁）与右侧边栏面板实时展示本机 **CodeBuddy 原生登录账号** 的剩余积分与有效资源包到期明细。

## 功能一览

- **状态栏项（`credits`，左侧、`zap` 图标）**
  - 正常：`CB 7,116`，按剩余积分与阈值切换 `neutral` / `warning` / `danger` 颜色。
  - 未登录/凭证缺失：`CB 未登录`（`warning`）。
  - HTTP 401 凭证失效：`CB 需重登`（`danger`）。
  - 网络/接口异常：显示降级标签并保留上次成功缓存，悬停提示账号昵称、精确剩余积分、最近到期资源包时间与上次更新时间。
  - 点击状态栏项运行 `codebuddy-credits.refresh` 立即刷新。
- **侧边栏面板（`credits-panel`）**
  - 账号摘要：昵称、总剩余积分、有效总额度、已用比例进度、最近到期资源包与到期倒计时、上次更新相对时间（`<RelativeTime>` 自动更新，不用定时器轮询时间）。
  - 「立即刷新」按钮（刷新中禁用并显示 `刷新中…`）。
  - 有效资源包明细表：名称、剩余/总量、到期时间（按到期时间升序）。
  - 未登录、401 需 `/login`、网络失败均有明确空态/错误提示，并保留上次成功的缓存摘要展示。
- **命令**：`刷新 CodeBuddy 剩余积分`（id：`codebuddy-credits.refresh`），可从命令面板执行。

## 每日自动签到

在 Orca 的 **设置 → CodeBuddy 积分** 中开启 **每日自动签到**，默认关闭。每天在本地时间 **09:00 至 18:00** 随机安排一次签到，侧边栏会显示计划时间。重启 Orca 会沿用当天的计划时间和已确认的签到记录。领取后立即查询余额，侧边栏会显示签到状态及服务端返回的积分。

侧边栏始终显示「每日签到」。关闭自动签到时也可以查看当天是否已签。手动在 WorkBuddy 签到后，可以点击「立即刷新」查询结果。

Orca 关闭期间无法签到。错过计划时间后，如果 Orca 在当日 18:00 前恢复运行，会在恢复后尝试签到。18:00 后会安排次日的时间。网络或登录恢复后，可以在签到时间已到且仍在工作时段时点击「立即刷新」重试。签到服务会判断当前账号是否有活动资格。

签到使用扩展现有的 CodeBuddy 原生登录会话。WorkBuddy 桌面端 5.13 系列迁移了自己的凭据目录。遇到加密的 WorkBuddy 登录文件时，扩展会提示需要受支持的 CodeBuddy 原生登录文件。

签到流程参考 `workbuddy-auto-signin` 2026-12-29 的主分支，使用 `/v2/billing/meter/checkin-activity-status` 查询，确认未签到才调用 `/v2/billing/meter/daily-checkin`。`10001` 也可能是业务拒绝，必须结合响应语义判断。[当前签到账户处理](https://github.com/88lin/workbuddy-auto-signin/pull/67) · [12 月 13 日凭据迁移发布说明](https://github.com/88lin/workbuddy-auto-signin/releases/tag/v1.8.9)

WorkBuddy 官方活动规则列出了以插件或接口刷取签到与奖励的限制。平台可能取消资格或追回积分。[官方签到规则](https://www.workbuddy.ai/docs/zh/ide/Account/check-in-credits#活动限制)

## 安全与防风控设计

- 凭证文件**只读**（`fs.readFile`），绝不写入凭证文件，绝不调用 `/auth/token/refresh` 或 `/auth/logout`。
- 查询接口：`POST https://<domain>/v2/billing/meter/get-user-resource`，Body `{"PageNumber":1,"PageSize":100}`，携带 `Authorization: Bearer <token>`、`X-User-Id`、`X-Domain`、`X-Product: SaaS` 等 Header。
- **按触发时机查询**：积分刷新均单飞去重，签到使用单次定时器。
  1. Worker 启动时拉取一次（先推缓存再拉新）；
  2. 用户点击状态栏、命令面板或面板按钮手动刷新；
  3. `agent.status.changed` 事件满足 `agent === 'codebuddy'`、`state === 'idle'`、开启 `autoRefreshOnAgentIdle` 且距上次刷新 `>= 120` 秒时刷新一次；
  4. 开启每日自动签到时，在本地时间 09:00 至 18:00 的随机签到时间运行。
- `accessToken` / `refreshToken` 只在 Worker 内存中使用。存储保存积分汇总（`credits.lastGood.v1`）、下次签到时间（`credits.checkInSchedule.v1`）和最近一次已确认的签到记录（`credits.lastCheckIn.v1`）。签到记录包含账号标识、日期和积分。

> 注：当前 Orca 1.4.324 宿主对 `agent.status.changed` 的外发 schema 校验会剔除 `agent` 字段，且 `state` 枚举仅含 `working / blocked / waiting / done`。本插件严格按规格匹配 `codebuddy` + `idle`（不会误触发或增加请求频率）；日常可通过启动自动刷新、状态栏点击或面板按钮获取最新积分。

## 权限（最小权限原则）

`trusted-worker` 执行模式，仅声明 3 项能力：

- `storage:own`：保存最近成功的积分缓存和签到记录。
- `settings:own`：读取下方用户可配设置。
- `agent:read`：订阅 `agent.status.changed` 事件。

状态栏更新使用 `statusBar.update`（无需额外 capability）。

## 设置项

在 Orca `Settings` 中找到 `CodeBuddy 积分`：

| 键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `authFilePath` | string | `""` | 留空自动读取 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\Tencent-Cloud.coding-copilot.info` |
| `lowCreditThreshold` | number | `500` | 剩余积分低于此值时状态栏为 `warning` |
| `criticalCreditThreshold` | number | `100` | 剩余积分低于此值时状态栏为 `danger` |
| `autoRefreshOnAgentIdle` | boolean | `true` | 是否允许 CodeBuddy agent 空闲且过冷却期时低频刷新 |
| `autoDailyCheckIn` | boolean | `false` | 是否为当前个人账号自动签到 |

## 安装与使用（由用户手动确认授权）

本插件包含本地 Node Worker，首次安装需要授权（`needsApproval: true`）。建议先查看权限与内容哈希：

```sh
orca plugin validate C:\WorkSpace\orca-codebuddy-credits --json
orca plugin inspect C:\WorkSpace\orca-codebuddy-credits --json
```

确认无误后由你本人执行安装（二选一）：

```sh
# 正式安装
orca plugin install C:\WorkSpace\orca-codebuddy-credits --approve

# 或开发模式加载
orca plugin dev load C:\WorkSpace\orca-codebuddy-credits --approve
```

安装后状态栏左侧会出现 `CB …`，点击即可刷新；右侧边栏切换到 **CodeBuddy 积分** 面板可查看资源包到期明细，也可在命令面板运行「刷新 CodeBuddy 剩余积分」。

若状态栏显示 `CB 需重登`，请在 CodeBuddy 中重新执行 `/login` 完成原生登录后点击刷新（插件不会也不应代为刷新令牌）。

## 开发与自检

```sh
orca plugin validate C:\WorkSpace\orca-codebuddy-credits --json
orca plugin test C:\WorkSpace\orca-codebuddy-credits --json
orca plugin check C:\WorkSpace\orca-codebuddy-credits --json
```

- `src/worker.test.ts`：覆盖多包求和与到期排序、三级阈值、临时凭证文件读取、未登录/401/网络失败降级、120 秒冷却与开关、并发单飞去重、token 零泄漏与 `refusals: []`。
- `src/panel.test.tsx`：覆盖加载态、多包展示、点击刷新、未登录与 401 保留缓存展示、Worker 推送，断言 `errors` 与 `refusals` 为 `[]`。
- `src/panel.check.ts`：提供正常余额、签到成功、积分偏低、未登录与凭据失效的离线场景。
