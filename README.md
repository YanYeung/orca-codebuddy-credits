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

## 安全与防风控设计

- 凭证文件**只读**（`fs.readFile`），绝不写入凭证文件，绝不调用 `/auth/token/refresh` 或 `/auth/logout`。
- 查询接口：`POST https://<domain>/v2/billing/meter/get-user-resource`，Body `{"PageNumber":1,"PageSize":100}`，携带 `Authorization: Bearer <token>`、`X-User-Id`、`X-Domain`、`X-Product: SaaS` 等 Header。
- **严禁轮询**：不使用 `setInterval`。仅在三类时机拉取（均单飞去重）：
  1. Worker 启动时拉取一次（先推缓存再拉新）；
  2. 用户点击状态栏、命令面板或面板按钮手动刷新；
  3. `agent.status.changed` 事件满足 `agent === 'codebuddy'`、`state === 'idle'`、开启 `autoRefreshOnAgentIdle` 且距上次刷新 `>= 120` 秒时刷新一次。
- `accessToken` / `refreshToken` 绝不写入 `orca.storage`、不发给面板、不写日志；storage 只保存非敏感的积分汇总数据（键：`credits.lastGood.v1`）。

> 注：当前 Orca 1.4.324 宿主对 `agent.status.changed` 的外发 schema 校验会剔除 `agent` 字段，且 `state` 枚举仅含 `working / blocked / waiting / done`。本插件严格按规格匹配 `codebuddy` + `idle`（不会误触发或增加请求频率）；日常可通过启动自动刷新、状态栏点击或面板按钮获取最新积分。

## 权限（最小权限原则）

`trusted-worker` 执行模式，仅声明 3 项能力：

- `storage:own`：保存非敏感的最近成功积分缓存。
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
- `src/panel.check.ts`：提供 `loaded`、`lowCredits`、`notSignedIn`、`authExpired` 四个离线场景。
