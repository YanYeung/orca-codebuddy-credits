import { readFile } from 'node:fs/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { CHECK_IN_SCHEDULE_KEY, CHECK_IN_STORAGE_KEY, CREDITS_STORAGE_KEY, type CreditsData, type CreditsViewState } from './protocol'
import * as main from './worker'

const SECRET_TOKEN = 'cb-secret-access-token-abcdef1234567890'
const REFRESH_TOKEN = 'cb-secret-refresh-token-zyxwvu0987654321'
const T_NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

let activeWorker: TestWorker | undefined

afterEach(async () => {
  await activeWorker?.deactivate()
  activeWorker = undefined
  main.__setTestDeps(null)
})

function authJson(domain = 'www.codebuddy.cn'): string {
  return JSON.stringify({
    account: { uid: 'test-uid-001', nickname: '积分测试员' },
    auth: { accessToken: SECRET_TOKEN, refreshToken: REFRESH_TOKEN, domain }
  })
}

function makeBody(accounts: Array<Record<string, unknown>>) {
  return {
    code: 0,
    data: {
      Response: {
        Data: {
          TotalCount: accounts.length,
          TotalDosage: 123,
          Accounts: accounts
        }
      }
    }
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function standardAccounts() {
  return [
    {
      Status: 0,
      PackageName: '月度主包',
      CycleCapacityRemainPrecise: '6000.25',
      CapacityRemainPrecise: '6000',
      CapacityRemain: 6000,
      CycleCapacitySizePrecise: '10000',
      DeductionEndTime: T_NOW + 10 * DAY,
      CycleEndTime: '2027-01-11 00:00:00'
    },
    {
      Status: 0,
      PackageName: '活动赠送包',
      CapacityRemainPrecise: '1116',
      CapacitySizePrecise: '2000',
      DeductionEndTime: T_NOW + 3 * DAY,
      CycleEndTime: '2026-12-31 23:59:59'
    },
    {
      Status: 0,
      PackageName: '已过期包',
      CycleCapacityRemainPrecise: '999',
      CycleCapacitySizePrecise: '999',
      DeductionEndTime: T_NOW - 1000
    },
    {
      Status: 2,
      PackageName: '状态异常包',
      CycleCapacityRemainPrecise: '888',
      CycleCapacitySizePrecise: '1000',
      DeductionEndTime: T_NOW + DAY
    },
    {
      Status: 0,
      PackageName: '已耗尽包',
      CycleCapacityRemainPrecise: '0',
      CycleCapacitySizePrecise: '500',
      DeductionEndTime: T_NOW + DAY
    }
  ]
}

function lastStatusBar(host: { callsOf(method: string): unknown[] }): Record<string, unknown> {
  const calls = host.callsOf('statusBar.update') as Array<{ id: string; text?: string; tone?: string; tooltip?: string }>
  assert.ok(calls.length > 0, 'expected statusBar.update to be called')
  return calls[calls.length - 1] as Record<string, unknown>
}

function assertNoSecretLeak(payload: unknown): void {
  const text = JSON.stringify(payload)
  assert.ok(!text.includes(SECRET_TOKEN), 'accessToken leaked into output/storage/posts')
  assert.ok(!text.includes(REFRESH_TOKEN), 'refreshToken leaked into output/storage/posts')
}

test('draws a daytime check-in once per day and keeps its time across restarts', async () => {
  let now = new Date(2027, 0, 16, 7, 30).getTime()
  const firstTime = new Date(2027, 0, 16, 13, 30).getTime()
  let draws = 0
  const timers: Array<{ run: () => void; delay: number; cancelled: boolean }> = []
  const requests: string[] = []
  main.__setTestDeps({
    now: () => now,
    random: () => ++draws === 1 ? 0.5 : 0.25,
    schedule: (run, delay) => {
      const timer = { run, delay, cancelled: false }
      timers.push(timer)
      return () => { timer.cancelled = true }
    },
    readAuthFile: async () => authJson(),
    fetchImpl: async (url, init) => {
      const route = new URL(url).pathname
      requests.push(route)
      if (route.endsWith('checkin-activity-status')) {
        assert.equal(init?.body, '{}')
        assert.equal(init.redirect, 'error')
        return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } })
      }
      if (route.endsWith('daily-checkin')) return jsonResponse({ code: 0, data: { credit: 100 } })
      return jsonResponse(makeBody(standardAccounts()))
    }
  })
  const settings = { autoDailyCheckIn: true }
  const host = mockHost({ settings })
  activeWorker = await mountWorker(main, { host })
  const first = await activeWorker.request('credits.get')
  assert.ok(first.checkIn?.message.includes('13:30'))
  assert.equal(host.data().storage[CHECK_IN_SCHEDULE_KEY], firstTime)
  assert.equal(timers[0].delay, firstTime - now)
  await activeWorker.request('credits.refresh')
  assert.ok(requests.includes('/v2/billing/meter/checkin-activity-status'))
  assert.ok(!requests.some((route) => route.endsWith('daily-checkin')))

  await activeWorker.deactivate()
  assert.equal(timers[0].cancelled, true)
  now = new Date(2027, 0, 16, 10).getTime()
  activeWorker = await mountWorker(main, { host })
  assert.ok((await activeWorker.request('credits.get')).checkIn?.message.includes('13:30'))
  assert.equal(draws, 1)
  assert.equal(timers[1].delay, firstTime - now)

  const beforeFirstCheckIn = requests.length
  now = firstTime
  timers[1].run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal((await activeWorker.request('credits.get')).checkIn?.message, '今日已签到，领取 100 积分')
  assert.deepEqual(requests.slice(beforeFirstCheckIn), [
    '/v2/billing/meter/checkin-activity-status',
    '/v2/billing/meter/daily-checkin',
    '/v2/billing/meter/get-user-resource'
  ])
  await Promise.all([activeWorker.request('credits.refresh'), activeWorker.request('credits.refresh')])
  assert.equal(requests.filter((route) => route.endsWith('daily-checkin')).length, 1)
  assertNoSecretLeak({ storage: host.data().storage, posts: activeWorker.posts })

  await activeWorker.deactivate()
  activeWorker = await mountWorker(main, { host })
  assert.equal((await activeWorker.request('credits.get')).checkIn?.tone, 'success')

  now = new Date(2027, 0, 17, 9).getTime()
  timers.at(-1)!.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(draws, 2)
  assert.equal(timers.at(-1)!.delay, (2 * 60 + 15) * 60_000)
  assert.equal(requests.filter((route) => route.endsWith('daily-checkin')).length, 1)
  now = new Date(2027, 0, 17, 11, 15).getTime()
  timers.at(-1)!.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(requests.filter((route) => route.endsWith('daily-checkin')).length, 2)
})

