import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  KeyValue,
  Progress,
  RelativeTime,
  Row,
  Separator,
  Spinner,
  Stack,
  Table,
  Text,
  atom,
  plugin,
  read,
  set,
  type PanelContext,
  type TableColumn,
  type TableRow
} from 'orca'
import { formatCount, formatDateTime, formatPrecise } from './format'
import { DEFAULT_VIEW_STATE, type CreditsViewState } from './protocol'

const viewAtom = atom<CreditsViewState>('creditsView', DEFAULT_VIEW_STATE)
const localBusyAtom = atom<boolean>(false)
const localErrorAtom = atom<string | null>(null)

async function onRefreshPress(): Promise<void> {
  if (read(localBusyAtom)) return
  set(localBusyAtom, true)
  set(localErrorAtom, null)
  try {
    const next = await plugin.request('credits.refresh')
    set(viewAtom, next)
  } catch {
    set(localErrorAtom, '刷新请求未成功送达后台，请稍后重试')
  } finally {
    set(localBusyAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('credits.changed', (payload) => {
      set(viewAtom, payload)
      set(localErrorAtom, null)
    })
  )
  void plugin.request('credits.get').then(
    (state) => {
      set(viewAtom, state)
      set(localErrorAtom, null)
    },
    () => set(localErrorAtom, '暂时无法连接积分查询后台，请点击「立即刷新」重试')
  )
}

const PACK_COLUMNS: readonly TableColumn[] = [
  { key: 'name', label: '资源包名称', width: 'lg' },
  { key: 'quota', label: '剩余 / 总量', width: 'md', align: 'end' },
  { key: 'expire', label: '到期时间', width: 'md' }
]

export default function Panel() {
  const state = read(viewAtom)
  const localBusy = read(localBusyAtom)
  const localError = read(localErrorAtom)
  const refreshing = localBusy || state.refreshing
  const { data, error, thresholds, checkIn } = state
  const checkInMessage = checkIn?.message ?? (
    error?.kind === 'not_signed_in' || error?.kind === 'auth_expired'
      ? '登录 CodeBuddy 后可查询今日签到状态'
      : refreshing || (!data && !error && !localError)
        ? '正在查询今日签到状态…'
        : '今日签到状态未能确认，请点击「立即刷新」'
  )

  const usedPercent = data ? Math.round(data.usedRatio * 100) : 0
  const remainTone =
    data === null
      ? 'neutral'
      : data.totalRemain < thresholds.critical
        ? 'danger'
        : data.totalRemain < thresholds.low
          ? 'warning'
          : 'success'

  const rows: TableRow[] = data
    ? data.packs.map((p) => ({
        key: p.key,
        cells: {
          name: p.name,
          quota: `${formatPrecise(p.remain)} / ${formatCount(p.total)}`,
          expire: p.expireAt !== null ? formatDateTime(p.expireAt) : p.cycleEndTime ?? '长期有效'
        }
      }))
    : []

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>CodeBuddy 积分</Heading>
        <Button
          variant="outline"
          size="sm"
          icon="refresh"
          disabled={refreshing}
          tooltip="查询最新积分和签到状态"
          onPress={onRefreshPress}
        >
          {refreshing ? '刷新中…' : '立即刷新'}
        </Button>
      </Row>

      <Callout title="每日签到" tone={checkIn?.tone ?? (error || localError ? 'warning' : 'neutral')}>
        <Text>{checkInMessage}</Text>
      </Callout>

      {localError !== null ? (
        <Callout tone="danger" icon="error" title="连接异常">
          <Text>{localError}</Text>
        </Callout>
      ) : null}

      {error?.kind === 'not_signed_in' ? (
        data ? (
          <Callout tone="warning" icon="warning" title="未登录 CodeBuddy（以下为缓存数据）">
            <Text>{error.message}。下方保留上次成功查询结果，登录后点击「立即刷新」。</Text>
          </Callout>
        ) : (
          <EmptyState
            icon="warning"
            title="未登录 CodeBuddy"
            description={`${error.message}。请在本机登录 CodeBuddy（原生登录）后点击「立即刷新」，或在插件设置中检查凭证文件路径。`}
          />
        )
      ) : null}

      {error?.kind === 'auth_expired' ? (
        <Callout tone="danger" icon="error" title="登录已失效（401），需要重新登录">
          <Text>
            {error.message}
            {data ? '。下方仍展示上次成功缓存的数据，重新登录后点击「立即刷新」。' : '。插件不会自动刷新令牌，请手动登录后再试。'}
          </Text>
        </Callout>
      ) : null}

      {error && error.kind !== 'not_signed_in' && error.kind !== 'auth_expired' ? (
        <Callout tone="warning" icon="warning" title="积分更新失败">
          <Text>
            {error.message}
            {data ? '。下方仍展示上次成功缓存的数据，可稍后点击「立即刷新」重试。' : '。请点击「立即刷新」重试。'}
          </Text>
        </Callout>
      ) : null}

      {!data && !error ? (
        <Card title="正在加载">
          <Row gap="sm" align="center">
            <Spinner label="正在获取 CodeBuddy 积分" />
            <Text muted>正在读取凭证并查询剩余积分…</Text>
          </Row>
        </Card>
      ) : null}

      {data ? (
        <>
          <Card title="账号摘要" description={`当前账号：${data.nickname}`}>
            <Stack gap="sm">
              <Row justify="between" align="center">
                <Text muted>总剩余积分</Text>
                <Badge tone={remainTone}>{data.totalRemain < thresholds.critical ? '额度紧张' : data.totalRemain < thresholds.low ? '额度偏低' : '额度充足'}</Badge>
              </Row>
              <Heading level={1}>{formatCount(data.totalRemain)}</Heading>
              <Text muted size="sm">
                精确剩余 {formatPrecise(data.totalRemain)} · 有效总额度 {formatPrecise(data.totalCapacity)}
              </Text>
              <Progress label={`已用比例 ${usedPercent}%`} value={usedPercent} />
              <Separator />
              <KeyValue
                label="额度与到期"
                items={[
                  { label: '有效资源包数量', value: `${data.packCount} 个` },
                  { label: '已用比例', value: `${usedPercent}%` },
                  { label: '最近到期资源包', value: data.nextExpiryName ?? '无明确到期资源包' },
                  {
                    label: '最近到期时间',
                    value: data.nextExpiryAt !== null ? formatDateTime(data.nextExpiryAt) : '长期有效',
                    tone: data.nextExpiryAt !== null ? 'warning' : undefined
                  }
                ]}
              />
              {data.nextExpiryAt !== null ? (
                <Row gap="xs" align="center">
                  <Text muted size="xs">距离最近到期</Text>
                  <RelativeTime at={data.nextExpiryAt} muted />
                </Row>
              ) : null}
              <Row gap="xs" align="center">
                <Text muted size="xs">上次更新</Text>
                <RelativeTime at={data.updatedAt} muted />
              </Row>
            </Stack>
          </Card>

          <Card title={`资源包明细（${data.packCount} 个有效）`}>
            <Table
              label="资源包到期明细"
              columns={PACK_COLUMNS}
              rows={rows}
              emptyText="暂无未过期且剩余额度大于 0 的资源包"
            />
          </Card>
        </>
      ) : null}
    </Stack>
  )
}
