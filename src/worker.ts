import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { computeStatusBar, formatCount, formatDateTime, formatPrecise } from './format'
import {
  AUTO_REFRESH_COOLDOWN_MS,
  CHECK_IN_SCHEDULE_KEY,
  CHECK_IN_STORAGE_KEY,
  CREDITS_STORAGE_KEY,
  type CreditsData,
  type CreditsErrorKind,
  type CreditsViewState,
  type ResourcePackItem
} from './protocol'

const STATUS_BAR_ITEM_ID = 'credits'
const REFRESH_COMMAND_ID = 'codebuddy-credits.refresh'
const REQUEST_TIMEOUT_MS = 15_000
const CHECK_IN_TIMEOUT_MS = 8_000
const CHECK_IN_SETTING = 'autoDailyCheckIn'
const CHECK_IN_ORIGINS = new Set([
  'https://www.codebuddy.cn', 'https://www.codebuddy.ai', 'https://www.workbuddy.cn',
  'https://www.workbuddy.ai', 'https://copilot.tencent.com'
])

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>

export interface WorkerDeps {
  fetchImpl: FetchImpl
  readAuthFile: (path: string) => Promise<string>
  now: () => number
  random: () => number
  schedule: (callback: () => void, delay: number) => () => void
}

const defaultDeps: WorkerDeps = {
  fetchImpl: (input, init) => fetch(input, init),
  readAuthFile: (path) => readFile(path, 'utf8'),
  now: () => Date.now(),
  random: Math.random,
  schedule: (callback, delay) => {
    const timer = setTimeout(callback, delay)
    return () => clearTimeout(timer)
  }
}

let deps: WorkerDeps = { ...defaultDeps }

/** 仅供测试与 check 场景注入 fetch / readAuthFile / 时钟；生产环境无需调用。 */
export function __setTestDeps(partial?: Partial<WorkerDeps> | null): void {
  deps = partial ? { ...defaultDeps, ...partial } : { ...defaultDeps }
}

interface ActiveRuntime {
  onAgentStatus: (payload: unknown) => Promise<void>
  dispose: () => Promise<void>
}

let activeRuntime: ActiveRuntime | null = null

/** 仅供测试直接投递带 agent / state:'idle' 字段的事件（worker.emit 的 schema 会剥离这些字段）。 */
export async function __fireAgentStatusForTest(payload: unknown): Promise<void> {
  if (activeRuntime) await activeRuntime.onAgentStatus(payload)
}

class CreditsFailure extends Error {
  readonly kind: CreditsErrorKind
  constructor(kind: CreditsErrorKind, message: string) {
    super(message)
    this.name = 'CreditsFailure'
    this.kind = kind
  }
}

interface AuthCredentials {
  uid: string
  nickname: string
  accessToken: string
  domain: string
  checkInOrigin: string
  enterprise: boolean
}

export function defaultAuthFilePath(): string {
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  return `${base}/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info`
}

function cleanDomain(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return 'www.codebuddy.cn'
  return raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
}

