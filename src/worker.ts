import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { computeStatusBar } from './format'
import {
  AUTO_REFRESH_COOLDOWN_MS,
  CREDITS_STORAGE_KEY,
  type CreditsData,
  type CreditsErrorKind,
  type CreditsViewState,
  type ResourcePackItem
} from './protocol'

const STATUS_BAR_ITEM_ID = 'credits'
const REFRESH_COMMAND_ID = 'codebuddy-credits.refresh'
const REQUEST_TIMEOUT_MS = 15_000

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>

export interface WorkerDeps {
  fetchImpl: FetchImpl
  readAuthFile: (path: string) => Promise<string>
  now: () => number
}

const defaultDeps: WorkerDeps = {
  fetchImpl: (input, init) => fetch(input, init),
  readAuthFile: (path) => readFile(path, 'utf8'),
  now: () => Date.now()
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
  const domain = cleanDomain(auth.domain)

  if (!uid || !accessToken || !domain) {
    throw new CreditsFailure('not_signed_in', 'CodeBuddy 凭证缺少账号或令牌信息，请重新登录')
  }
  return { uid, nickname, accessToken, domain }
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

async function fetchCredits(
  orca: OrcaWorkerApi,
  controllers: Set<AbortController>,
  isClosed: () => boolean
): Promise<CreditsData> {
  const auth = await readCredentials(orca)

  const controller = new AbortController()
  controllers.add(controller)
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  let response: Response
  try {
    response = await deps.fetchImpl(`https://${auth.domain}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-User-Id': auth.uid,
        'X-Domain': auth.domain,
        'X-Product': 'SaaS',
        'User-Agent': 'CLI/2.192.0 CodeBuddy/2.192.0',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ PageNumber: 1, PageSize: 100 }),
      signal: controller.signal
    })
  } catch {
    if (isClosed()) throw new CreditsFailure('api_error', '查询已取消')
    throw new CreditsFailure('network_error', '网络请求失败，请检查网络或代理连接')
  } finally {
    clearTimeout(timeout)
    controllers.delete(controller)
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

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let closed = false
  const controllers = new Set<AbortController>()
  const disposables: Array<{ dispose(): void }> = []
  let lastRefreshAt: number | null = null
  let inFlight: Promise<CreditsViewState> | null = null
  let initialDone: Promise<unknown> = Promise.resolve()

  const stored = await orca.storage.get(CREDITS_STORAGE_KEY).catch(() => null)
  const initialThresholds = await readThresholds(orca).catch(() => ({ low: 500, critical: 100 }))
  let state: CreditsViewState = {
    data: isCachedData(stored) ? stored : null,
    error: null,
    refreshing: false,
    lastRefreshAt: null,
    thresholds: initialThresholds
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

  const refresh = (): Promise<CreditsViewState> => {
    if (inFlight) return inFlight
    if (closed) return Promise.resolve(state)

    lastRefreshAt = deps.now()
    state = { ...state, refreshing: true, lastRefreshAt, thresholds: state.thresholds }
    publish()

    inFlight = (async () => {
      try {
        const data = await fetchCredits(orca, controllers, () => closed)
        if (closed) return state
        state = { data, error: null, refreshing: false, lastRefreshAt, thresholds: state.thresholds }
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
          data: state.data,
          error: { kind: failure.kind, message: failure.message },
          refreshing: false,
          lastRefreshAt,
          thresholds: state.thresholds
        }
        orca.log(`CodeBuddy 积分查询失败：${failure.message}`)
      } finally {
        inFlight = null
        if (!closed) publish()
      }
      return state
    })()

    return inFlight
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

  disposables.push(orca.panels.handle('credits.get', async () => await initialDone.then(() => ({ ...state }))))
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
  initialDone = refresh()

  const runtime: ActiveRuntime = {
    onAgentStatus,
    dispose: async () => {
      closed = true
      for (const controller of controllers) controller.abort()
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
