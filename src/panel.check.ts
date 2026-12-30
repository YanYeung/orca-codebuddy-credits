import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineCheck } from 'orca/testing'
import { CHECK_IN_SCHEDULE_KEY, CREDITS_STORAGE_KEY, type CreditsData } from './protocol'
import { __setTestDeps } from './worker'

// plugin check 在同一 Node 进程中先加载本 fixture 再挂载 worker，因此可通过 __setTestDeps 注入离线 fetch。
const dir = mkdtempSync(join(tmpdir(), 'cb-credits-check-'))
process.once('exit', () => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // 清理临时目录失败不影响退出
  }
})

const HIGH_TOKEN = 'check-dummy-high-token'
const LOW_TOKEN = 'check-dummy-low-token'
const EXPIRED_TOKEN = 'check-dummy-expired-token'
const NOW = new Date().setHours(12, 0, 0, 0)
const DAY = 86_400_000

function writeAuth(name: string, token: string): string {
  const file = join(dir, name)
  writeFileSync(
    file,
    JSON.stringify({
      account: { uid: 'check-uid', nickname: 'Check 演示账号' },
      auth: { accessToken: token, domain: 'www.codebuddy.cn' }
    }),
    'utf8'
  )
  return file
}

const highAuth = writeAuth('high.info', HIGH_TOKEN)
const lowAuth = writeAuth('low.info', LOW_TOKEN)
const expiredAuth = writeAuth('expired.info', EXPIRED_TOKEN)
const missingAuth = join(dir, 'missing.info')

function pack(name: string, remain: string, total: string, expireAt: number) {
  return {
    Status: 0,
    PackageName: name,
    CycleCapacityRemainPrecise: remain,
    CycleCapacitySizePrecise: total,
    DeductionEndTime: expireAt,
    CycleEndTime: '2027-06-30 23:59:59'
  }
}

const accountsByToken: Record<string, Array<Record<string, unknown>>> = {
  [HIGH_TOKEN]: [
    pack('月度高级资源包', '6000.25', '10000', NOW + 20 * DAY),
    pack('新人赠送资源包', '716', '1000', NOW + 5 * DAY),
    pack('活动补充包', '400', '500', NOW + 2 * DAY)
  ],
  [LOW_TOKEN]: [pack('体验版资源包', '320', '500', NOW + 6 * DAY)]
}

__setTestDeps({
  now: () => NOW,
  fetchImpl: async (_url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const authHeader = headers.Authorization ?? ''
    const token = authHeader.replace(/^Bearer\s+/i, '')
    if (token === EXPIRED_TOKEN) {
      return new Response('Unauthorized', { status: 401 })
    }
    if (_url.endsWith('checkin-activity-status')) {
      return Response.json({ code: 0, data: { today_checked_in: false } })
    }
    if (_url.endsWith('daily-checkin')) {
      return Response.json({ code: 0, data: { credit: 100 } })
    }
    const accounts = accountsByToken[token]
    if (!accounts) {
      return new Response('Unauthorized', { status: 401 })
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: { Response: { Data: { TotalCount: 33, TotalDosage: 100, Accounts: accounts } } }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }
})

const cachedForAuthExpired: CreditsData = {
  nickname: 'Check 演示账号',
  totalRemain: 2400,
  totalCapacity: 5000,
  usedRatio: 0.52,
  packs: [
    {
      key: 'pack-cached',
      name: '上次缓存资源包',
      remain: 2400,
      total: 5000,
      expireAt: NOW + 10 * DAY,
      cycleEndTime: null
    }
  ],
  packCount: 1,
  totalCount: 1,
  nextExpiryAt: NOW + 10 * DAY,
  nextExpiryName: '上次缓存资源包',
  nextExpiryCycleEndTime: null,
  updatedAt: NOW - 30 * 60_000
}

export default defineCheck({
  loaded: {
    settings: { authFilePath: highAuth }
  },
  checkedIn: {
    settings: { authFilePath: highAuth, autoDailyCheckIn: true },
    storage: { [CHECK_IN_SCHEDULE_KEY]: NOW }
  },
  lowCredits: {
    settings: { authFilePath: lowAuth }
  },
  notSignedIn: {
    settings: { authFilePath: missingAuth }
  },
  authExpired: {
    settings: { authFilePath: expiredAuth },
    storage: { [CREDITS_STORAGE_KEY]: cachedForAuthExpired }
  }
})