test('skips a scheduled claim when Orca wakes after working hours', async () => {
  let now = new Date(2027, 0, 16, 8).getTime()
  let runTimer: () => void = () => { throw new Error('expected a timer') }
  const scheduledAt = new Date(2027, 0, 16, 10).getTime()
  const requests: string[] = []
  main.__setTestDeps({
    now: () => now,
    random: () => 0.5,
    schedule: (run) => {
      runTimer = run
      return () => undefined
    },
    readAuthFile: async () => authJson(),
    fetchImpl: async (url) => {
      requests.push(url)
      if (url.endsWith('checkin-activity-status')) return jsonResponse({ today_checked_in: false })
      return jsonResponse(makeBody(standardAccounts()))
    }
  })
  const host = mockHost({
    settings: { autoDailyCheckIn: true },
    storage: { [CHECK_IN_SCHEDULE_KEY]: scheduledAt }
  })
  activeWorker = await mountWorker(main, { host })
  await activeWorker.request('credits.get')
  now = new Date(2027, 0, 16, 18).getTime()
  runTimer()
  const state = await activeWorker.request('credits.refresh')
  assert.ok(state.checkIn?.message.includes('2027-01-17 13:30'))
  assert.ok(!requests.some((route) => route.endsWith('daily-checkin')))
})

