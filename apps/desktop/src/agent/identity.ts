/**
 * 宿主身份：本机的 node id、显示名，以及给控制端认领用的注册目录。
 *
 * 规则与 Python 版 agent 完全一致 —— 两个实现共存时，控制端看到的是同一套
 * `~/.rpty/agents/<node>.json` + `.sock`，谁先起来都一样能被认出来：
 *
 *   - 状态文件 `~/.rpty/agent.json` 存 node / name，删掉才会换新身份
 *   - 首次生成 `<主机名短名>-<4hex>`，同机多开天然不撞
 *   - 注册目录 `~/.rpty/agents/`，一个宿主一个 json + 一个本地端点的 sock
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'

export interface AgentIdentity {
  node: string
  name: string
}

interface StateFile {
  node?: string
  name?: string
  created_at?: number
}

function expand(input: string): string {
  return input.replace(/^~(?=$|\/)/, homedir())
}

/** 本地端点目录；RPTY_REGISTRY 可改（测试与同机多开用）。 */
export function registryDir(): string {
  return expand(process.env.RPTY_REGISTRY || '~/.rpty/agents')
}

/** 身份状态文件；RPTY_STATE 可改。 */
export function statePath(): string {
  return expand(process.env.RPTY_STATE || '~/.rpty/agent.json')
}

export function safeName(node: string): string {
  const cleaned = node.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned || 'default'
}

export function registryPath(node: string): string {
  return join(registryDir(), `${safeName(node)}.json`)
}

/**
 * 本地端点地址。
 *
 * Windows 没有 unix socket，用命名管道；json 里会把实际地址写进 `sock`，
 * 控制端认这个字段，不靠文件名拼。
 */
export function sockPath(node: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\rpty-${safeName(node)}`
  }
  return join(registryDir(), `${safeName(node)}.sock`)
}

function loadState(): StateFile {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), 'utf8')) as StateFile
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveState(state: StateFile): void {
  const file = statePath()
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch {
    // 写不进去就只活在内存里，本次仍能跑。
  }
}

/** 定名字：命令行 > 状态文件 > 现生成。下次启动还是它。 */
export function resolveIdentity(nodeArg = '', nameArg = ''): AgentIdentity {
  const state = loadState()
  const host = hostname()
  let node = (nodeArg || state.node || '').trim()
  let name = (nameArg || state.name || '').trim()
  if (!node) {
    const short = host.split('.')[0] || 'node'
    node = `${short}-${randomBytes(2).toString('hex')}`
  }
  if (!name) name = host
  if (state.node !== node || state.name !== name) {
    saveState({ node, name, created_at: state.created_at ?? Math.floor(Date.now() / 1000) })
  }
  return { node, name }
}
