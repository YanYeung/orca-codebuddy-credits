import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { DEFAULT_VIEW_STATE, type CreditsData, type CreditsViewState } from './protocol'

let mounted: TestPanel | undefined

afterEach(async () => {
  await mounted?.unmount()
  mounted = undefined
})

function sampleData(totalRemain = 7116.25): CreditsData {
  return {
    nickname: '积分测试员',
    totalRemain,
    totalCapacity: 12000,
    usedRatio: 0.407,
    packs: [
      {
        key: 'pack-1',
        name: '活动赠送包',
        remain: 1116,
        total: 2000,
        expireAt: Date.now() + 3 * 86_400_000,
        cycleEndTime: '2027-01-01 00:00:00'
      },
      {
        key: 'pack-2',
        name: '月度主包',
        remain: 6000.25,
        total: 10000,
        expireAt: Date.now() + 30 * 86_400_000,
        cycleEndTime: null
      }
    ],
    packCount: 2,
    totalCount: 2,
    nextExpiryAt: Date.now() + 3 * 86_400_000,
    nextExpiryName: '活动赠送包',
    nextExpiryCycleEndTime: '2027-01-01 00:00:00',
    updatedAt: Date.now() - 5000
  }
}

function viewState(partial: Partial<CreditsViewState>): CreditsViewState {
  return { ...DEFAULT_VIEW_STATE, ...partial }
}

function treeText(view: TestPanel): string {
  return JSON.stringify(view.tree())
}

test('renders loading state with refreshing spinner and disabled button', async () => {
  const host = mockHost({
    requests: {
      'credits.get': () => viewState({ refreshing: true })
    }
  })
  const view = await mount(panel, { host })
  mounted = view

  assert.ok(view.find({ label: '正在获取 CodeBuddy 积分' }))
  assert.ok(view.find({ text: '刷新中…' })?.disabled)
  assert.ok(view.find({ text: '正在查询今日签到状态…' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('renders multi-pack summary and expiry table', async () => {
  const host = mockHost({
    requests: {
      'credits.get': () => viewState({ data: sampleData() })
    }
  })
  const view = await mount(panel, { host })
  mounted = view

  const text = treeText(view)
  assert.ok(text.includes('积分测试员'))
  assert.ok(text.includes('活动赠送包'))
  assert.ok(text.includes('月度主包'))
  assert.ok(text.includes('7,116'))
  assert.ok(text.includes('12,000'))
  assert.ok(view.find({ text: '立即刷新' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('clicking 立即刷新 requests fresh data and renders it', async () => {
  let refreshed = false
  let refreshCalls = 0
  const host = mockHost({
    requests: {
      'credits.get': () => viewState({
        data: sampleData(7116.25),
        checkIn: { tone: 'neutral', message: '今日尚未签到。自动签到已关闭' }
      }),
      'credits.refresh': () => {
        refreshCalls++
        refreshed = true
        return viewState({ data: sampleData(8000), checkIn: { tone: 'success', message: '今日已签到' } })
      }
    }
  })
  const view = await mount(panel, { host })
  mounted = view
  assert.ok(view.find({ text: '7,116' }))
  assert.ok(view.find({ text: '今日尚未签到。自动签到已关闭' }))

  await view.press({ text: '立即刷新' })
  assert.ok(refreshed)
  assert.equal(refreshCalls, 1)
  assert.ok(view.find({ text: '8,000' }))
  assert.ok(view.find({ text: '今日已签到' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('shows not-signed-in empty state and 401 auth-expired state while retaining cached data', async () => {
  const notSignedInHost = mockHost({
    requests: {
      'credits.get': () =>
        viewState({
          data: null,
          error: { kind: 'not_signed_in', message: '未找到本机 CodeBuddy 登录凭证文件，请先登录 CodeBuddy' }
        })
    }
  })
  const notSignedInView = await mount(panel, { host: notSignedInHost })
  assert.ok(notSignedInView.find({ label: '未登录 CodeBuddy' }) || notSignedInView.find({ text: /未登录 CodeBuddy/ }))
  assert.deepEqual(notSignedInView.errors, [])
  assert.deepEqual(notSignedInView.refusals, [])
  await notSignedInView.unmount()

  const authExpiredHost = mockHost({
    requests: {
      'credits.get': () =>
        viewState({
          data: sampleData(),
          error: { kind: 'auth_expired', message: '登录已过期（HTTP 401），请在 CodeBuddy 中执行 /login 重新登录' }
        })
    }
  })
  const authExpiredView = await mount(panel, { host: authExpiredHost })
  mounted = authExpiredView
  const text = treeText(authExpiredView)
  assert.ok(text.includes('401'))
  assert.ok(text.includes('/login'))
  assert.ok(text.includes('月度主包'), 'cached pack rows should remain visible under 401')
  assert.deepEqual(authExpiredView.errors, [])
  assert.deepEqual(authExpiredView.refusals, [])
})

test('applies worker push posts over plugin.on', async () => {
  const host = mockHost({
    requests: {
      'credits.get': () => viewState({ data: sampleData(600) })
    }
  })
  const view = await mount(panel, { host })
  mounted = view
  assert.ok(view.find({ text: '600' }))

  await view.post('credits.changed', viewState({ data: sampleData(9500) }))
  assert.ok(view.find({ text: '9,500' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
