/**
 * 队列引擎：把一句话按顺序打进终端，等它跑完再打下一句。
 *
 * 它不需要模型。整台机器的价值就在这一点：远端 CLI 用的是免费额度，
 * 本机不要为了「决定下一句什么时候打」去花一次调用。
 *
 * 状态机（一次 tick 走一格）：
 *   idle ──start──▶ sending ──回车后──▶ waiting ──输入框回来且安静──▶ 下一条
 *                     │                    │
 *                     │                    ├─ approval 出现：自动回车（带冷却）
 *                     │                    ├─ 屏幕超时没动：stalled（等人）
 *                     │                    └─ 认出失败：failed（等人）
 *                     └─ 真人一碰键盘：让位，打完的字不回退，但回车等手停
 */

import type { ScreenSnapshot } from './screen'
import { hasApproval, hasDisconnect, hasFailure, hasInputBox, isBusy } from './screen'

export type QueueItemStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

export interface QueueItem {
  id: string
  text: string
  status: QueueItemStatus
}

export type EnginePhase = 'idle' | 'sending' | 'waiting' | 'stalled' | 'failed' | 'finished'

export interface SendLogEntry {
  at: number
  text: string
}

export interface EngineDeps {
  snapshot(): ScreenSnapshot | null
  /** 整块贴入（bracketed paste 的包裹在调用方做） */
  typeText(text: string): void
  /**
   * 裸打：不加 bracketed paste 包裹，直接写字符。
   * 有些 TUI（如 MyFlicker）不接 bracketed paste，贴进去像石沉大海，这时退到裸打。
   */
  typeTextPlain(text: string): void
  pressEnter(): void
  pressCtrlC(): void
  now(): number
  /** 真人是否还在键盘上（true = 它必须让位） */
  isHumanTyping(): boolean
  /** 状态变了，让界面重画一次 */
  emit(): void
}

export interface EngineOptions {
  /** 屏幕多久不动就算卡住 */
  stallTimeoutMs: number
  /** 贴完等多久再回车，避免 CLI 把半句话当成一次提交 */
  enterDelayMs?: number
  /** approval 自动回车的冷却，防连击把「不允许」也点掉 */
  approvalCooldownMs?: number
  /** 输入框出现后还要安静多久才算真的轮到我们 */
  quietMs?: number
  /** 发送记录上限 */
  logLimit?: number
}

const DEFAULTS = {
  enterDelayMs: 300,
  approvalCooldownMs: 1200,
  quietMs: 400,
  logLimit: 20
}

/**
 * 真人按键的时间戳。terminal-pane 的 onData 是唯一入口：
 * 它只会在真人敲键盘时触发，队列自己打字走的是 window.rpty.write，不会进来。
 */
let lastHumanInputAt = 0

export function markHumanInput(): void {
  lastHumanInputAt = Date.now()
}

export function humanTypingFor(ms = 2000): boolean {
  return Date.now() - lastHumanInputAt < ms
}

export class QueueEngine {
  private deps: EngineDeps
  private opts: Required<EngineOptions>
  items: QueueItem[] = []
  phase: EnginePhase = 'idle'
  /** 当前正在跑（或下一次要跑）的条目下标 */
  cursor = 0
  note = ''
  log: SendLogEntry[] = []
  /** 自动答过的 approval 次数：界面显示「已自动答 N 次」，不落盘 */
  approvals = 0

  private enterAt = 0
  private typedAt = 0
  private typedHash = ''
  private plainRetried = false
  private waitingSince = 0
  private lastHash = ''
  private lastChangeAt = 0
  private approvalAt = 0

  constructor(deps: EngineDeps, opts: EngineOptions) {
    this.deps = deps
    this.opts = { ...DEFAULTS, ...opts }
  }

  setItems(items: QueueItem[]): void {
    this.items = items
    if (this.phase === 'idle' || this.phase === 'finished') {
      this.cursor = Math.min(this.cursor, Math.max(0, items.length - 1))
    }
    this.deps.emit()
  }

  get running(): boolean {
    return this.phase === 'sending' || this.phase === 'waiting'
  }

  get paused(): boolean {
    return this.phase === 'stalled' || this.phase === 'failed'
  }

  current(): QueueItem | null {
    return this.items[this.cursor] ?? null
  }

  /** 从当前 cursor 开始跑；跳过已完成的条目。 */
  start(): void {
    if (this.running) return
    const next = this.items.findIndex((it, i) => i >= this.cursor && it.status === 'pending')
    if (next < 0) {
      const anyPending = this.items.findIndex((it) => it.status === 'pending')
      if (anyPending < 0) {
        this.phase = 'finished'
        this.note = ''
        this.deps.emit()
        return
      }
      this.cursor = anyPending
    } else {
      this.cursor = next
    }
    this.sendCurrent()
  }

