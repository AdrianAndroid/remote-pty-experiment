/**
 * 应用设置：目前只有「终端代理」。
 *
 * 为什么要单独一个文件、而不是塞进 rpty-config.json：
 * 那个文件是连中继的配置（地址/token/是否对外提供终端），属于"这台机器是谁"；
 * 这里是用户偏好，删了不影响身份，也不该跟 token 混在一起。
 *
 * **不要 import electron**：宿主 agent 是拿 Electron 当 Node 跑的独立进程，
 * 它也要读这份设置（开 PTY 时要拿代理环境变量）。所以路径从
 * `RPTY_USER_DATA` 环境变量来（主进程启动时写进去，子进程自然继承）。
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

import type {
  AgentSettings,
  AppSettings,
  HostEntry,
  ProxySettings,
  QueueSettings
} from '../shared/ipc'

const DEFAULTS: AppSettings = {
  proxy: {
    enabled: false,
    // 本机 Clash 的默认混合端口。留成默认值，用户只需要打勾。
    url: 'http://127.0.0.1:7897',
    noProxy: 'localhost,127.0.0.1,::1,*.local'
  },
  agent: {
    baseUrl: '',
    apiKey: '',
    model: '',
    systemPrompt: '',
    contextLines: 300,
    width: 340,
    collapsed: false
  },
  queue: {
    sharedStartCommand: 'claude',
    stallTimeoutMs: 20000,
    showLegacyChat: false
  }
}

/**
 * userData 目录。主进程会先把 `RPTY_USER_DATA` 设好；
 * 宿主 agent（拿 Electron 当 Node 跑）只能靠这里兜底。
 */
export function userDataDir(): string {
  const fromEnv = (process.env.RPTY_USER_DATA || '').trim()
  if (fromEnv) return fromEnv
  const name = 'rpty-desktop'
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', name)
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), name)
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), name)
}

function settingsPath(): string {
  return join(userDataDir(), 'settings.json')
}

