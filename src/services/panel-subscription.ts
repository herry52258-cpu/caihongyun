import {
  CONNECT_FAIL_TEXT,
  PANEL_API_HOSTS,
  isHostnameOnly,
  orderedPanelHosts,
} from './panel-api'

// 单条订阅下载超时。短于内核默认的 20 秒，失败后尽快换下一个面板入口。
const SUBSCRIPTION_TIMEOUT_SECONDS = 8

export type ImportProfileFn = (
  url: string,
  option?: { with_proxy?: boolean; timeout_seconds?: number },
) => Promise<void>

export type PanelSubscriptionDeps = {
  importProfile?: ImportProfileFn
  hosts?: readonly string[]
}

function withVergeFlag(url: string): string {
  return url.includes('?') ? `${url}&flag=verge` : `${url}?flag=verge`
}

function rewriteHost(pathAndQuery: string, host: string): string {
  return withVergeFlag(`https://${host}${pathAndQuery}`)
}

/** 先保留服务端返回的订阅地址，直连失败后再按当前面板入口顺序改写主机名。 */
export function subscriptionImportUrls(
  subUrl: string,
  hosts: readonly string[] = orderedPanelHosts(),
): string[] {
  let parsed: URL
  try {
    parsed = new URL(subUrl)
  } catch {
    return []
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return []
  if (parsed.username || parsed.password) return []
  if (!isHostnameOnly(parsed.hostname)) return []
  const pathAndQuery = `${parsed.pathname}${parsed.search}`
  if (!pathAndQuery.startsWith('/')) return []

  const urls: string[] = []
  const seen = new Set<string>()
  const push = (url: string) => {
    if (seen.has(url)) return
    seen.add(url)
    urls.push(url)
  }

  push(rewriteHost(pathAndQuery, parsed.hostname.toLowerCase()))
  for (const host of hosts) {
    if (
      !isHostnameOnly(host) ||
      !(PANEL_API_HOSTS as readonly string[]).includes(host)
    ) {
      continue
    }
    push(rewriteHost(pathAndQuery, host))
  }
  return urls
}

async function defaultImportProfile(
  url: string,
  option?: { with_proxy?: boolean; timeout_seconds?: number },
): Promise<void> {
  const { importProfile } = await import('./cmds')
  await importProfile(url, option)
}

// 只替换订阅 URL 的主机名，路径原样保留。
// 失败原因只保留主机名，不把订阅路径或底层异常带进错误。
export async function importPanelSubscription(
  subUrl: string,
  deps: PanelSubscriptionDeps = {},
): Promise<void> {
  const urls = subscriptionImportUrls(subUrl, deps.hosts ?? orderedPanelHosts())
  if (urls.length === 0) {
    throw new Error(CONNECT_FAIL_TEXT)
  }
  const importProfile = deps.importProfile ?? defaultImportProfile
  const attempts: string[] = []
  for (const clashUrl of urls) {
    let host: string
    try {
      host = new URL(clashUrl).hostname
    } catch {
      continue
    }
    try {
      await importProfile(clashUrl, {
        with_proxy: false,
        timeout_seconds: SUBSCRIPTION_TIMEOUT_SECONDS,
      })
      return
    } catch {
      attempts.push(host)
    }
  }
  if (attempts.length > 0) {
    console.warn(`订阅导入失败，已尝试 ${attempts.length} 个入口`)
  }
  throw new Error(CONNECT_FAIL_TEXT)
}

export async function activateLatestImportedProfile(): Promise<boolean> {
  const { getProfiles, patchProfilesConfig } = await import('./cmds')
  const profiles = await getProfiles()
  const items = profiles.items ?? []
  if (items.length === 0) return false
  const lastItem = items[items.length - 1]
  if (!lastItem?.uid) return false
  await patchProfilesConfig({ current: lastItem.uid })
  return true
}

// 登录/连接/刷新自愈共用：拿订阅链接 → 优先直连服务端域名导入 → 激活刚导入的配置。
export async function ensurePanelSubscription(
  auth: string,
  deps: PanelSubscriptionDeps = {},
): Promise<boolean> {
  const { panelApiFetch } = await import('./panel-api')
  const subRes = await panelApiFetch(`/user/getSubscribe`, {
    headers: { Authorization: auth },
  })
  const subData = await subRes.json()
  const subUrl = subData.data?.subscribe_url
  if (!subUrl || typeof subUrl !== 'string') return false
  await importPanelSubscription(subUrl, deps)
  await activateLatestImportedProfile()
  return true
}
