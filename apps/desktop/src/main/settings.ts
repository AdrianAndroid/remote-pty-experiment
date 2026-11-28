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

import type { AppSettings, ProxySettings } from '../shared/ipc'

const DEFAULTS: AppSettings = {
  proxy: {
    enabled: false,
    // 本机 Clash 的默认混合端口。留成默认值，用户只需要打勾。
    url: 'http://127.0.0.1:7897',
    noProxy: 'localhost,127.0.0.1,::1,*.local'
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

export function loadSettings(): AppSettings {
  const raw = readRaw()
  return { proxy: normalizeProxy(raw.proxy, DEFAULTS.proxy) }
}

/** 只合并传进来的字段：改代理开关不能顺手把地址抹掉。 */
export function saveSettings(patch: Partial<AppSettings>): AppSettings {
  const current = loadSettings()
  const next: AppSettings = {
    proxy: patch.proxy ? normalizeProxy({ ...current.proxy, ...patch.proxy }, current.proxy) : current.proxy
  }
  const file = settingsPath()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(next, null, 2), 'utf8')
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
