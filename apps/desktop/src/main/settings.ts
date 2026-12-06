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

import type { AgentSettings, AppSettings, ProxySettings, VoiceSettings } from '../shared/ipc'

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
    showLegacyChat: false,
    width: 340,
    collapsed: false
  },
  voice: {
    // 默认免费的那个；设置面板可切 Qwen/Qwen3-ASR-1.7B
    model: 'FunAudioLLM/SenseVoiceSmall',
    // 实测被听错的几个词，先兜着；用户可在设置里继续加
    dictionary: [
      { from: 'noAPI', to: 'new-api' },
      { from: '新API', to: 'new-api' },
      { from: '测篮', to: 'rpty' }
    ]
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
    showLegacyChat:
      typeof item.showLegacyChat === 'boolean' ? item.showLegacyChat : base.showLegacyChat,
    width: num(item.width, base.width, 280, 520),
    collapsed: typeof item.collapsed === 'boolean' ? item.collapsed : base.collapsed
  }
}

function normalizeVoice(raw: unknown, base: VoiceSettings): VoiceSettings {
  const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const list = Array.isArray(item.dictionary) ? item.dictionary : base.dictionary
  const dictionary = list
    .map((entry) => {
      const e = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
      const from = typeof e.from === 'string' ? e.from.trim() : ''
      const to = typeof e.to === 'string' ? e.to.trim() : ''
      return { from, to }
    })
    // 空 from 会匹配到所有位置，必须挡掉
    .filter((e) => e.from)
    .slice(0, 200)
  return {
    model:
      typeof item.model === 'string' && item.model.trim() ? item.model.trim() : base.model,
    dictionary: dictionary.length > 0 || Array.isArray(item.dictionary) ? dictionary : base.dictionary
  }
}

export function loadSettings(): AppSettings {
  const raw = readRaw()
  return {
    proxy: normalizeProxy(raw.proxy, DEFAULTS.proxy),
    agent: normalizeAgent(raw.agent, DEFAULTS.agent),
    voice: normalizeVoice(raw.voice, DEFAULTS.voice)
  }
}

/** 只合并传进来的字段：改代理开关不能顺手把地址抹掉。 */
export function saveSettings(patch: {
  proxy?: Partial<ProxySettings>
  agent?: Partial<AgentSettings>
  voice?: Partial<VoiceSettings>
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
    voice: patch.voice
      ? normalizeVoice({ ...current.voice, ...patch.voice }, current.voice)
      : current.voice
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
