/**
 * 屏幕快照与本地识别。
 *
 * 为什么要有这一层：主进程只有字节流，看不到「屏幕上现在画成什么样」；
 * TUI（claude / vim / top）靠绝对光标重绘，字节流里没有「哪一行是输入框」这种信息。
 * 权威只能是渲染层的 xterm 缓冲，所以判定全在这里做，**不发给模型**。
 *
 * 铁律：这里只读，不写。所有写入口仍走 window.rpty.write。
 */

import type { Terminal } from '@xterm/xterm'
import { getTerminal } from './terminal-registry'

export interface ScreenRow {
  text: string
  /** 这一行有反色/高亮（approval 的选中项就是靠它看出来） */
  inverse: boolean
  /** 光标停在这一行 */
  cursor: boolean
}

export interface ScreenSnapshot {
  rows: ScreenRow[]
  cols: number
  /** 光标在 rows 里的下标；-1 = 光标不在取样窗口内 */
  cursorRow: number
  cursorCol: number
  alt: boolean
  /** 整屏签名：只用来判「屏幕有没有变」，不用于比对内容 */
  hash: string
}

/** 反色只在最后这么多个字符里找：整行逐格扫在 200ms 一拍的循环里太贵。 */
const INVERSE_SCAN_CHARS = 120

function hashText(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i += 1) {
    h = ((h << 5) + h + text.charCodeAt(i)) | 0
  }
  return (h >>> 0).toString(36)
}

function rowInverse(line: ReturnType<Terminal['buffer']['active']['getLine']>, cols: number): boolean {
  if (!line) return false
  const end = Math.min(cols, INVERSE_SCAN_CHARS)
  for (let x = 0; x < end; x += 1) {
    const cell = line.getCell(x)
    if (cell && cell.isInverse()) return true
  }
  return false
}

/**
 * 读最近 lines 行。取不到实例（标签已关 / 还没 open）时返回 null，
 * 调用方据此「什么都不做」——绝不能拿空屏当「已就绪」。
 */
export function readScreen(leafId: string, lines = 40): ScreenSnapshot | null {
  const term = getTerminal(leafId)
  if (!term) return null
  const buf = term.buffer.active
  const cols = term.cols
  const n = Math.max(4, Math.min(200, Math.floor(lines)))
  const start = Math.max(0, buf.length - n)
  const rows: ScreenRow[] = []
  // xterm 6 的 cursorY 已经是绝对行号（含回滚区），baseY 只是滚动偏移。
  // 早期版本要加 baseY，所以两种都试一遍，取落在窗口里的那个。
  let cursorAbs = buf.baseY + buf.cursorY
  if (cursorAbs < start || cursorAbs >= buf.length) cursorAbs = buf.cursorY
  let cursorRow = -1
  for (let i = start; i < buf.length; i += 1) {
    const line = buf.getLine(i)
    if (!line) continue
    const text = line.translateToString(true).replace(/\s+$/, '')
    const isCursor = i === cursorAbs
    if (isCursor) cursorRow = rows.length
    rows.push({ text, inverse: isCursor ? false : rowInverse(line, cols), cursor: isCursor })
  }
  // 光标行单独补一次反色（选中项通常就在光标附近，但光标行本身往往不是选中项）。
  if (cursorRow >= 0) {
    const line = buf.getLine(cursorAbs)
    rows[cursorRow].inverse = rowInverse(line, cols)
  }
  const hash = hashText(
    `${rows.length}|${cursorRow}|${buf.cursorX}|${rows.map((r) => r.text).join('\n')}`
  )
  return {
    rows,
    cols,
    cursorRow,
    cursorCol: buf.cursorX,
    alt: buf.type === 'alternate',
    hash
  }
}

export function screenText(snap: ScreenSnapshot, lastRows = snap.rows.length): string {
  return snap.rows
    .slice(Math.max(0, snap.rows.length - lastRows))
    .map((r) => r.text)
    .join('\n')
}

/**
 * 光标那一行的原文。
 * 光标没定位到时退到「最后一非空行」——这比空字符串安全：空串会让判定一律为否，
 * 表现为队列永远不推进，且看不出原因。
 */
export function cursorLine(snap: ScreenSnapshot): string {
  if (snap.cursorRow >= 0) return snap.rows[snap.cursorRow]?.text ?? ''
  return tailLine(snap)
}

