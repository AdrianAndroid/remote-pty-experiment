/**
 * 配对终端清单 —— 「上次这对人一起开着哪些终端」。
 *
 * 存在 `<userData>/pair-terminals.json`，按配对号分桶：
 *
 *   { "p1a2b3c4d5e6f": [ { title, index, node, cols, rows, shell, savedAt } ] }
 *
 * 为什么要有这份东西：PTY 的爹是宿主 sidecar，客户端一退出就 `HOST_EXIT`
 * 全杀（docs/35 P1-8），relay 那边也随之作废。所以「终端本身」没法跨进程活着，
 * 但「有哪些终端」可以 —— 下次两个人再配上对，先查这份清单，按它把终端重开出来。
 *
 * 只记能重建一条 shell 需要的东西：标题、编号、跑在哪台机器、多大、什么 shell。
 * 不记屏幕内容、不记进程状态 —— 那些重启必然重来。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

export interface RememberedTerminal {
  /** 用户起的名字（没改过就是空，界面上按编号显示「终端 N」） */
  title: string
  /** 配对内编号：恢复时原样带回去，标签顺序不会乱 */
  index: number
  /** 上次跑在哪台机器（那台不在线就退回本机） */
  node: string
  cols: number
  rows: number
  /** 显式指定过的 shell，空 = 宿主默认 */
  shell: string
  savedAt: number
}

type Store = Record<string, RememberedTerminal[]>

/** 每段配对最多记这么多条：超过就没法一键恢复（会话上限 32，留点余量）。 */
const MAX_REMEMBERED = 24
/** 太久没动过的清单不恢复：两周没碰的 shell 位置基本已经没意义了。 */
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

function storeFile(): string {
  return join(app.getPath('userData'), 'pair-terminals.json')
}

function readStore(): Store {
  try {
    const file = storeFile()
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Store
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeStore(store: Store): void {
  try {
    writeFileSync(storeFile(), JSON.stringify(store), { mode: 0o600 })
  } catch {
    // 清单丢了不影响使用，最坏就是没有「恢复上次的终端」按钮。
  }
}

function fresh(entry: RememberedTerminal): boolean {
  return Date.now() - entry.savedAt < MAX_AGE_MS
}

/** 这段配对上一次开着哪些终端（已经剔掉过期与坏的记录）。 */
export function rememberedTerminals(pairId: string): RememberedTerminal[] {
  if (!pairId) return []
  const list = readStore()[pairId] ?? []
  return list
    .filter(
      (entry) =>
        entry &&
        typeof entry.title === 'string' &&
        typeof entry.node === 'string' &&
        fresh(entry)
    )
    .sort((a, b) => (a.index || 0) - (b.index || 0))
    .slice(0, MAX_REMEMBERED)
}

/**
 * 覆盖这段配对当前的清单。
 *
 * 传空数组 = 这段配对下已经没有终端了 → 删掉这一桶，别留一堆幽灵条目
 * 让下次配对冒出一排「恢复」按钮。
 */
export function rememberTerminals(pairId: string, list: RememberedTerminal[]): void {
  if (!pairId) return
  const store = readStore()
  const kept = list.filter((entry) => entry && (entry.index || entry.title)).slice(0, MAX_REMEMBERED)
  if (kept.length === 0) delete store[pairId]
  else store[pairId] = kept
  writeStore(store)
}

/** 解除配对：关系没了，清单也没意义了。 */
export function forgetPair(pairId: string): void {
  if (!pairId) return
  const store = readStore()
  if (!(pairId in store)) return
  delete store[pairId]
  writeStore(store)
}