async function readCredentials(orca: OrcaWorkerApi): Promise<AuthCredentials> {
  const setting = await orca.settings.get('authFilePath')
  const path = typeof setting === 'string' && setting.trim() ? setting.trim() : defaultAuthFilePath()

  let raw: string
  try {
    raw = await deps.readAuthFile(path)
  } catch {
    throw new CreditsFailure('not_signed_in', '未找到本机 CodeBuddy 登录凭证文件，请先登录 CodeBuddy')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new CreditsFailure('not_signed_in', 'CodeBuddy 凭证文件内容无效，请重新登录')
  }
  const root = (parsed ?? {}) as Record<string, unknown>
  const account = (root.account ?? {}) as Record<string, unknown>
  const auth = (root.auth ?? {}) as Record<string, unknown>

  const uid = typeof account.uid === 'string' ? account.uid.trim() : ''
  const accessToken = typeof auth.accessToken === 'string' ? auth.accessToken.trim() : ''
  const nickname =
    typeof account.nickname === 'string' && account.nickname.trim() ? account.nickname.trim() : 'CodeBuddy 用户'
  const domain = cleanDomain(auth.domain).toLowerCase()

  if (auth.accessToken && typeof auth.accessToken === 'object' && '$wbEncrypted' in auth.accessToken) {
    throw new CreditsFailure('not_signed_in', '该 WorkBuddy 登录文件使用加密凭据，请选择受支持的 CodeBuddy 原生登录文件')
  }

  if (!uid || !accessToken || !domain) {
    throw new CreditsFailure('not_signed_in', 'CodeBuddy 凭证缺少账号或令牌信息，请重新登录')
  }
  const accountType = typeof account.type === 'string' ? account.type.toLowerCase() : ''
  const endpoint = typeof auth.endpoint === 'string' ? auth.endpoint.trim().replace(/\/$/, '') : ''
  const enterprise = Boolean(account.enterpriseId) || account.isCurrentOneIdEnterprise === true ||
    ['exclusive', 'enterprise'].includes(accountType) ||
    (domain.endsWith('.cn') && accountType === 'ultimate')
  return { uid, nickname, accessToken, domain, checkInOrigin: endpoint || `https://${domain}`, enterprise }
}

function pickNumber(...candidates: unknown[]): number {
  for (const value of candidates) {
    if (value === null || value === undefined || value === '') continue
    const n = typeof value === 'number' ? value : Number(value)
    if (Number.isFinite(n)) return n
  }
  return 0
}

function parseCycleEndTime(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = new Date(value.trim().replace(' ', 'T')).getTime()
  return Number.isFinite(ms) ? ms : null
}

type ParsedPacks = Omit<CreditsData, 'nickname' | 'updatedAt'>

export function parseResourceData(body: unknown, nowMs: number): ParsedPacks {
  const root = (body ?? {}) as Record<string, unknown>
  const data = ((root.data as Record<string, unknown>)?.Response as Record<string, unknown>)
    ?.Data as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object') {
    throw new CreditsFailure('api_error', '积分接口返回的数据为空')
  }

  const accounts = Array.isArray(data.Accounts) ? data.Accounts : []
  const sortable: Array<{ item: ResourcePackItem; sortTime: number; index: number }> = []

  accounts.forEach((raw: unknown, index: number) => {
    if (!raw || typeof raw !== 'object') return
    const acc = raw as Record<string, unknown>
    if (acc.Status !== 0) return

    const dedRaw = acc.DeductionEndTime
    const dedNum =
      typeof dedRaw === 'number'
        ? dedRaw
        : typeof dedRaw === 'string' && dedRaw.trim() !== ''
          ? Number(dedRaw)
          : 0
    if (Number.isFinite(dedNum) && dedNum > 0 && dedNum <= nowMs) return

    const remain = pickNumber(acc.CycleCapacityRemainPrecise, acc.CapacityRemainPrecise, acc.CapacityRemain)
    if (!(remain > 0)) return

    const total = pickNumber(acc.CycleCapacitySizePrecise, acc.CapacitySizePrecise, acc.CapacitySize)
    const name = typeof acc.PackageName === 'string' && acc.PackageName.trim() ? acc.PackageName.trim() : '未命名资源包'
    const cycleEndTime = typeof acc.CycleEndTime === 'string' && acc.CycleEndTime ? acc.CycleEndTime : null
    const cycleMs = parseCycleEndTime(cycleEndTime)
    const expireAt = dedNum > 0 ? dedNum : cycleMs
    const sortTime = expireAt ?? Number.POSITIVE_INFINITY

    sortable.push({
      item: { key: `pack-${index}`, name, remain, total, expireAt, cycleEndTime },
      sortTime,
      index
    })
  })

  sortable.sort((a, b) => a.sortTime - b.sortTime || a.index - b.index)
  const packs = sortable.map((entry) => entry.item)
  const totalRemain = packs.reduce((sum, p) => sum + p.remain, 0)
  const totalCapacity = packs.reduce((sum, p) => sum + p.total, 0)
  const next = packs.find((p) => p.expireAt !== null) ?? null
  const rawRatio = totalCapacity > 0 ? Math.max(0, Math.min(1, (totalCapacity - totalRemain) / totalCapacity)) : 0
  const usedRatio = Math.round(rawRatio * 10_000) / 10_000

  return {
    totalRemain,
    totalCapacity,
    usedRatio,
    packs,
    packCount: packs.length,
    totalCount: typeof data.TotalCount === 'number' ? data.TotalCount : null,
    nextExpiryAt: next ? next.expireAt : null,
    nextExpiryName: next ? next.name : null,
    nextExpiryCycleEndTime: next ? next.cycleEndTime : null
  }
}

