import {
  Dialog,
  DialogContent,
  DialogTitle,
  Menu,
  MenuItem,
} from '@mui/material'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { selectNodeForGroup } from 'tauri-plugin-mihomo-api'

// 猫图打包进 App，不再从 caihongmao.org 远程加载：
// 该域名走 Cloudflare，未连 VPN 时在国内常被干扰，会导致界面 logo 变成裂图。
import CAT_LOGO from '@/assets/image/cat-logo.svg'
import NodePicker from '@/components/home/node-picker'
import { useAppVersion } from '@/hooks/use-app-version'
import { useCurrentProxy } from '@/hooks/use-current-proxy'
import { useProfiles } from '@/hooks/use-profiles'
import { useSystemProxyState } from '@/hooks/use-system-proxy-state'
import { useProxiesData } from '@/providers/app-data-context'
import {
  calcuProxies,
  openWebUrl,
  patchVergeConfig,
  updateProfile,
} from '@/services/cmds'
import {
  CONNECT_FAIL_TEXT,
  LOGIN_FAIL_TEXT,
  PLAN_LOAD_FAIL_TEXT,
  panelApiFetch,
  panelPageOrigin,
  resolvePanelPageUrl,
} from '@/services/panel-api'
import { ensurePanelSubscription } from '@/services/panel-subscription'
import { fetchCacheData } from '@/services/query-client'
import {
  REFRESH_FAIL_TEXT,
  createAutoRefreshGate,
  finishRouteRefresh,
  selectableNodeNames,
  updateOrHealProfile,
  type RefreshRoutesResult,
} from '@/services/refresh-routes'
import { flagFor } from '@/utils/node-flag'

const CAIHONGYUN_INIT_KEY = 'caihongyun_initialized'
const INITIAL_LOGGED_IN =
  typeof localStorage !== 'undefined' &&
  !!localStorage.getItem(CAIHONGYUN_INIT_KEY)

const activeWindowLabels = new Map<string, string>()

// 在应用内 WebView 窗口打开（不依赖系统默认浏览器；提权运行时外部打开会"找不到应用程序"）
const openWindow = async (
  url: string,
  label: string,
  title = '彩虹猫',
  replaceExisting = false,
): Promise<boolean> => {
  try {
    const prevLabel = activeWindowLabels.get(label) ?? label
    const existing = await WebviewWindow.getByLabel(prevLabel)
    if (existing) {
      if (!replaceExisting) {
        await existing.setFocus()
        return true
      }
      try {
        await existing.close()
      } catch {
        // 忽略关闭失败，改用新 label 避免阻塞
      }
    }
    const targetLabel = replaceExisting ? `${label}-${Date.now()}` : label
    activeWindowLabels.set(label, targetLabel)
    const win = new WebviewWindow(targetLabel, {
      url,
      title,
      width: 480,
      height: 800,
      center: true,
      resizable: true,
    })
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }
      // 防止 tauri://created 在监听注册前已触发导致按钮永久卡在"处理中…"
      const timer = setTimeout(() => done(resolve), 2500)
      void win
        .once('tauri://created', () => done(resolve))
        .catch(() => done(resolve))
      void win
        .once('tauri://error', (e) => done(() => reject(e)))
        .catch(() => {})
    })
    return true
  } catch {
    // 兜底：尝试系统浏览器
    try {
      await openWebUrl(url)
      return true
    } catch {
      return false
    }
  }
}

// 支付收银台优先用系统浏览器打开（避免内置 WebView2 触发第三方支付"环境检测中"卡顿或拦截跳转）；
// 仅在提权运行导致系统浏览器打不开时，回退到应用内 WebView 窗口。
const openPaymentUrl = async (
  url: string,
): Promise<'browser' | 'webview' | 'manual'> => {
  try {
    await openWebUrl(url)
    return 'browser'
  } catch {
    // 回退到应用内窗口
  }
  const ok = await openWindow(url, 'cashier', '支付', true)
  return ok ? 'webview' : 'manual'
}

const openPanel = (hashPath: string) => {
  const label = `panel-${hashPath.replace(/[^a-zA-Z]/g, '') || 'home'}`
  void resolvePanelPageUrl(hashPath).then((url) => openWindow(url, label))
}

const AUTH_KEY = 'caihongyun_auth'

// 登录/连接/刷新自愈共用:拿订阅链接 → 优先直连服务端域名导入 → 激活刚导入的配置。
// 返回 true=成功导入并激活。任一步失败向上抛,由调用方决定是否拦截。
async function ensureSubscription(auth: string): Promise<boolean> {
  return ensurePanelSubscription(auth)
}
const authHeaders = (): Record<string, string> => ({
  'Content-Type': 'application/json',
  Authorization: localStorage.getItem(AUTH_KEY) || '',
})

// 套餐周期 key -> 中文后缀（与后台 OrderSave 旧版字段一致）
const PERIODS: [string, string][] = [
  ['month_price', '/月'],
  ['quarter_price', '/季'],
  ['half_year_price', '/半年'],
  ['year_price', '/年'],
  ['two_year_price', '/2年'],
  ['three_year_price', '/3年'],
  ['onetime_price', '/不限时'],
]

type PlanItem = {
  id: number
  name: string
  price: number
  period: string
  label: string
  orig: number | null
  transferEnable: number
  deviceLimit: number | null
  content: string
}
type PayItem = { id: number; name: string }

// 支付通道单笔限额(分)：支付宝 ¥1-300，微信 ¥1-1000。超限的通道会返回"没有找到符合金额要求的支付通道"
const PAY_LIMITS: { match: string; max: number }[] = [
  { match: '支付宝', max: 30000 },
  { match: '微信', max: 100000 },
]
const payMax = (name: string): number => {
  for (const { match, max } of PAY_LIMITS) if (name.includes(match)) return max
  return Infinity
}