test('shows the server check-in status when automatic claiming is off and refreshes it on a new day', async () => {
  let now = new Date(2027, 0, 16, 12).getTime()
  let todayCheckedIn = false
  const requests: string[] = []
  main.__setTestDeps({
    now: () => now,
    readAuthFile: async () => authJson(),
    fetchImpl: async (url) => {
      requests.push(new URL(url).pathname)
      if (url.endsWith('checkin-activity-status')) return jsonResponse({ data: { today_checked_in: todayCheckedIn } })
      return jsonResponse(makeBody(standardAccounts()))
    }
  })
  activeWorker = await mountWorker(main)
  assert.equal((await activeWorker.request('credits.get')).checkIn?.message, '今日尚未签到。自动签到已关闭')

  todayCheckedIn = true
  assert.equal((await activeWorker.request('credits.refresh')).checkIn?.message, '今日已签到')
  assert.ok(activeWorker.host.data().storage[CHECK_IN_STORAGE_KEY])

  now = new Date(2027, 0, 17, 12).getTime()
  todayCheckedIn = false
  assert.equal((await activeWorker.request('credits.get')).checkIn?.message, '今日尚未签到。自动签到已关闭')
  assert.equal(requests.filter((route) => route.endsWith('checkin-activity-status')).length, 3)
  assert.ok(!requests.some((route) => route.endsWith('daily-checkin')))
})

test('does not claim on rejected or unknown status and does not treat every 10001 as already signed', async () => {
  const statusReplies = [
    () => jsonResponse({ error: 'invalid_token' }, 401),
    () => jsonResponse({ code: 0, data: {} }),
    () => jsonResponse({ code: 0, data: { today_checked_in: false } }),
    () => jsonResponse({ code: 0, data: { today_checked_in: true } })
  ]
  let claims = 0
  const noon = new Date(2027, 0, 16, 12).getTime()
  main.__setTestDeps({
    now: () => noon,
    readAuthFile: async () => authJson(),
    fetchImpl: async (url) => {
      if (url.endsWith('checkin-activity-status')) return statusReplies.shift()!()
      if (url.endsWith('daily-checkin')) {
        claims++
        return jsonResponse({ code: 10001, msg: '企业账号不支持该操作' }, 400)
      }
      return jsonResponse(makeBody(standardAccounts()))
    }
  })
  const host = mockHost({
    settings: { autoDailyCheckIn: true },
    storage: { [CHECK_IN_SCHEDULE_KEY]: noon }
  })
  activeWorker = await mountWorker(main, { host })
  const initial = await activeWorker.request('credits.get')
  assert.ok(initial.checkIn?.message.includes('HTTP 401'))
  assert.ok(initial.data)
  assert.equal((await activeWorker.request('credits.refresh')).checkIn?.message, '签到状态无法确认')
  assert.equal(claims, 0)
  assert.equal((await activeWorker.request('credits.refresh')).checkIn?.tone, 'warning')
  assert.equal(host.data().storage[CHECK_IN_STORAGE_KEY], undefined)
  assert.equal((await activeWorker.request('credits.refresh')).checkIn?.message, '今日已签到')
  assert.equal(claims, 1)
})

test('rejects encrypted login files and keeps tokens away from unrecognized check-in endpoints', async () => {
  const credentials = JSON.parse(authJson())
  credentials.auth.endpoint = 'https://www.codebuddy.cn@outside.example'
  const requests: string[] = []
  main.__setTestDeps({
    readAuthFile: async () => JSON.stringify(credentials),
    fetchImpl: async (url) => {
      requests.push(url)
      return jsonResponse(makeBody(standardAccounts()))
    }
  })
  activeWorker = await mountWorker(main, { host: mockHost({ settings: { autoDailyCheckIn: true } }) })
  const state = await activeWorker.request('credits.get')
  assert.equal(state.checkIn?.tone, 'warning')
  assert.deepEqual(requests, ['https://www.codebuddy.cn/v2/billing/meter/get-user-resource'])

  credentials.auth.accessToken = { $wbEncrypted: 1 }
  const encrypted = await activeWorker.request('credits.refresh')
  assert.ok(encrypted.error?.message.includes('加密凭据'))
  assert.equal(requests.length, 1)
})