function readRaw(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath(), 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function normalizeProxy(raw: unknown, base: ProxySettings): ProxySettings {
  const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const url = typeof item.url === 'string' ? item.url.trim() : base.url
  const noProxy = typeof item.noProxy === 'string' ? item.noProxy.trim() : base.noProxy
  return {
    enabled: typeof item.enabled === 'boolean' ? item.enabled : base.enabled,
    url,
    noProxy
  }
}

function normalizeAgent(raw: unknown, base: AgentSettings): AgentSettings {
  const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const num = (v: unknown, fallback: number, lo: number, hi: number): number => {
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback
  }
  return {
    baseUrl: typeof item.baseUrl === 'string' ? item.baseUrl.trim() : base.baseUrl,
    // 空字符串 = 不修改（load 时就是"没设过"）
    apiKey: typeof item.apiKey === 'string' ? item.apiKey.trim() : base.apiKey,
    model: typeof item.model === 'string' ? item.model.trim() : base.model,
    systemPrompt: typeof item.systemPrompt === 'string' ? item.systemPrompt : base.systemPrompt,
    contextLines: num(item.contextLines, base.contextLines, 0, 800),
    width: num(item.width, base.width, 280, 520),
    collapsed: typeof item.collapsed === 'boolean' ? item.collapsed : base.collapsed
  }
}

function normalizeQueue(raw: unknown, base: QueueSettings): QueueSettings {
  const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const stall = Number(item.stallTimeoutMs)
  return {
    sharedStartCommand:
      typeof item.sharedStartCommand === 'string' && item.sharedStartCommand.trim()
        ? item.sharedStartCommand.trim()
        : base.sharedStartCommand,
    // 5s–5min：再小会把正常思考误判成卡住，再大就等于没有兜底。
    stallTimeoutMs: Number.isFinite(stall)
      ? Math.min(300000, Math.max(5000, Math.round(stall)))
      : base.stallTimeoutMs,
    showLegacyChat:
      typeof item.showLegacyChat === 'boolean' ? item.showLegacyChat : base.showLegacyChat
  }
}

export function loadSettings(): AppSettings {
  const raw = readRaw()
  return {
    proxy: normalizeProxy(raw.proxy, DEFAULTS.proxy),
    agent: normalizeAgent(raw.agent, DEFAULTS.agent),
    queue: normalizeQueue(raw.queue, DEFAULTS.queue)
  }
}

/** 只合并传进来的字段：改代理开关不能顺手把地址抹掉。 */
export function saveSettings(patch: {
  proxy?: Partial<ProxySettings>
  agent?: Partial<AgentSettings>
  queue?: Partial<QueueSettings>
}): AppSettings {
  const current = loadSettings()
  const agentPatch = patch.agent as Record<string, unknown> | undefined
  // apiKey 留空表示"不修改"：设置面板不回传明文，避免它出现在渲染进程内存里。
  const mergedAgent =
    agentPatch && typeof agentPatch.apiKey === 'string' && agentPatch.apiKey.trim() === ''
      ? { ...agentPatch, apiKey: current.agent.apiKey }
      : agentPatch
  const next: AppSettings = {
    proxy: patch.proxy ? normalizeProxy({ ...current.proxy, ...patch.proxy }, current.proxy) : current.proxy,
    agent: patch.agent
      ? normalizeAgent({ ...current.agent, ...mergedAgent }, current.agent)
      : current.agent,
    queue: patch.queue ? normalizeQueue({ ...current.queue, ...patch.queue }, current.queue) : current.queue
  }
  const file = settingsPath()
  try {
    mkdirSync(dirname(file), { recursive: true })
    // version 是迁移锚点：这是 settings.json 的第二段，以后加字段按它兜底。
    writeFileSync(file, JSON.stringify({ version: 1, ...next }, null, 2), 'utf8')
    try {
      chmodSync(file, 0o600)
    } catch {
      // 某些文件系统不支持，忽略。
    }
  } catch {
    // 落盘失败不该把界面卡住：这次设置对"下一批 PTY"照样生效，
    // 只是重启后会回到旧值。真正需要提示的场景由调用方处理。
  }
  return next
}

/**
 * 给新 PTY 用的代理环境变量。
 *
 * 大小写各来一份：curl / git / npm 认 `https_proxy`，Go 和部分工具认 `HTTPS_PROXY`，
 * 两套都写最省事。
 *
 * 只对**新开的终端**生效 —— 已经在跑的 shell 不会因为改设置而突然改道，
 * 那种"改完有的窗口走了代理、有的没走"的现象比不生效更难查。
 */
export function proxyEnv(): Record<string, string> {
  const proxy = loadSettings().proxy
  if (!proxy.enabled) return {}
  const url = proxy.url.trim()
  if (!url) return {}
  const env: Record<string, string> = {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url
  }
  const noProxy = proxy.noProxy.trim()
  if (noProxy) {
    env.NO_PROXY = noProxy
    env.no_proxy = noProxy
  }
  return env
}

/**
 * 主机本：落盘 `userData/hosts.json`，权限 0600。
 *
 * 里面是明文密码（用户明确选择），所以只做两件事：文件权限收紧、日志里永远不打印密码。
 * 列表很短，一律整份读写，不做增量。
 */
function hostsPath(): string {
  return join(userDataDir(), 'hosts.json')
}

export function loadHosts(): HostEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(hostsPath(), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is HostEntry => {
      if (typeof x !== 'object' || x === null) return false
      const o = x as Record<string, unknown>
      return typeof o.id === 'string' && typeof o.host === 'string'
    })
  } catch {
    return []
  }
}

export function saveHosts(list: HostEntry[]): { ok: boolean; error?: string } {
  const file = hostsPath()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(list, null, 2), 'utf8')
    try {
      chmodSync(file, 0o600)
    } catch {
      // 文件系统不支持就算了，至少文件已经写下去了。
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