function requestBilling(
  auth: AuthCredentials,
  action: 'get-user-resource' | 'checkin-activity-status' | 'daily-checkin',
  signal: AbortSignal
): Promise<Response> {
  const balance = action === 'get-user-resource'
  const origin = balance ? `https://${auth.domain}` : auth.checkInOrigin
  return deps.fetchImpl(`${origin}/v2/billing/meter/${action}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'X-User-Id': auth.uid,
      'X-Domain': auth.domain,
      'X-Product': 'SaaS',
      ...(balance ? { 'User-Agent': 'CLI/2.192.0 CodeBuddy/2.192.0' } : { Accept: 'application/json' }),
      'Content-Type': 'application/json'
    },
    body: balance ? JSON.stringify({ PageNumber: 1, PageSize: 100 }) : '{}',
    redirect: 'error',
    signal
  })
}

async function fetchCredits(auth: AuthCredentials, signal: AbortSignal): Promise<CreditsData> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
  let response: Response
  try {
    response = await requestBilling(auth, 'get-user-resource', requestSignal)
  } catch {
    throw new CreditsFailure('network_error', '网络请求失败，请检查网络或代理连接')
  }

  if (response.status === 401) {
    throw new CreditsFailure('auth_expired', '登录已过期（HTTP 401），请在 CodeBuddy 中执行 /login 重新登录')
  }
  if (!response.ok) {
    throw new CreditsFailure('api_error', `积分接口返回 HTTP ${response.status}`)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new CreditsFailure('api_error', '积分接口返回了无法解析的内容')
  }

  const root = (body ?? {}) as Record<string, unknown>
  const code = root.code
  if (code !== 0) {
    if (code === 401 || code === '401') {
      throw new CreditsFailure('auth_expired', '登录凭证已失效，请在 CodeBuddy 中执行 /login 重新登录')
    }
    const safeCode = typeof code === 'number' || typeof code === 'string' ? String(code).slice(0, 32) : '未知'
    throw new CreditsFailure('api_error', `积分接口返回错误码 ${safeCode}`)
  }

  const parsed = parseResourceData(body, deps.now())
  return { ...parsed, nickname: auth.nickname, updatedAt: deps.now() }
}

type CheckInView = NonNullable<CreditsViewState['checkIn']>
type CheckInRecord = { account: string; day: string; credit: number | null }

interface CheckInFields {
  active?: unknown
  today_checked_in?: unknown
  credit?: unknown
}

interface CheckInReply extends CheckInFields {
  code?: unknown
  msg?: unknown
  data?: CheckInFields
  result?: CheckInFields
}

async function checkInToday(
  auth: AuthCredentials,
  signal: AbortSignal,
  canClaim: () => Promise<boolean>
): Promise<{ credit: number | null } | CheckInView | 'not_checked'> {
  const checkInSignal = AbortSignal.any([signal, AbortSignal.timeout(CHECK_IN_TIMEOUT_MS)])
  const failure = (message: string): CheckInView => ({ tone: 'warning', message })
  try {
    const status = await requestBilling(auth, 'checkin-activity-status', checkInSignal)
    if (!status.ok) return failure(checkInHttpError(status.status))
    const body = await status.json() as CheckInReply | null
    if (!body || (body.code !== undefined && body.code !== 0)) return failure('签到状态查询失败')
    const fields = body.data ?? body.result ?? body
    if (fields.active === false) return { tone: 'neutral', message: '当前账号的签到活动未开放' }
    if (fields.today_checked_in === true || fields.today_checked_in === 1) return { credit: null }
    if (fields.today_checked_in !== false && fields.today_checked_in !== 0) return failure('签到状态无法确认')
    if (!(await canClaim())) return 'not_checked'
    if (checkInSignal.aborted) return failure('签到请求已停止')

    const claim = await requestBilling(auth, 'daily-checkin', checkInSignal)
    if (claim.status === 429) return failure('签到请求处理中或受限，请稍后刷新确认')
    if (!claim.ok && claim.status !== 400) return failure(checkInHttpError(claim.status))
    const result = await claim.json() as CheckInReply | null
    const alreadyChecked = /^(?:(?:您|你)?(?:今日|今天)?(?:已经|已)(?:签到(?:过)?|签过|打卡(?:过)?)(?:了)?(?:$|[。！!，,\s])|already checked in\b)/i
    if ((claim.ok && result === null) || (typeof result?.msg === 'string' && alreadyChecked.test(result.msg.trim()))) {
      return { credit: null }
    }
    const value = (result?.data ?? result?.result ?? result)?.credit
    const credit = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN
    if (claim.ok && (result?.code === undefined || result.code === 0) && Number.isFinite(credit) && credit >= 0) {
      return { credit }
    }
    return failure('签到未获服务端确认，请在 WorkBuddy 客户端查看')
  } catch {
    return failure('签到请求失败，请稍后点击「立即刷新」重试')
  }
}

function checkInHttpError(status: number): string {
  if (status === 401) return '签到登录已失效（HTTP 401），请在 CodeBuddy 中重新登录'
  if (status === 403) return '当前账号无签到权限（HTTP 403）'
  return '签到接口返回 HTTP ' + status
}

async function readThresholds(orca: OrcaWorkerApi): Promise<{ low: number; critical: number }> {
  const lowRaw = Number(await orca.settings.get('lowCreditThreshold'))
  const criticalRaw = Number(await orca.settings.get('criticalCreditThreshold'))
  return {
    low: Number.isFinite(lowRaw) ? lowRaw : 500,
    critical: Number.isFinite(criticalRaw) ? criticalRaw : 100
  }
}

function isCachedData(value: unknown): value is CreditsData {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<CreditsData>
  return (
    typeof v.nickname === 'string' &&
    typeof v.totalRemain === 'number' &&
    typeof v.totalCapacity === 'number' &&
    typeof v.usedRatio === 'number' &&
    Array.isArray(v.packs) &&
    typeof v.updatedAt === 'number'
  )
}

function checkInWindow(now: number, dayOffset = 0): { start: number; end: number } {
  const date = new Date(now)
  const start = date.setHours(9 + 24 * dayOffset, 0, 0, 0)
  return { start, end: date.setHours(18, 0, 0, 0) }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let closed = false
  const controller = new AbortController()
  const disposables: Array<{ dispose(): void }> = []
  let lastRefreshAt: number | null = null
  let inFlight: Promise<CreditsViewState> | null = null
  let initialDone: Promise<unknown> = Promise.resolve()
  let cancelDailyTimer: (() => void) | undefined

  const [stored, initialThresholds, initialCheckInSetting, savedCheckIn, savedSchedule] = await Promise.all([
    orca.storage.get(CREDITS_STORAGE_KEY).catch(() => null),
    readThresholds(orca).catch(() => ({ low: 500, critical: 100 })),
    orca.settings.get(CHECK_IN_SETTING).catch(() => false),
    orca.storage.get(CHECK_IN_STORAGE_KEY).catch(() => null),
    orca.storage.get(CHECK_IN_SCHEDULE_KEY).catch(() => null)
  ])
  let checkInEnabled = initialCheckInSetting === true
  let lastCheckIn = savedCheckIn as Partial<CheckInRecord> | null
  let scheduledAt = typeof savedSchedule === 'number' && Number.isFinite(savedSchedule) ? savedSchedule : 0
  let state: CreditsViewState = {
    data: isCachedData(stored) ? stored : null,
    error: null,
    refreshing: false,
    lastRefreshAt: null,
    thresholds: initialThresholds,
    checkIn: null
  }

  const publish = (): void => {
    if (closed) return
    const snapshot: CreditsViewState = { ...state, data: state.data ? { ...state.data } : null }
    orca.panels.post('credits.changed', snapshot)
    const bar = computeStatusBar(state)
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: bar.text,
        tone: bar.tone,
        tooltip: bar.tooltip
      })
      .catch(() => undefined)
  }

  const isCheckInDue = (now: number): boolean => {
    const { start, end } = checkInWindow(now)
    return start <= scheduledAt && scheduledAt <= now && now < end
  }

  const pendingCheckIn = (now: number): CheckInView => ({
    tone: 'neutral',
    message: scheduledAt >= now ? `计划于 ${formatDateTime(scheduledAt)} 自动签到` : '今日签到时段已结束'
  })

  const updateCheckIn = async (auth: AuthCredentials): Promise<CheckInView> => {
    if (auth.enterprise) return { tone: 'neutral', message: '每日签到仅适用于个人账号' }
    if (!CHECK_IN_ORIGINS.has(auth.checkInOrigin)) return { tone: 'warning', message: '该登录域名不支持查询签到状态' }
    const account = auth.checkInOrigin + '/' + auth.uid
    const now = deps.now()
    const day = new Date(now).toDateString()
    if (lastCheckIn?.account !== account || lastCheckIn.day !== day) {
      const result = await checkInToday(auth, controller.signal, async () => {
        if (!checkInEnabled || closed || !isCheckInDue(deps.now())) return false
        const enabled = await orca.settings.get(CHECK_IN_SETTING)
        return enabled === true && checkInEnabled && !closed && isCheckInDue(deps.now())
      })
      if (result === 'not_checked') {
        const detail = checkInEnabled ? pendingCheckIn(deps.now()).message : '自动签到已关闭'
        return { tone: 'neutral', message: '今日尚未签到。' + detail }
      }
      if ('message' in result) return result
      const record = { account, day, credit: result.credit }
      lastCheckIn = record
      if (!closed) await orca.storage.set(CHECK_IN_STORAGE_KEY, record).catch(() => undefined)
    }
    const credit = lastCheckIn.credit
    return {
      tone: 'success',
      message: typeof credit === 'number' && Number.isFinite(credit) && credit > 0
        ? `今日已签到，领取 ${Number.isInteger(credit) ? formatCount(credit) : formatPrecise(credit)} 积分`
        : '今日已签到'
    }
  }

  const refresh = (): Promise<CreditsViewState> => {
    if (inFlight) return inFlight
    if (closed) return Promise.resolve(state)

    lastRefreshAt = deps.now()
    state = { ...state, refreshing: true, lastRefreshAt }
    publish()

    inFlight = (async () => {
      let checkIn: CheckInView | null = null
      try {
        const auth = await readCredentials(orca)
        if (closed) return state
        checkIn = await updateCheckIn(auth)
        if (closed) return state
        const data = await fetchCredits(auth, controller.signal)
        if (closed) return state
        state = { ...state, data, error: null }
        try {
          await orca.storage.set(CREDITS_STORAGE_KEY, data)
        } catch {
          // 缓存写入失败不影响本次展示
        }
        orca.log(`CodeBuddy 积分已更新：剩余 ${data.totalRemain.toFixed(2)}，有效资源包 ${data.packCount} 个`)
      } catch (error) {
        if (closed) return state
        const failure =
          error instanceof CreditsFailure
            ? error
            : new CreditsFailure('network_error', '积分查询失败，请稍后重试')
        state = {
          ...state,
          error: { kind: failure.kind, message: failure.message }
        }
        orca.log(`CodeBuddy 积分查询失败：${failure.message}`)
      } finally {
        inFlight = null
        if (!closed) {
          state = { ...state, refreshing: false, checkIn }
          publish()
        }
      }
      return state
    })()

    return inFlight
  }

  const scheduleDailyCheckIn = (): void => {
    cancelDailyTimer?.()
    cancelDailyTimer = undefined
    if (closed || !checkInEnabled) return
    const now = deps.now()
    const today = checkInWindow(now)
    const tomorrow = checkInWindow(now, 1)
    const window = now < today.end ? today : tomorrow
    if (scheduledAt < window.start || scheduledAt >= window.end) {
      const earliest = Math.max(now, window.start)
      scheduledAt = earliest + Math.floor(deps.random() * (window.end - earliest))
      void orca.storage.set(CHECK_IN_SCHEDULE_KEY, scheduledAt).catch(() => undefined)
      state = { ...state, checkIn: pendingCheckIn(now) }
      publish()
    }
    const nextWake = scheduledAt <= now ? tomorrow.start : scheduledAt
    cancelDailyTimer = deps.schedule(() => {
      // 睡眠跨天后用实际唤醒日期重新安排。
      scheduleDailyCheckIn()
      void (inFlight ?? Promise.resolve()).then(() => {
        if (checkInEnabled && isCheckInDue(deps.now())) return refresh()
      })
    }, nextWake - now)
  }

  const onAgentStatus = async (payload: unknown): Promise<void> => {
    if (closed) return
    const p = (payload ?? {}) as Record<string, unknown>
    if (p.agent !== 'codebuddy' || p.state !== 'idle') return
    const autoSetting = await orca.settings.get('autoRefreshOnAgentIdle')
    if (autoSetting === false) return
    const now = deps.now()
    if (lastRefreshAt !== null && now - lastRefreshAt < AUTO_REFRESH_COOLDOWN_MS) return
    await refresh()
  }

  disposables.push(orca.panels.handle('credits.get', async () => {
    await initialDone
    const now = deps.now()
    if (lastRefreshAt !== null && (now - lastRefreshAt >= AUTO_REFRESH_COOLDOWN_MS ||
        new Date(now).toDateString() !== new Date(lastRefreshAt).toDateString())) {
      return refresh()
    }
    return { ...state }
  }))
  disposables.push(orca.panels.handle('credits.refresh', async () => await refresh()))
  disposables.push(
    orca.commands.register(REFRESH_COMMAND_ID, async () => {
      const result = await refresh()
      if (result.error) return `CodeBuddy 积分刷新失败：${result.error.message}`
      return result.data ? `CodeBuddy 剩余积分：${Math.round(result.data.totalRemain)}` : '已完成刷新'
    })
  )
  disposables.push(orca.events.on('agent.status.changed', (payload) => onAgentStatus(payload)))
  disposables.push(
    orca.settings.onDidChange((change) => {
      if (change.key === CHECK_IN_SETTING) {
        void orca.settings.get(CHECK_IN_SETTING).then((enabled) => {
          if (closed) return
          checkInEnabled = enabled === true
          scheduleDailyCheckIn()
          void (inFlight ?? Promise.resolve()).then(() => refresh())
        }).catch(() => undefined)
        return
      }
      if (change.key !== 'lowCreditThreshold' && change.key !== 'criticalCreditThreshold') return
      void readThresholds(orca)
        .then((thresholds) => {
          if (closed) return
          state = { ...state, thresholds }
          publish()
        })
        .catch(() => undefined)
    })
  )

  // 启动即推送缓存快照，再触发启动时单次拉取
  publish()
  scheduleDailyCheckIn()
  initialDone = refresh()

  const runtime: ActiveRuntime = {
    onAgentStatus,
    dispose: async () => {
      closed = true
      cancelDailyTimer?.()
      controller.abort()
      for (const d of disposables) d.dispose()
      await Promise.allSettled([initialDone, ...(inFlight ? [inFlight] : [])])
      if (activeRuntime === runtime) activeRuntime = null
    }
  }
  activeRuntime = runtime
}

export async function deactivate(): Promise<void> {
  if (activeRuntime) await activeRuntime.dispose()
}