test('parses multi-pack sum, expiry sorting and updates neutral status bar without leaking tokens', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  main.__setTestDeps({
    now: () => T_NOW,
    readAuthFile: async () => authJson(),
    fetchImpl: async (url, init) => {
      requests.push({ url, init })
      return jsonResponse(makeBody(standardAccounts()))
    }
  })

  const host = mockHost()
  const worker = await mountWorker(main, { host })
  activeWorker = worker

  const state = (await worker.request('credits.get')) as CreditsViewState
  assert.equal(state.error, null)
  assert.ok(state.data)
  assert.equal(state.data.totalRemain, 7116.25)
  assert.equal(state.data.totalCapacity, 12000)
  assert.deepEqual(
    state.data.packs.map((p) => p.name),
    ['活动赠送包', '月度主包']
  )
  assert.equal(state.data.nextExpiryName, '活动赠送包')
  assert.equal(state.data.nextExpiryAt, T_NOW + 3 * DAY)

  assert.equal(requests.length, 2)
  const balance = requests.find((request) => request.url.endsWith('get-user-resource'))
  assert.equal(balance?.url, 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
  assert.equal(balance?.init?.method, 'POST')
  assert.deepEqual(JSON.parse(String(balance?.init?.body)), { PageNumber: 1, PageSize: 100 })
  const headers = balance?.init?.headers as Record<string, string>
  assert.equal(headers.Authorization, `Bearer ${SECRET_TOKEN}`)
  assert.equal(headers['X-User-Id'], 'test-uid-001')
  assert.equal(headers['X-Domain'], 'www.codebuddy.cn')
  assert.equal(headers['X-Product'], 'SaaS')
  assert.equal(headers['User-Agent'], 'CLI/2.192.0 CodeBuddy/2.192.0')

  const bar = lastStatusBar(worker.host)
  assert.equal(bar.text, 'CB 7,116')
  assert.equal(bar.tone, 'neutral')
  assert.ok(String(bar.tooltip).includes('积分测试员'))
  assert.ok(String(bar.tooltip).includes('7,116.25'))

  assert.ok(worker.posts.some((p) => p.event === 'credits.changed'))
  assert.ok(host.data().storage[CREDITS_STORAGE_KEY])
  assertNoSecretLeak({
    storage: host.data().storage,
    posts: worker.posts,
    logs: worker.logs,
    state,
    statusBarCalls: worker.host.callsOf('statusBar.update')
  })
  assert.deepEqual(worker.refusals, [])
})

test('switches status bar tone across low and critical thresholds and manual command refresh', async () => {
  let remain = 300
  main.__setTestDeps({
    now: () => T_NOW,
    readAuthFile: async () => authJson(),
    fetchImpl: async () =>
      jsonResponse(
        makeBody([
          {
            Status: 0,
            PackageName: '剩余包',
            CycleCapacityRemainPrecise: String(remain),
            CycleCapacitySizePrecise: '1000',
            DeductionEndTime: T_NOW + 5 * DAY
          }
        ])
      )
  })

  const worker = await mountWorker(main)
  activeWorker = worker
  const initial = (await worker.request('credits.get')) as CreditsViewState
  assert.equal(initial.data?.totalRemain, 300)
  assert.equal(lastStatusBar(worker.host).text, 'CB 300')
  assert.equal(lastStatusBar(worker.host).tone, 'warning')

  remain = 50
  const cmdResult = await worker.command('codebuddy-credits.refresh')
  assert.equal(cmdResult, 'CodeBuddy 剩余积分：50')
  assert.equal(lastStatusBar(worker.host).text, 'CB 50')
  assert.equal(lastStatusBar(worker.host).tone, 'danger')
  assert.deepEqual(worker.refusals, [])
})