const yuan = (cents: number): string =>
  cents % 100 === 0 ? `¥${cents / 100}` : `¥${(cents / 100).toFixed(2)}`

const buildPlans = (data: unknown[]): PlanItem[] => {
  const out: PlanItem[] = []
  for (const raw of data || []) {
    const pl = raw as Record<string, unknown>
    for (const [key, label] of PERIODS) {
      const price = pl[key]
      if (price != null && Number(price) > 0) {
        const cents = Number(price)
        const transferEnable = Number(pl.transfer_enable ?? 0)
        const rawDev = pl.device_limit != null ? Number(pl.device_limit) : 0
        const rawContent = String(pl.content ?? '')
          .replace(/<[^>]+>/g, '')
          .trim()
        out.push({
          id: Number(pl.id),
          name: String(pl.name ?? '套餐'),
          price: cents,
          period: key,
          label,
          orig: key === 'onetime_price' && cents === 99900 ? 199900 : null,
          transferEnable: Number.isFinite(transferEnable) ? transferEnable : 0,
          deviceLimit: Number.isFinite(rawDev) && rawDev > 0 ? rawDev : null,
          content: rawContent,
        })
      }
    }
  }
  return out
}

const fmtGB = (bytes: number): string => {
  if (!bytes || bytes <= 0) return '0'
  return (bytes / 1024 / 1024 / 1024).toFixed(1)
}

