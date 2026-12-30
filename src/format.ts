import type { CreditsViewState } from './protocol'

export type StatusTone = 'neutral' | 'warning' | 'danger'

function groupDigits(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** 整数四舍五入后加千分位（如 7116.25 -> "7,116"），不依赖系统 locale */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return '0'
  return groupDigits(String(Math.round(n)))
}

/** 保留两位小数的精确数值，加千分位 */
export function formatPrecise(n: number): string {
  if (!Number.isFinite(n)) return '0.00'
  const fixed = n.toFixed(2)
  const [intPart, decPart] = fixed.split('.')
  return `${groupDigits(intPart)}.${decPart}`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function formatDateTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '长期有效'
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function computeStatusBar(state: CreditsViewState): {
  text: string
  tone: StatusTone
  tooltip: string
} {
  const { data, error, thresholds } = state
  const cachedSuffix =
    data !== null ? `\n上次成功数据：剩余 ${formatPrecise(data.totalRemain)}，更新于 ${formatDateTime(data.updatedAt)}` : ''

  if (error?.kind === 'not_signed_in') {
    return {
      text: 'CB 未登录',
      tone: 'warning',
      tooltip: `CodeBuddy 未登录或凭证缺失，点击刷新重试（可在插件设置中指定凭证路径）${cachedSuffix}`.slice(0, 256)
    }
  }
  if (error?.kind === 'auth_expired') {
    return {
      text: 'CB 需重登',
      tone: 'danger',
      tooltip: `CodeBuddy 登录已过期（401），请在 CodeBuddy 中重新执行 /login 后再刷新${cachedSuffix}`.slice(0, 256)
    }
  }
  if (error) {
    return {
      text: error.kind === 'network_error' ? 'CB 网络异常' : 'CB 查询异常',
      tone: 'warning',
      tooltip: `${error.message}，点击刷新重试${cachedSuffix}`.slice(0, 256)
    }
  }
  if (data) {
    const remain = data.totalRemain
    const tone: StatusTone =
      remain < thresholds.critical ? 'danger' : remain < thresholds.low ? 'warning' : 'neutral'
    const expiryText =
      data.nextExpiryName !== null
        ? `${data.nextExpiryName}（${formatDateTime(data.nextExpiryAt)}）`
        : '无即将到期资源包'
    const tooltip = [
      `账号：${data.nickname}`,
      `精确剩余积分：${formatPrecise(data.totalRemain)} / 有效总额度：${formatPrecise(data.totalCapacity)}`,
      `最近到期：${expiryText}`,
      `上次更新：${formatDateTime(data.updatedAt)}（点击刷新）`
    ].join('\n')
    return { text: `CB ${formatCount(remain)}`, tone, tooltip: tooltip.slice(0, 256) }
  }
  return {
    text: 'CB --',
    tone: 'neutral',
    tooltip: '正在获取 CodeBuddy 剩余积分…（点击刷新）'
  }
}