test('supports authFilePath setting pointing to a temporary credential file (read-only)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-credits-test-'))
  const authPath = join(dir, 'auth.info')
  try {
    writeFileSync(authPath, authJson('www.codebuddy.cn'), 'utf8')
    const seenPaths: string[] = []
    main.__setTestDeps({
      now: () => T_NOW,
      readAuthFile: async (path) => {
        seenPaths.push(path)
        return readFile(path, 'utf8')
      },
      fetchImpl: async () => jsonResponse(makeBody(standardAccounts()))
    })
    const host = mockHost({ settings: { authFilePath: authPath } })
    const worker = await mountWorker(main, { host })
    activeWorker = worker

    const state = (await worker.request('credits.get')) as CreditsViewState
    assert.equal(state.data?.totalRemain, 7116.25)
    assert.deepEqual(seenPaths, [authPath])
    assert.deepEqual(worker.refusals, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('degrades to CB 未登录 when auth file is missing and keeps cached data when present', async () => {
  const cached: CreditsData = {
    nickname: '缓存账号',
    totalRemain: 888,
    totalCapacity: 1000,
    usedRatio: 0.112,
    packs: [{ key: 'p1', name: '缓存资源包', remain: 888, total: 1000, expireAt: T_NOW + DAY, cycleEndTime: null }],
    packCount: 1,
    totalCount: 1,
    nextExpiryAt: T_NOW + DAY,
    nextExpiryName: '缓存资源包',
    nextExpiryCycleEndTime: null,
    updatedAt: T_NOW - 60_000
  }

  main.__setTestDeps({
    now: () => T_NOW,
    readAuthFile: async () => {
      throw new Error('ENOENT')
    },
    fetchImpl: async () => {
      throw new Error('fetch should not be called without credentials')
    }
  })

  const worker = await mountWorker(main, {
    host: mockHost({ storage: { [CREDITS_STORAGE_KEY]: cached } })
  })
  activeWorker = worker

  const state = (await worker.request('credits.get')) as CreditsViewState
  assert.equal(state.error?.kind, 'not_signed_in')
  assert.equal(state.data?.totalRemain, 888, 'cached data must be preserved')
  assert.equal(lastStatusBar(worker.host).text, 'CB 未登录')
  assert.equal(lastStatusBar(worker.host).tone, 'warning')
  assertNoSecretLeak({ storage: worker.host.data().storage, posts: worker.posts, logs: worker.logs })
  assert.deepEqual(worker.refusals, [])
})

test('degrades to CB 需重登 on HTTP 401 without refreshing token', async () => {
  let hitCount = 0
  main.__setTestDeps({
    now: () => T_NOW,
    readAuthFile: async () => authJson(),
    fetchImpl: async (url) => {
      hitCount++
      assert.ok(!url.includes('refresh'), 'must never call token refresh endpoint')
      return new Response('Unauthorized', { status: 401 })
    }
  })

  const worker = await mountWorker(main)
  activeWorker = worker
  const state = (await worker.request('credits.get')) as CreditsViewState
  assert.equal(state.error?.kind, 'auth_expired')
  assert.equal(lastStatusBar(worker.host).text, 'CB 需重登')
  assert.equal(lastStatusBar(worker.host).tone, 'danger')
  assert.equal(hitCount, 2)
  assertNoSecretLeak({ storage: worker.host.data().storage, posts: worker.posts, logs: worker.logs, state })
  assert.deepEqual(worker.refusals, [])
})

test('handles network error after a successful fetch and retains last good data', async () => {
  let offline = false
  main.__setTestDeps({
    now: () => T_NOW,
    readAuthFile: async () => authJson(),
    fetchImpl: async () => {
      if (offline) throw new Error('ECONNRESET')
      return jsonResponse(makeBody(standardAccounts()))
    }
  })

  const worker = await mountWorker(main)
  activeWorker = worker
  const okState = (await worker.request('credits.get')) as CreditsViewState
  assert.equal(okState.data?.totalRemain, 7116.25)

  offline = true
  const failState = (await worker.request('credits.refresh')) as CreditsViewState
  assert.equal(failState.error?.kind, 'network_error')
  assert.equal(failState.data?.totalRemain, 7116.25)
  assert.equal(lastStatusBar(worker.host).tone, 'warning')
  assert.equal(lastStatusBar(worker.host).text, 'CB 网络异常')
  assertNoSecretLeak({ storage: worker.host.data().storage, posts: worker.posts, logs: worker.logs })
  assert.deepEqual(worker.refusals, [])
})

test('agent.status.changed respects 120s cooldown, agent kind and autoRefreshOnAgentIdle setting', async () => {
  let fakeNow = T_NOW
  let calls = 0
  main.__setTestDeps({
    now: () => fakeNow,
    readAuthFile: async () => authJson(),
    fetchImpl: async (url) => {
      if (url.endsWith('get-user-resource')) calls++
      return jsonResponse(makeBody(standardAccounts()))
    }
  })

  const worker = await mountWorker(main, {
    host: mockHost({ settings: { autoRefreshOnAgentIdle: true } })
  })
  activeWorker = worker
  await worker.request('credits.get')
  assert.equal(calls, 1)

  // 30s 内 codebuddy idle 不重复请求
  fakeNow = T_NOW + 30_000
  await main.__fireAgentStatusForTest({ agent: 'codebuddy', state: 'idle' })
  assert.equal(calls, 1)

  // 超过 120s 但非 codebuddy agent 不触发
  fakeNow = T_NOW + 200_000
  await main.__fireAgentStatusForTest({ agent: 'claude', state: 'idle' })
  assert.equal(calls, 1)

  // codebuddy 非 idle 不触发（含通过 Orca 正式事件通道发送的 working 事件）
  await main.__fireAgentStatusForTest({ agent: 'codebuddy', state: 'working' })
  await worker.emit('agent.status.changed', {
    workspaceId: null,
    paneKey: 'pane-1',
    state: 'working',
    receivedAt: fakeNow
  })
  assert.equal(calls, 1)

  // 恰好达到 120 秒冷却：允许刷新一次
  fakeNow = T_NOW + 120_000
  await main.__fireAgentStatusForTest({ agent: 'codebuddy', state: 'idle' })
  assert.equal(calls, 2)

  await worker.deactivate()
  activeWorker = undefined

  // autoRefreshOnAgentIdle = false 时超过冷却也不刷新
  main.__setTestDeps({
    now: () => fakeNow + 500_000,
    readAuthFile: async () => authJson(),
    fetchImpl: async (url) => {
      if (url.endsWith('get-user-resource')) calls++
      return jsonResponse(makeBody(standardAccounts()))
    }
  })
  const worker2 = await mountWorker(main, {
    host: mockHost({ settings: { autoRefreshOnAgentIdle: false } })
  })
  activeWorker = worker2
  await worker2.request('credits.get')
  assert.equal(calls, 3)
  await main.__fireAgentStatusForTest({ agent: 'codebuddy', state: 'idle' })
  assert.equal(calls, 3)
  assert.deepEqual(worker2.refusals, [])
})

test('single-flight deduplicates concurrent manual refreshes', async () => {
  let calls = 0
  let gate: Promise<void> = Promise.resolve()

  main.__setTestDeps({
    now: () => T_NOW,
    readAuthFile: async () => authJson(),
    fetchImpl: async () => {
      calls++
      await gate
      return jsonResponse(makeBody(standardAccounts()))
    }
  })

  const worker = await mountWorker(main)
  activeWorker = worker
  await worker.request('credits.get')
  assert.equal(calls, 2)

  let releaseNext!: () => void
  gate = new Promise<void>((resolve) => {
    releaseNext = resolve
  })

  const p1 = worker.request('credits.refresh')
  const p2 = worker.request('credits.refresh')
  const p3 = worker.command('codebuddy-credits.refresh')
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(calls, 3, 'concurrent refreshes must share one in-flight status request')
  releaseNext()
  await Promise.all([p1, p2, p3])
  assert.equal(calls, 4)
  assert.deepEqual(worker.refusals, [])
})