// ---------- 登录弹窗 ----------
const LoginDialog = ({ onSuccess }: { onSuccess: () => void }) => {
  const appVersion = useAppVersion()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const { mutateProfiles } = useProfiles()

  const handleLogin = async () => {
    if (!email || !password) {
      setError('请输入邮箱和密码')
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await panelApiFetch(`/passport/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      const data = await res.json()
      if (!data.data?.auth_data) {
        setError(data.message || '登录失败，请检查账号密码')
        setLoading(false)
        return
      }
      // 保存 auth token，供原生购买页调用后台接口
      localStorage.setItem(AUTH_KEY, data.data.auth_data)
      // 拿订阅→多通道导入→激活(单域名被墙掐握手时自动换下一条)。
      // 过期/未开通用户订阅返回 403,或线路抖动导入失败——都不拦登录:
      // 仍算登录成功进首页,首页点"连接"时会自动重拉(与安卓一致)。
      try {
        await ensureSubscription(data.data.auth_data)
        await mutateProfiles()
      } catch {
        // 导入失败（套餐到期/线路抖动）：不报错，进首页；点连接会自动重拉
      }
      // 不自动连接：登录后停留在断开状态，由用户手动点"连接"
      localStorage.setItem(CAIHONGYUN_INIT_KEY, '1')
      localStorage.setItem('caihongyun_email', email)
      onSuccess()
    } catch {
      setError(LOGIN_FAIL_TEXT)
    } finally {
      setLoading(false)
    }
  }

  const inputStyle: React.CSSProperties = {
    padding: '12px 16px',
    borderRadius: 10,
    border: '1px solid rgba(255,255,255,0.15)',
    background: 'rgba(255,255,255,0.08)',
    color: '#fff',
    fontSize: 15,
    outline: 'none',
    width: '100%',
    boxSizing: 'border-box',
  }

  return (
    <Dialog
      open
      maxWidth="xs"
      fullWidth
      sx={{
        '& .MuiPaper-root': {
          borderRadius: 3,
          background: 'linear-gradient(135deg, #1a1a2e 0%, #16213e 100%)',
        },
      }}
    >
      <DialogContent sx={{ p: 4 }}>
        <div style={{ textAlign: 'center', marginBottom: 24 }}>
          <img
            src={CAT_LOGO}
            width={72}
            height={72}
            alt="彩虹猫"
            style={{ objectFit: 'contain' }}
          />
          <div
            style={{
              color: '#fff',
              fontSize: 22,
              fontWeight: 700,
              marginTop: 8,
            }}
          >
            彩虹猫
          </div>
          <div
            style={{
              color: 'rgba(255,255,255,0.62)',
              fontSize: 12,
              marginTop: 4,
              letterSpacing: 0.4,
              textAlign: 'center',
            }}
          >
            {appVersion}
          </div>
          <div
            style={{
              color: 'rgba(255,255,255,0.5)',
              fontSize: 13,
              marginTop: 4,
            }}
          >
            安全自由，专属 LGBT 社群
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input
            type="email"
            placeholder="邮箱"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleLogin()}
            style={inputStyle}
          />
          <input
            type="password"
            placeholder="密码"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleLogin()}
            style={inputStyle}
          />
          {error && (
            <div
              style={{ color: '#ff6b6b', fontSize: 13, textAlign: 'center' }}
            >
              {error}
            </div>
          )}
          <button
            onClick={handleLogin}
            disabled={loading}
            style={{
              padding: '13px',
              borderRadius: 10,
              border: 'none',
              background: loading
                ? 'rgba(255,255,255,0.2)'
                : 'linear-gradient(135deg, #e040fb, #7c4dff)',
              color: '#fff',
              fontSize: 16,
              fontWeight: 700,
              cursor: loading ? 'not-allowed' : 'pointer',
              marginTop: 4,
            }}
          >
            {loading ? '连接中...' : '登录并连接'}
          </button>
          <div
            style={{
              textAlign: 'center',
              marginTop: 8,
              display: 'flex',
              justifyContent: 'space-between',
              padding: '0 4px',
            }}
          >
            <span
              onClick={() => void openPanel('#/register')}
              style={{
                color: '#b388ff',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              ✨ 免费注册
            </span>
            <span
              onClick={() => void openPanel('#/forget')}
              style={{
                color: 'rgba(255,255,255,0.4)',
                fontSize: 13,
                cursor: 'pointer',
              }}
            >
              忘记密码
            </span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ---------- 原生购买页 ----------
const PurchaseDialog = ({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) => {
  const [plans, setPlans] = useState<PlanItem[]>([])
  const [payments, setPayments] = useState<PayItem[]>([])
  const [selected, setSelected] = useState<PlanItem | null>(null)
  const [payId, setPayId] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [buying, setBuying] = useState(false)
  const [planTab, setPlanTab] = useState<'all' | 'recurring' | 'onetime'>('all')
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  const [payUrl, setPayUrl] = useState('')
  const [copiedPayUrl, setCopiedPayUrl] = useState(false)
  const [noAuth, setNoAuth] = useState(false)
  const loadSeqRef = useRef(0)

  const hasOnetime = useMemo(
    () => plans.some((p) => p.period === 'onetime_price'),
    [plans],
  )
  const hasRecurring = useMemo(
    () => plans.some((p) => p.period !== 'onetime_price'),
    [plans],
  )
  const visiblePlans = useMemo(() => {
    if (planTab === 'onetime')
      return plans.filter((p) => p.period === 'onetime_price')
    if (planTab === 'recurring')
      return plans.filter((p) => p.period !== 'onetime_price')
    return plans
  }, [plans, planTab])

  // 按所选套餐金额过滤支付方式(支付宝≤¥300 / 微信≤¥1000)；若全部超限则兜底显示全部
  const availablePays = useMemo(() => {
    if (!selected) return payments
    const ok = payments.filter((p) => selected.price <= payMax(p.name))
    return ok.length > 0 ? ok : payments
  }, [payments, selected])

  // 所选支付方式若被过滤掉，用第一个仍可用的，不必在 effect 里再写一次状态
  const activePayId =
    payId != null && availablePays.some((p) => p.id === payId)
      ? payId
      : (availablePays[0]?.id ?? null)

  const loadPlans = useCallback(async (seq: number) => {
    const stale = () => loadSeqRef.current !== seq
    setError('')
    setDone('')
    setPayUrl('')
    setCopiedPayUrl(false)
    setLoadError('')
    const token = localStorage.getItem(AUTH_KEY)
    if (!token) {
      if (!stale()) setNoAuth(true)
      return
    }
    if (stale()) return
    setNoAuth(false)
    setLoading(true)
    try {
      const pr = await panelApiFetch(`/user/plan/fetch`, {
        headers: authHeaders(),
      })
      const pj = await pr.json()
      if (stale()) return
      const rawPlans = Array.isArray(pj?.data) ? pj.data : []
      const list = buildPlans(rawPlans)
      if (list.length === 0) {
        const message = typeof pj?.message === 'string' ? pj.message : ''
        if (!pr.ok || message) {
          setPlans([])
          setSelected(null)
          setPayments([])
          setLoadError(PLAN_LOAD_FAIL_TEXT)
          return
        }
      }
      setPlans(list)
      setSelected(
        list.find((p) => p.period === 'year_price') ||
          list.find((p) => p.period === 'onetime_price') ||
          list[0] ||
          null,
      )
      setLoadError('')
      const mr = await panelApiFetch(`/user/order/getPaymentMethod`, {
        headers: authHeaders(),
      })
      const mj = await mr.json()
      if (stale()) return
      const pays: PayItem[] = (mj.data || []).map(
        (o: Record<string, unknown>) => ({
          id: Number(o.id),
          name: String(o.name || '支付'),
        }),
      )
      setPayments(pays)
      setPayId(pays[0]?.id ?? null)
    } catch {
      if (!stale()) {
        setPlans([])
        setSelected(null)
        setPayments([])
        setLoadError(PLAN_LOAD_FAIL_TEXT)
      }
    } finally {
      if (!stale()) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const seq = ++loadSeqRef.current
    void loadPlans(seq)
    return () => {
      loadSeqRef.current += 1
    }
  }, [open, loadPlans])

  const retryPlans = () => {
    const seq = ++loadSeqRef.current
    void loadPlans(seq)
  }

  const cancelPending = async () => {
    try {
      const r = await panelApiFetch(`/user/order/fetch`, {
        headers: authHeaders(),
      })
      const j = await r.json()
      for (const o of j.data || []) {
        if (o.status === 0) {
          await panelApiFetch(`/user/order/cancel`, {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ trade_no: o.trade_no }),
          })
        }
      }
    } catch {
      // 忽略
    }
  }

  const onBuy = async () => {
    if (!selected || activePayId == null || buying) return
    setBuying(true)
    setError('')
    setDone('')
    setPayUrl('')
    setCopiedPayUrl(false)
    try {
      const saveBody = JSON.stringify({
        plan_id: selected.id,
        period: selected.period,
      })
      let res = await panelApiFetch(`/user/order/save`, {
        method: 'POST',
        headers: authHeaders(),
        body: saveBody,
      })
      let sj = await res.json()
      if (!res.ok) {
        const msg = String(sj.message || '')
        if (/未付|开通中|pending|unpaid/i.test(msg)) {
          await cancelPending()
          res = await panelApiFetch(`/user/order/save`, {
            method: 'POST',
            headers: authHeaders(),
            body: saveBody,
          })
          sj = await res.json()
        }
      }
      if (!res.ok) {
        setError(sj.message || '下单失败')
        return
      }
      const tradeNo = String(sj.data ?? '')
      if (!tradeNo) {
        setError('下单失败')
        return
      }
      const co = await panelApiFetch(`/user/order/checkout`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ trade_no: tradeNo, method: activePayId }),
      })
      const cj = await co.json()
      if (!co.ok) {
        setError(cj.message || '支付发起失败')
        return
      }
      if (cj.type === -1) {
        setDone('开通成功！可关闭本页')
        return
      }
      const nextPayUrl = cj.data ? String(cj.data) : ''
      if (!nextPayUrl || nextPayUrl === 'true') {
        setError('支付发起失败')
        return
      }
      setPayUrl(nextPayUrl)
      const mode = await openPaymentUrl(nextPayUrl)
      if (mode === 'browser') {
        setDone('已在浏览器打开支付页；如提示“环境检测中”请等 3–5 秒，付款后自动到账')
      } else if (mode === 'webview') {
        setDone('已打开支付窗口；如无法出码，请点下方按钮用浏览器打开或复制链接')
      } else {
        setDone('支付链接已生成，请点击下方按钮打开或复制链接到浏览器付款')
      }
    } catch {
      setError('发起支付失败，请先点「断开」再重试；如仍卡住请稍后再试')
    } finally {
      setBuying(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="xs"
      fullWidth
      sx={{
        '& .MuiPaper-root': {
          borderRadius: 3,
          background: 'linear-gradient(135deg,#1a1a2e,#16213e)',
          color: '#fff',
        },
      }}
    >
      <DialogTitle sx={{ fontWeight: 800 }}>💎 购买 / 升级套餐</DialogTitle>
      <DialogContent sx={{ pb: 3 }}>
        {noAuth ? (
          <div style={{ textAlign: 'center', padding: '16px 4px' }}>
            <div
              style={{
                color: 'rgba(255,255,255,0.85)',
                fontSize: 14,
                lineHeight: 1.8,
              }}
            >
              旧版本升级需要重新登录一次。
              <br />
              请从右上角菜单「退出登录」后重新登录，再来购买。
            </div>
          </div>
        ) : loading ? (
          <div
            style={{
              textAlign: 'center',
              color: 'rgba(255,255,255,0.6)',
              padding: 24,
            }}
          >
            加载套餐中…
          </div>
        ) : loadError ? (
          <div style={{ textAlign: 'center', padding: '8px 4px 4px' }}>
            <div
              style={{
                color: '#ff6b6b',
                fontSize: 13,
                lineHeight: 1.7,
                whiteSpace: 'pre-wrap',
              }}
            >
              {loadError}
            </div>
            <button
              type="button"
              onClick={retryPlans}
              style={{
                marginTop: 14,
                padding: '10px 22px',
                borderRadius: 10,
                border: '1px solid rgba(255,255,255,0.2)',
                background: 'rgba(255,255,255,0.08)',
                color: '#fff',
                fontSize: 14,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              重试
            </button>
          </div>
        ) : (
          <>
            {hasOnetime && hasRecurring && (
              <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
                {(
                  [
                    ['all', '全部套餐'],
                    ['recurring', '按周期'],
                    ['onetime', '不限时流量'],
                  ] as const
                ).map(([key, text]) => {
                  const activeTab = planTab === key
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setPlanTab(key)
                        const nextList =
                          key === 'onetime'
                            ? plans.filter((x) => x.period === 'onetime_price')
                            : key === 'recurring'
                              ? plans.filter(
                                  (x) => x.period !== 'onetime_price',
                                )
                              : plans
                        if (
                          nextList.length > 0 &&
                          (!selected ||
                            !nextList.some(
                              (x) =>
                                x.id === selected.id &&
                                x.period === selected.period,
                            ))
                        ) {
                          setSelected(nextList[0])
                        }
                      }}
                      style={{
                        flex: 1,
                        padding: '7px 0',
                        borderRadius: 999,
                        border: activeTab
                          ? '1px solid #e040fb'
                          : '1px solid rgba(255,255,255,0.14)',
                        background: activeTab
                          ? 'linear-gradient(135deg,#e040fb,#7c4dff)'
                          : 'rgba(255,255,255,0.05)',
                        color: '#fff',
                        fontSize: 12.5,
                        fontWeight: activeTab ? 700 : 500,
                        cursor: 'pointer',
                      }}
                    >
                      {text}
                    </button>
                  )
                })}
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {visiblePlans.map((p) => {
                const active =
                  selected?.period === p.period && selected?.id === p.id
                const isOnetime = p.period === 'onetime_price'
                const metaParts: string[] = []
                if (p.transferEnable > 0) {
                  metaParts.push(
                    isOnetime
                      ? `⏰ 不限时 ${p.transferEnable}GB`
                      : `📦 每月 ${p.transferEnable}GB`,
                  )
                }
                metaParts.push(
                  p.deviceLimit
                    ? `📱 限 ${p.deviceLimit} 台设备`
                    : '📱 不限设备',
                )
                return (
                  <div
                    key={`${p.id}-${p.period}`}
                    onClick={() => {
                      setSelected(p)
                      setPayUrl('')
                      setDone('')
                      setError('')
                    }}
                    style={{
                      border: active
                        ? '1.5px solid #e040fb'
                        : '1px solid rgba(255,255,255,0.12)',
                      background: active
                        ? 'rgba(224,64,251,0.12)'
                        : 'rgba(255,255,255,0.04)',
                      borderRadius: 14,
                      padding: '13px 16px',
                      cursor: 'pointer',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <div style={{ fontSize: 15, fontWeight: 700 }}>
                        {p.name}
                        <span
                          style={{
                            color: 'rgba(255,255,255,0.55)',
                            fontWeight: 400,
                            fontSize: 13,
                            marginLeft: 4,
                          }}
                        >
                          {p.label}
                        </span>
                      </div>
                      <div style={{ textAlign: 'right', flexShrink: 0 }}>
                        <span style={{ fontSize: 19, fontWeight: 800 }}>
                          {yuan(p.price)}
                        </span>
                        {p.orig && (
                          <span
                            style={{
                              marginLeft: 6,
                              color: 'rgba(255,255,255,0.4)',
                              textDecoration: 'line-through',
                              fontSize: 13,
                            }}
                          >
                            {yuan(p.orig)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: 'rgba(255,255,255,0.72)',
                        marginTop: 5,
                      }}
                    >
                      {metaParts.join(' · ')}
                    </div>
                    {active && p.content && (
                      <div
                        style={{
                          marginTop: 8,
                          paddingTop: 8,
                          borderTop: '1px solid rgba(255,255,255,0.1)',
                          fontSize: 12,
                          lineHeight: 1.7,
                          color: 'rgba(255,255,255,0.82)',
                          whiteSpace: 'pre-line',
                        }}
                      >
                        {p.content}
                      </div>
                    )}
                  </div>
                )
              })}
              {visiblePlans.length === 0 && (
                <div
                  style={{
                    color: 'rgba(255,255,255,0.5)',
                    textAlign: 'center',
                    padding: 16,
                  }}
                >
                  暂无可购买套餐
                </div>
              )}
            </div>
            {availablePays.length > 1 && (
              <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
                {availablePays.map((pay) => {
                  const on = activePayId === pay.id
                  return (
                    <div
                      key={pay.id}
                      onClick={() => {
                        setPayId(pay.id)
                        setPayUrl('')
                        setDone('')
                        setError('')
                      }}
                      style={{
                        flex: 1,
                        textAlign: 'center',
                        padding: '10px 0',
                        borderRadius: 10,
                        cursor: 'pointer',
                        fontSize: 14,
                        fontWeight: 600,
                        border: on
                          ? '1.5px solid #7c4dff'
                          : '1px solid rgba(255,255,255,0.12)',
                        background: on
                          ? 'rgba(124,77,255,0.15)'
                          : 'transparent',
                      }}
                    >
                      {pay.name}
                    </div>
                  )
                })}
              </div>
            )}
            {error && (
              <div
                style={{
                  color: '#ff6b6b',
                  fontSize: 13,
                  textAlign: 'center',
                  marginTop: 12,
                }}
              >
                {error}
              </div>
            )}
            {done && (
              <div
                style={{
                  color: '#7CFFB2',
                  fontSize: 13,
                  textAlign: 'center',
                  marginTop: 12,
                  lineHeight: 1.6,
                }}
              >
                {done}
              </div>
            )}
            {payUrl && (
              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  marginTop: 10,
                }}
              >
                <button
                  type="button"
                  onClick={() => void openPaymentUrl(payUrl)}
                  style={{
                    flex: 1,
                    padding: '9px 10px',
                    borderRadius: 10,
                    border: '1px solid rgba(124,255,178,0.45)',
                    background: 'rgba(124,255,178,0.12)',
                    color: '#7CFFB2',
                    fontSize: 13,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  打开支付页面
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void writeText(payUrl)
                      .then(() => {
                        setCopiedPayUrl(true)
                        setTimeout(() => setCopiedPayUrl(false), 3000)
                      })
                      .catch(() => {})
                  }}
                  style={{
                    flex: 1,
                    padding: '9px 10px',
                    borderRadius: 10,
                    border: '1px solid rgba(255,255,255,0.2)',
                    background: 'rgba(255,255,255,0.08)',
                    color: '#fff',
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {copiedPayUrl ? '已复制链接' : '复制支付链接'}
                </button>
              </div>
            )}
            <button
              onClick={() => void onBuy()}
              disabled={buying || !selected}
              style={{
                width: '100%',
                marginTop: 16,
                padding: 14,
                borderRadius: 12,
                border: 'none',
                background: buying
                  ? 'rgba(255,255,255,0.2)'
                  : 'linear-gradient(135deg,#e040fb,#7c4dff)',
                color: '#fff',
                fontSize: 16,
                fontWeight: 800,
                cursor: buying ? 'wait' : 'pointer',
              }}
            >
              {buying
                ? '处理中…'
                : selected
                  ? `立即开通 · ${yuan(selected.price)} ${selected.label}`
                  : '请选择套餐'}
            </button>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

// ---------- 邀请注册（推广返利） ----------
const InviteDialog = ({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) => {
  const [code, setCode] = useState('')
  const [invited, setInvited] = useState(0)
  const [rate, setRate] = useState(0)
  const [commission, setCommission] = useState(0)
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const [noAuth, setNoAuth] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void (async () => {
      setCopied(false)
      const token = localStorage.getItem(AUTH_KEY)
      if (!token) {
        if (!cancelled) setNoAuth(true)
        return
      }
      if (cancelled) return
      setNoAuth(false)
      setLoading(true)
      try {
        const load = async () => {
          const r = await panelApiFetch(`/user/invite/fetch`, {
            headers: authHeaders(),
          })
          return r.json()
        }
        let j = await load()
        let codes = j.data?.codes || []
        if (codes.length === 0) {
          // 没有邀请码则先生成一个
          await panelApiFetch(`/user/invite/save`, { headers: authHeaders() })
          j = await load()
          codes = j.data?.codes || []
        }
        if (cancelled) return
        setCode(codes[0]?.code || '')
        const stat = j.data?.stat || []
        setInvited(Number(stat[0] || 0))
        setRate(Number(stat[3] || 0))
        setCommission(Number(stat[4] || 0))
      } catch {
        // 忽略
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open])

  const link = code ? `${panelPageOrigin()}/#/register?code=${code}` : ''

  const copy = async () => {
    if (!link) return
    try {
      await writeText(link)
    } catch {
      try {
        await navigator.clipboard.writeText(link)
      } catch {
        // 忽略
      }
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="xs"
      fullWidth
      sx={{
        '& .MuiPaper-root': {
          borderRadius: 3,
          background: 'linear-gradient(135deg,#1a1a2e,#16213e)',
          color: '#fff',
        },
      }}
    >
      <DialogTitle sx={{ fontWeight: 800 }}>🎁 邀请好友 · 赚返利</DialogTitle>
      <DialogContent sx={{ pb: 3 }}>
        {noAuth ? (
          <div
            style={{
              textAlign: 'center',
              padding: '16px 4px',
              color: 'rgba(255,255,255,0.85)',
              fontSize: 14,
              lineHeight: 1.8,
            }}
          >
            旧版本升级需要重新登录一次。
            <br />
            请从右上角菜单「退出登录」后重新登录，再来邀请。
          </div>
        ) : loading ? (
          <div
            style={{
              textAlign: 'center',
              color: 'rgba(255,255,255,0.6)',
              padding: 24,
            }}
          >
            加载中…
          </div>
        ) : (
          <>
            {/* 数据 */}
            <div style={{ display: 'flex', gap: 10, marginBottom: 16 }}>
              {[
                { label: '已邀请', value: `${invited} 人` },
                { label: '返利比例', value: `${rate}%` },
                {
                  label: '可用佣金',
                  value: `¥${(commission / 100).toFixed(2)}`,
                },
              ].map((s) => (
                <div
                  key={s.label}
                  style={{
                    flex: 1,
                    textAlign: 'center',
                    background: 'rgba(255,255,255,0.05)',
                    border: '1px solid rgba(255,255,255,0.08)',
                    borderRadius: 12,
                    padding: '12px 4px',
                  }}
                >
                  <div
                    style={{ fontSize: 17, fontWeight: 800, color: '#e0b3ff' }}
                  >
                    {s.value}
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: 'rgba(255,255,255,0.55)',
                      marginTop: 4,
                    }}
                  >
                    {s.label}
                  </div>
                </div>
              ))}
            </div>

            <div
              style={{
                fontSize: 13,
                color: 'rgba(255,255,255,0.6)',
                marginBottom: 8,
              }}
            >
              你的专属邀请链接：
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                background: 'rgba(255,255,255,0.07)',
                border: '1px solid rgba(255,255,255,0.12)',
                borderRadius: 12,
                padding: '10px 12px',
              }}
            >
              <span
                style={{
                  flex: 1,
                  fontSize: 13,
                  color: '#fff',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {link || '生成中…'}
              </span>
              <button
                onClick={copy}
                disabled={!link}
                style={{
                  border: 'none',
                  borderRadius: 9,
                  padding: '8px 14px',
                  fontSize: 13,
                  fontWeight: 700,
                  color: '#fff',
                  background: copied
                    ? '#2fbf71'
                    : 'linear-gradient(135deg,#e040fb,#7c4dff)',
                  cursor: link ? 'pointer' : 'not-allowed',
                  whiteSpace: 'nowrap',
                }}
              >
                {copied ? '已复制' : '复制'}
              </button>
            </div>

            <div
              style={{
                fontSize: 12.5,
                color: 'rgba(255,255,255,0.5)',
                marginTop: 14,
                lineHeight: 1.7,
              }}
            >
              把链接发给好友，好友通过它注册并购买，你可获得 {rate || 10}%
              返利，佣金可提现或抵扣续费。
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

// ---------- 主页（一键连接） ----------
const HomePage = () => {
  const appVersion = useAppVersion()
  const [loggedIn, setLoggedIn] = useState(INITIAL_LOGGED_IN)
  const { current, mutateProfiles } = useProfiles()
  const { indicator, configState, toggleSystemProxy } = useSystemProxyState()
  const { proxies } = useProxiesData()
  const { currentProxy, primaryGroupName, refreshProxy } = useCurrentProxy()

  const [busy, setBusy] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [purchaseOpen, setPurchaseOpen] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [menuAnchor, setMenuAnchor] = useState<null | HTMLElement>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [connectHint, setConnectHint] = useState('')

  const connected = configState
  const realConnected = indicator

  // 当前代理组 & 节点列表
  const group = useMemo(() => {
    if (!proxies || !primaryGroupName) return null
    if (primaryGroupName === 'GLOBAL') return proxies.global
    return (
      proxies.groups?.find(
        (g: { name?: string }) => g.name === primaryGroupName,
      ) ?? proxies.global
    )
  }, [proxies, primaryGroupName])

  const nodes = useMemo(
    () => selectableNodeNames((group as { all?: unknown[] } | null)?.all),
    [group],
  )

  const currentNode =
    currentProxy?.name || (group as { now?: string })?.now || ''

  // 订阅流量
  const extra = current?.extra
  const used = extra ? extra.upload + extra.download : 0
  const total = extra?.total ?? 0
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0
  const expireStr = extra?.expire
    ? new Date(extra.expire * 1000).toLocaleDateString('zh-CN')
    : '长期有效'

  const handleConnect = useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      // 自愈:未连接且当前没有线路(首次导入失败/线路抖动没拉到),
      // 先自动多通道重拉一次订阅再连,而不是让用户卡在"暂无可用线路"。
      if (!connected && nodes.length === 0) {
        const auth = localStorage.getItem(AUTH_KEY)
        let imported = false
        if (auth) {
          try {
            imported = await ensureSubscription(auth)
            await mutateProfiles()
            await refreshProxy?.()
          } catch {
            imported = false
          }
        }
        if (!imported) {
          setConnectHint(CONNECT_FAIL_TEXT)
          return
        }
      }
      setConnectHint('')
      await toggleSystemProxy(!connected)
    } finally {
      setTimeout(() => setBusy(false), 400)
    }
  }, [
    busy,
    connected,
    nodes.length,
    mutateProfiles,
    refreshProxy,
    toggleSystemProxy,
  ])

  const handleSelectNode = useCallback(
    async (name: string) => {
      if (!primaryGroupName) return
      try {
        await selectNodeForGroup(primaryGroupName, name)
        await refreshProxy?.()
      } catch {
        // 忽略切换失败
      }
      setPickerOpen(false)
    },
    [primaryGroupName, refreshProxy],
  )

  const uid = current?.uid ?? ''
  const mutateProfilesRef = useRef(mutateProfiles)
  mutateProfilesRef.current = mutateProfiles
  const selectionRef = useRef({ group: '', node: '' })
  selectionRef.current = {
    group: primaryGroupName ?? '',
    node: currentNode,
  }
  const refreshLockRef = useRef<Promise<RefreshRoutesResult> | null>(null)
  const autoRefreshGateRef = useRef(createAutoRefreshGate())

  // 复用原来的订阅更新：下载远程配置并热重载内核。
  // 不调用系统代理开关。原线路还在就选回去，避免刷新把正在用的节点换掉。
  const refreshRoutes = useCallback(
    (quiet: boolean) => {
      if (refreshLockRef.current) return refreshLockRef.current
      const task = (async (): Promise<RefreshRoutesResult> => {
        if (!quiet) setMenuAnchor(null)
        if (!uid) return { ok: false, message: REFRESH_FAIL_TEXT }
        const { group: groupName, node } = selectionRef.current
        setRefreshing(true)
        try {
          await updateOrHealProfile({
            updateCurrent: () => updateProfile(uid, undefined, quiet),
            reimportLatest: async () => {
              const auth = localStorage.getItem(AUTH_KEY)
              if (!auth) throw new Error(REFRESH_FAIL_TEXT)
              const imported = await ensureSubscription(auth)
              if (!imported) throw new Error(REFRESH_FAIL_TEXT)
            },
          })
          await mutateProfilesRef.current()
          const { count } = await finishRouteRefresh({
            previousNode: node,
            groupName: groupName || null,
            settleMs: 400,
            loadProxies: () => fetchCacheData(['getProxies'], calcuProxies),
            selectNode: async (groupName, nodeName) => {
              await selectNodeForGroup(groupName, nodeName)
            },
          })
          return { ok: true, count }
        } catch {
          return { ok: false, message: REFRESH_FAIL_TEXT }
        } finally {
          setRefreshing(false)
        }
      })()
      refreshLockRef.current = task
      void task.finally(() => {
        if (refreshLockRef.current === task) refreshLockRef.current = null
      })
      return task
    },
    [uid],
  )

  // 已登录就在启动时、以及窗口回到前台时自动刷新一次。60 秒节流，失败不提示。
  // 只听页面事件不够：Windows 上窗口还看得见时切走再回来，visibilityState 经常一直是
  // visible，只会发 focus；macOS 的 WKWebView 在窗口隐藏或应用失活时经常不改
  // visibilityState，focus 也可能漏。Tauri onFocusChanged 听的是系统窗口焦点
  // （Windows 的 WM_ACTIVATE、macOS 的 windowDidBecomeKey），两边回到前台都会发。
  useEffect(() => {
    if (!loggedIn || !uid) return
    let disposed = false
    const tryRefresh = () => {
      if (disposed || !autoRefreshGateRef.current.allow()) return
      void refreshRoutes(true)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') tryRefresh()
    }
    tryRefresh()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', tryRefresh)
    let unlisten = () => {}
    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (focused) tryRefresh()
      })
      .then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      })
      .catch(() => {
        // 浏览器里没有 Tauri 窗口
      })
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', tryRefresh)
      unlisten()
    }
  }, [loggedIn, uid, refreshRoutes])

  const handleLogout = useCallback(async () => {
    setMenuAnchor(null)
    await patchVergeConfig({ enable_system_proxy: false })
    localStorage.removeItem(CAIHONGYUN_INIT_KEY)
    setLoggedIn(false)
  }, [])

  const openPurchase = useCallback(() => {
    setMenuAnchor(null)
    setPurchaseOpen(true)
  }, [])

  if (!loggedIn) {
    return <LoginDialog onSuccess={() => setLoggedIn(true)} />
  }

  const statusText = busy
    ? '正在切换...'
    : connected
      ? realConnected
        ? '已连接 · 已保护'
        : '已开启'
      : '未连接'

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        background:
          'radial-gradient(1200px 600px at 50% -10%, #241b4a 0%, #16213e 45%, #0f1526 100%)',
        color: '#fff',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <style>
        {`
          @keyframes cat-pulse {
            0% { transform: scale(1); box-shadow: 0 0 0 0 rgba(124,77,255,0.55); }
            70% { transform: scale(1.02); box-shadow: 0 0 0 24px rgba(124,77,255,0); }
            100% { transform: scale(1); box-shadow: 0 0 0 0 rgba(124,77,255,0); }
          }
          @keyframes ring-spin { to { transform: rotate(360deg); } }
        `}
      </style>

      {/* 顶部栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '18px 22px 6px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <img
            src={CAT_LOGO}
            width={30}
            height={30}
            alt=""
            style={{ objectFit: 'contain' }}
          />
          <span
            style={{
              fontSize: 18,
              fontWeight: 800,
              letterSpacing: 1,
              background: 'linear-gradient(135deg, #e040fb, #7c4dff, #2196f3)',
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent',
            }}
          >
            彩虹猫
          </span>
          <span
            style={{
              fontSize: 11,
              fontWeight: 500,
              color: 'rgba(255,255,255,0.45)',
              letterSpacing: 0.3,
            }}
          >
            {appVersion}
          </span>
        </div>
        <button
          onClick={(e) => setMenuAnchor(e.currentTarget)}
          style={{
            background: 'rgba(255,255,255,0.08)',
            border: '1px solid rgba(255,255,255,0.12)',
            color: '#fff',
            borderRadius: 10,
            width: 38,
            height: 34,
            fontSize: 18,
            cursor: 'pointer',
          }}
        >
          ☰
        </button>
        <Menu
          anchorEl={menuAnchor}
          open={Boolean(menuAnchor)}
          onClose={() => setMenuAnchor(null)}
          slotProps={{
            paper: { sx: { bgcolor: '#1a1a2e', color: '#fff', minWidth: 180 } },
          }}
        >
          <MenuItem onClick={openPurchase}>🛒 购买 / 升级套餐</MenuItem>
          <MenuItem
            onClick={() => {
              setMenuAnchor(null)
              setInviteOpen(true)
            }}
          >
            🎁 邀请好友返利
          </MenuItem>
          <MenuItem
            onClick={() => void refreshRoutes(false)}
            disabled={refreshing}
          >
            {refreshing ? '⏳ 刷新中...' : '🔄 刷新订阅'}
          </MenuItem>
          <MenuItem
            onClick={() => {
              setMenuAnchor(null)
              void openPanel('#/dashboard')
            }}
          >
            🌐 打开后台
          </MenuItem>
          <MenuItem onClick={handleLogout} sx={{ color: '#ff6b6b' }}>
            🚪 退出登录
          </MenuItem>
        </Menu>
      </div>

      {/* 中间连接按钮 */}
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 20,
        }}
      >
        <div style={{ position: 'relative', width: 220, height: 220 }}>
          {/* 彩虹光环 */}
          <div
            style={{
              position: 'absolute',
              inset: 0,
              borderRadius: '50%',
              padding: 4,
              background: connected
                ? 'conic-gradient(#e040fb,#7c4dff,#2196f3,#00e5ff,#e040fb)'
                : 'conic-gradient(rgba(255,255,255,0.15),rgba(255,255,255,0.05))',
              animation: connected ? 'ring-spin 6s linear infinite' : 'none',
              WebkitMask:
                'radial-gradient(farthest-side, transparent calc(100% - 6px), #000 calc(100% - 5px))',
            }}
          />
          <button
            onClick={handleConnect}
            disabled={busy}
            style={{
              position: 'absolute',
              inset: 14,
              borderRadius: '50%',
              border: 'none',
              cursor: busy ? 'wait' : 'pointer',
              background: connected
                ? 'radial-gradient(circle at 50% 35%, #2a2350 0%, #14102b 100%)'
                : 'radial-gradient(circle at 50% 35%, #23283d 0%, #141826 100%)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              animation: connected
                ? 'cat-pulse 2.4s ease-out infinite'
                : 'none',
            }}
          >
            <img
              src={CAT_LOGO}
              width={84}
              height={84}
              alt=""
              style={{
                objectFit: 'contain',
                filter: connected ? 'none' : 'grayscale(0.7) opacity(0.7)',
              }}
            />
            <span
              style={{
                fontSize: 15,
                fontWeight: 700,
                color: connected ? '#c9b6ff' : 'rgba(255,255,255,0.55)',
              }}
            >
              {connected ? '点击断开' : '点击连接'}
            </span>
          </button>
        </div>

        <div
          style={{
            fontSize: 15,
            fontWeight: 600,
            color: connected ? '#7CFFB2' : 'rgba(255,255,255,0.6)',
          }}
        >
          {statusText}
        </div>
        {connectHint && (
          <div
            style={{
              maxWidth: 320,
              textAlign: 'center',
              fontSize: 13,
              lineHeight: 1.7,
              color: 'rgba(255,255,255,0.78)',
            }}
          >
            {connectHint}
          </div>
        )}

        {/* 节点选择 */}
        <button
          onClick={() => setPickerOpen(true)}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            background: 'rgba(255,255,255,0.07)',
            border: '1px solid rgba(255,255,255,0.12)',
            borderRadius: 30,
            padding: '9px 18px',
            color: '#fff',
            fontSize: 14,
            cursor: 'pointer',
            maxWidth: 320,
          }}
        >
          <span style={{ fontSize: 18 }}>
            {currentNode ? flagFor(currentNode) : '🌐'}
          </span>
          <span
            style={{
              maxWidth: 220,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {currentNode || '选择线路'}
          </span>
          <span style={{ opacity: 0.5, marginLeft: 2 }}>▾</span>
        </button>
      </div>

      {/* 底部订阅信息 + 购买 */}
      <div style={{ padding: '0 22px 22px' }}>
        <div
          style={{
            background: 'rgba(255,255,255,0.05)',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: 16,
            padding: '14px 16px',
            marginBottom: 12,
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 13,
              color: 'rgba(255,255,255,0.7)',
              marginBottom: 8,
            }}
          >
            <span>
              已用 {fmtGB(used)}G / {total > 0 ? `${fmtGB(total)}G` : '不限量'}
            </span>
            <span>到期：{expireStr}</span>
          </div>
          <div
            style={{
              height: 7,
              borderRadius: 4,
              background: 'rgba(255,255,255,0.1)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${pct}%`,
                height: '100%',
                borderRadius: 4,
                background: 'linear-gradient(90deg,#e040fb,#7c4dff,#2196f3)',
              }}
            />
          </div>
        </div>
        <button
          onClick={openPurchase}
          style={{
            width: '100%',
            padding: 14,
            borderRadius: 14,
            border: 'none',
            background: 'linear-gradient(135deg,#e040fb,#7c4dff)',
            color: '#fff',
            fontSize: 16,
            fontWeight: 800,
            cursor: 'pointer',
            boxShadow: '0 8px 24px rgba(124,77,255,0.35)',
          }}
        >
          🚀 购买 / 升级套餐
        </button>
        <button
          onClick={() => setInviteOpen(true)}
          style={{
            width: '100%',
            marginTop: 10,
            padding: 12,
            borderRadius: 14,
            border: '1px solid rgba(255,255,255,0.14)',
            background: 'rgba(255,255,255,0.05)',
            color: '#e0b3ff',
            fontSize: 14.5,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          🎁 邀请好友 · 赚返利
        </button>
      </div>

      <NodePicker
        key={pickerOpen ? 'open' : 'closed'}
        open={pickerOpen}
        nodes={nodes}
        current={currentNode}
        refreshing={refreshing}
        onSelect={handleSelectNode}
        onClose={() => setPickerOpen(false)}
        onRefresh={() => refreshRoutes(false)}
      />

      <PurchaseDialog
        open={purchaseOpen}
        onClose={() => setPurchaseOpen(false)}
      />

      <InviteDialog open={inviteOpen} onClose={() => setInviteOpen(false)} />
    </div>
  )
}

export default HomePage