/**
 * 「轮到我了」：底部画着输入框，光标停在框里。
 *
 * 认两种：
 *   1. claude 那种带边框的输入框（`│ > `），光标在框内；
 *   2. 普通 shell 提示符（`$ ` / `% ` / `❯ `），光标在其后。
 * 第 2 种是为了能先用普通 shell 验队列，不是为别的 CLI 开后门。
 */
/**
 * 这一行长成「提示符」的样子吗。
 *
 * 形状收紧是有原因的：宽松匹配会把命令输出（`echo a > b`）当成提示符，
 * 于是下一条命令被提前打进正在运行的东西里。所以提示符左边只允许
 * 「(conda) / user@host:path / 单个词」这类前缀，右边只允许一个路径词。
 */
function isPromptLine(text: string): boolean {
  return /^(?:\([^)]*\)\s*)?(?:[\w.@:~/\-]*\s*)?[$#%❯➜➤›→λ»>]\s*[\w.~/\-]*$/.test(text)
}

/**
 * 屏幕最下面那一行有内容的行。
 *
 * 为什么不看光标：xterm 6 的 buffer 光标读数对不上窗口（实测 len41/by0/cy0，
 * 屏幕上明明是一屏输出加底部提示符），拿它判定会永远判否。而「输入框在哪」
 * 这件事本身很稳定——shell 的提示符、claude 的输入框都在最后一行有内容的地方。
 */
export function tailLine(snap: ScreenSnapshot): string {
  for (let i = snap.rows.length - 1; i >= 0; i -= 1) {
    const t = snap.rows[i].text.trim()
    if (t) return t
  }
  return ''
}

export function hasInputBox(snap: ScreenSnapshot): boolean {
  const text = tailLine(snap)
  if (!text) return false
  // 带边框的输入框：行内有竖线 + 箭头。
  if (/[│║|]\s*[>❯]\s?/.test(text)) return true
  // 裸提示符。形状本身已经很紧（见 isPromptLine），不会再被 `echo a > b` 骗到。
  return isPromptLine(text)
}

/** approval 提示：问「要不要做」，选中项一般用 ❯ 标着。 */
export function hasApproval(snap: ScreenSnapshot): boolean {
  const tail = screenText(snap, 25)
  if (/Do you want to (proceed|allow|make this edit|run|continue)/i.test(tail)) return true
  if (/❯\s*\d\.\s*(Yes|Allow|Approve)/i.test(tail)) return true
  if (/^\s*❯\s*1\.\s/m.test(tail)) return true
  if (/\((y\/n|yes\/no)\)\s*$/im.test(tail)) return true
  return false
}

/** 正在干活：出现「esc to interrupt」或转轮字符。 */
export function isBusy(snap: ScreenSnapshot): boolean {
  const tail = screenText(snap, 20)
  if (/esc to interrupt/i.test(tail)) return true
  if (/[✻✶✳✢✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(tail)) return true
  return false
}

/** 失败：只认比较硬的信号，拿不准就当没失败（宁可多跑一条，不要把正常的思考打断）。 */
export function hasFailure(snap: ScreenSnapshot): boolean {
  const tail = screenText(snap, 20)
  return /(^|\s)(FAIL|✗|✘)\b/.test(tail) ||
    /error TS\d+/.test(tail) ||
    /\bTests?:\s.*\bfailed\b/i.test(tail) ||
    /\bexit code (?:[1-9]\d*)\b/.test(tail) ||
    /\bCommand failed\b/i.test(tail)
}

/** 断线：ssh 层的连接错误。 */
export function hasDisconnect(snap: ScreenSnapshot): boolean {
  const tail = screenText(snap, 30)
  return /Connection to .* closed\.?/i.test(tail) ||
    /Connection reset by peer/i.test(tail) ||
    /\bBroken pipe\b/i.test(tail) ||
    /Connection refused/i.test(tail) ||
    /Host key verification failed/i.test(tail) ||
    /kex_exchange_identification/i.test(tail) ||
    /Permission denied \(publickey/i.test(tail)
}

/**
 * 屏幕上是不是还停着 claude 那种界面（有输入框或忙碌标记）。
 * 用来判「Ctrl-C 之后有没有退回 shell」。
 */
export function looksLikeTui(snap: ScreenSnapshot): boolean {
  if (hasInputBox(snap) || isBusy(snap)) return true
  const tail = screenText(snap, 8)
  return /esc to interrupt|Bypassing Permissions|for shortcuts/i.test(tail)
}