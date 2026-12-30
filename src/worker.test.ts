import { readFile } from 'node:fs/promises'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { CREDITS_STORAGE_KEY, type CreditsData, type CreditsViewState } from './protocol'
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

  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
  assert.equal(requests[0].init?.method, 'POST')
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), { PageNumber: 1, PageSize: 100 })
  const headers = requests[0].init?.headers as Record<string, string>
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
  assert.equal(hitCount, 1)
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
    fetchImpl: async () => {
      calls++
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
    fetchImpl: async () => {
      calls++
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
  let releaseNext: (() => void) | null = null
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
  assert.equal(calls, 1)

  gate = new Promise<void>((resolve) => {
    releaseNext = resolve
  })

  const p1 = worker.request('credits.refresh')
  const p2 = worker.request('credits.refresh')
  const p3 = worker.command('codebuddy-credits.refresh')
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(calls, 2, 'concurrent refreshes must share one in-flight fetch')
  releaseNext?.()
  await Promise.all([p1, p2, p3])
  assert.equal(calls, 2)
  assert.deepEqual(worker.refusals, [])
})