  /** 停止：只停手，队列与状态都留着，再点继续从这一条接着跑。 */
  stop(): void {
    this.phase = 'idle'
    this.enterAt = 0
    this.note = ''
    this.deps.emit()
  }

  /** 失败/卡住之后继续：重发当前这条。 */
  retry(): void {
    const it = this.current()
    if (!it) return
    it.status = 'pending'
    this.sendCurrent()
  }

  /** 跳过当前这条。 */
  skip(): void {
    const it = this.current()
    if (it) it.status = 'skipped'
    this.advance()
  }

  private advance(): void {
    const next = this.items.findIndex((it, i) => i >= this.cursor + 1 && it.status === 'pending')
    if (next < 0) {
      this.phase = this.items.some((it) => it.status === 'failed') ? 'failed' : 'finished'
      this.note = this.phase === 'failed' ? '有失败的条目，检查后重跑' : ''
      this.deps.emit()
      return
    }
    this.cursor = next
    this.sendCurrent()
  }

  private sendCurrent(): void {
    const it = this.current()
    if (!it) {
      this.phase = 'finished'
      this.deps.emit()
      return
    }
    it.status = 'running'
    this.note = ''
    this.phase = 'sending'
    this.enterAt = this.deps.now() + this.opts.enterDelayMs
    this.deps.typeText(it.text)
    this.typedAt = this.deps.now()
    this.typedHash = this.deps.snapshot()?.hash ?? ''
    this.plainRetried = false
    this.log.unshift({ at: this.deps.now(), text: it.text })
    if (this.log.length > this.opts.logLimit) this.log.length = this.opts.logLimit
    this.deps.emit()
  }

  /** 每 200ms 由界面调一次。所有判定都在这里，不产生网络请求。 */
  tick(): void {
    if (!this.running) return
    const snap = this.deps.snapshot()
    if (!snap) return
    const now = this.deps.now()

    if (hasDisconnect(snap)) {
      this.phase = 'failed'
      this.note = '连接断了，点「恢复」重连'
      this.enterAt = 0
      this.deps.emit()
      return
    }

    // 人优先：真人还在敲就什么都不做，并且把卡住计时往后推。
    if (this.deps.isHumanTyping()) {
      this.lastChangeAt = now
      if (this.phase === 'sending') this.enterAt = Math.max(this.enterAt, now + this.opts.enterDelayMs)
      return
    }

    if (hasApproval(snap)) {
      if (now - this.approvalAt >= this.opts.approvalCooldownMs) {
        this.deps.pressEnter()
        this.approvalAt = now
        this.approvals += 1
        this.deps.emit()
      }
      return
    }

    if (this.phase === 'sending') {
      // 贴进去屏幕一点没变 = 对方不认 bracketed paste，裸打一遍再回车。
      if (!this.plainRetried && now - this.typedAt >= 700 && this.typedHash && snap.hash === this.typedHash) {
        this.plainRetried = true
        const it = this.current()
        if (it) this.deps.typeTextPlain(it.text)
        this.enterAt = now + this.opts.enterDelayMs
        this.deps.emit()
        return
      }
      if (now >= this.enterAt) {
        this.deps.pressEnter()
        this.enterAt = 0
        this.phase = 'waiting'
        this.waitingSince = now
        this.lastHash = snap.hash
        this.lastChangeAt = now
        this.deps.emit()
      }
      return
    }

    // waiting
    if (snap.hash !== this.lastHash) {
      this.lastHash = snap.hash
      this.lastChangeAt = now
    }

    const ready = hasInputBox(snap) && !isBusy(snap)
    if (ready && now - this.lastChangeAt >= this.opts.quietMs && now - this.waitingSince > 600) {
      const it = this.current()
      if (hasFailure(snap)) {
        if (it) it.status = 'failed'
        this.phase = 'failed'
        this.note = '这条看起来失败了'
        this.deps.emit()
        return
      }
      if (it) it.status = 'done'
      this.advance()
      return
    }

    if (now - this.lastChangeAt > this.opts.stallTimeoutMs) {
      this.phase = 'stalled'
      this.note = '屏幕没动静'
      this.deps.emit()
    }
  }

  /** 给「恢复」用：Ctrl-C 退回 shell。 */
  interrupt(): void {
    this.deps.pressCtrlC()
  }
}