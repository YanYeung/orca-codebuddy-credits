// 面板 <-> Worker 共享协议与纯数据结构。严禁在此出现 accessToken / refreshToken 字段。
export type CreditsErrorKind = 'not_signed_in' | 'auth_expired' | 'network_error' | 'api_error'

export type ResourcePackItem = {
  /** 仅用于列表 key 的稳定标识（由名称与时间拼成，不含敏感信息） */
  key: string
  name: string
  remain: number
  total: number
  /** 到期毫秒时间戳（优先 DeductionEndTime，缺失时解析 CycleEndTime）；无明确到期时间为 null */
  expireAt: number | null
  /** 接口原始 CycleEndTime 字符串 */
  cycleEndTime: string | null
}

export type CreditsData = {
  nickname: string
  totalRemain: number
  totalCapacity: number
  /** 已用比例 0..1 */
  usedRatio: number
  /** 有效资源包，按到期时间升序 */
  packs: ResourcePackItem[]
  packCount: number
  totalCount: number | null
  nextExpiryAt: number | null
  nextExpiryName: string | null
  nextExpiryCycleEndTime: string | null
  /** 上次成功查询时间（ms） */
  updatedAt: number
}

export interface CreditsViewState {
  /** 最近一次成功的积分摘要（失败时保留用于展示） */
  data: CreditsData | null
  error: { kind: CreditsErrorKind; message: string } | null
  refreshing: boolean
  lastRefreshAt: number | null
  thresholds: { low: number; critical: number }
  checkIn: { tone: 'neutral' | 'success' | 'warning'; message: string } | null
}

export const CREDITS_STORAGE_KEY = 'credits.lastGood.v1'
export const CHECK_IN_STORAGE_KEY = 'credits.lastCheckIn.v1'
export const CHECK_IN_SCHEDULE_KEY = 'credits.checkInSchedule.v1'
export const AUTO_REFRESH_COOLDOWN_MS = 120_000

export const DEFAULT_VIEW_STATE: CreditsViewState = {
  data: null,
  error: null,
  refreshing: false,
  lastRefreshAt: null,
  thresholds: { low: 500, critical: 100 },
  checkIn: null
}

export {}

declare module 'orca' {
  interface PluginRequests {
    'credits.get': { output: CreditsViewState }
    'credits.refresh': { output: CreditsViewState }
  }
  interface PluginPanelEvents {
    'credits.changed': CreditsViewState
  }
}
