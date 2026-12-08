/**
 * 一个会话 = 一个真 PTY + 一条到 relay 的数据通道。
 *
 * 和 Python 版逐条对齐的语义：
 *   - 环形缓冲 256KB，只用于给新挂上来的 viewer 补快照，不从数据通道重放
 *   - 数据通道断了就 1s 后重连，PTY 不动（终端还活着，不重开）
 *   - 读方向有背压：发不出去就把 PTY 暂停读，攒到低水位再放开
 *   - 窗口尺寸只由创建者定，resize 是透传指令
 */

import { StringDecoder } from 'node:string_decoder'
import * as pty from 'node-pty'
import WebSocket from 'ws'

import { proxyEnv } from '../main/settings'

const RING_BYTES = 256 * 1024
/** 攒到这么多字节就暂停读 PTY，避免慢链路把内存吃光。 */
const QUEUE_HIGH = 4 * 1024 * 1024
const QUEUE_LOW = 512 * 1024
/** ws 自己的发送队列低于这个值才算「排空了」。 */
const WS_BUSY_BYTES = 512 * 1024

/**
 * 输出帧格式（客户端与 relay 都按这个解析）：
 *
 *     byte 0      kind（1 = 增量）
 *     byte 1..8   seq_start，uint64 大端：这块首字节在整个会话字节流里的偏移
 *     byte 9..    payload
 *
 * 序号是这条链路唯一的「这块属于哪个时刻」的证据。没有它，重放和增量就会重叠、
 * 丢块也没人发现 —— 屏幕上表现就是同一段输出画两遍、或者字符带着上一行的残影。
 */
export const KIND_INCREMENT = 1
export const FRAME_HEADER_BYTES = 9

export function frameIncrement(seq: number, payload: Buffer): Buffer {
  const head = Buffer.allocUnsafe(FRAME_HEADER_BYTES)
  head[0] = KIND_INCREMENT
  head.writeBigUInt64BE(BigInt(seq), 1)
  return Buffer.concat([head, payload], FRAME_HEADER_BYTES + payload.length)
}

export interface PtySessionOptions {
  sid: string
  token: string
  cols: number
  rows: number
  shell: string
  /** 数据通道地址（含 token 与 node）。 */
  dataUrl: string
  log: (message: string) => void
  /** PTY 自己退出了（shell exit / EOF），交给上层清表。 */
  onExit: (sid: string) => void
}

export class PtySession {
  readonly sid: string
  readonly token: string
  /** relay 分配的全局编号，用于所有客户端显示同一个「终端 N」。 */
  index = 0
  cols: number
  rows: number
  pid = 0

  private readonly proc: pty.IPty
  private readonly opts: PtySessionOptions
  private readonly decoder = new StringDecoder('utf8')

  private ring: Buffer = Buffer.alloc(0)
  /** 输出字节流的总长度：每块输出按这个编号，客户端按序号去重、发现跳号就重新同步。 */
  private outSeq = 0
  private queue: { seq: number; buf: Buffer }[] = []
  private queued = 0
  private ws: WebSocket | null = null
  private closed = false
  private paused = false
  private reconnectTimer: NodeJS.Timeout | null = null
  private pumpTimer: NodeJS.Timeout | null = null
  private reconnectDelay = 1000

  constructor(opts: PtySessionOptions) {
    this.opts = opts
    this.sid = opts.sid
    this.token = opts.token
    this.cols = opts.cols
    this.rows = opts.rows

    this.proc = pty.spawn(opts.shell, shellArgs(), {
      name: 'xterm-256color',
      cols: opts.cols,
      rows: opts.rows,
      cwd: process.env.HOME || process.env.USERPROFILE || process.cwd(),
      env: childEnv(),
      // null 表示要原始字节：终端里什么都可能有，别在中间做 utf8 解码。
      encoding: null
    } as pty.IPtyForkOptions)
    this.pid = this.proc.pid

    this.proc.onData((data: string | Buffer) => this.onPtyData(data))
    this.proc.onExit(() => this.finish('eof'))

    this.opts.log(`会话 ${short(this.sid)} 建立 pid=${this.pid} ${opts.cols}x${opts.rows}`)
    this.connectData()
  }

  get isClosed(): boolean {
    return this.closed
  }

  /**
   * 新 viewer 的起点序号。
   *
   * 不给历史字节 —— 原始字节尾巴从半条转义序列开始，写进空屏必然错位。
   * 只把「从这一刻起」告诉客户端，然后靠 requestRepaint() 让应用自己重画一屏。
   */
  snapshotBase(): number {
    return this.outSeq
  }

  /**
   * 让 PTY 里跑的应用重画当前一屏。
   *
   * 不往终端里塞任何字符（那等于替用户敲键盘），只把窗口尺寸抖动一行再抖回来：
   * 内核会发 SIGWINCH，zsh 的 zle、vim、htop、claude 都会据此整屏重绘。
   */
  requestRepaint(): void {
    if (this.closed) return
    if (this.rows <= 2) return
    try {
      this.proc.resize(this.cols, this.rows - 1)
      this.proc.resize(this.cols, this.rows)
    } catch {
      // PTY 已经没了
    }
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return
    this.cols = clamp(cols, 2, 1000, this.cols)
    this.rows = clamp(rows, 2, 500, this.rows)
    try {
      this.proc.resize(this.cols, this.rows)
    } catch {
      // PTY 已经没了
    }
  }

  close(): void {
    this.finish('closed')
  }

  // ------------------------------------------------------------ PTY 读方向

  private onPtyData(data: string | Buffer): void {
    if (this.closed) return
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')

    this.ring = Buffer.concat([this.ring, chunk])
    if (this.ring.length > RING_BYTES) {
      this.ring = this.ring.subarray(this.ring.length - RING_BYTES)
    }

    const seq = this.outSeq
    this.outSeq += chunk.length
    this.queue.push({ seq, buf: chunk })
    this.queued += chunk.length
    // 慢链路下宁可丢最老的输出，也不能把宿主的内存吃穿。
    while (this.queued > QUEUE_HIGH * 2 && this.queue.length > 1) {
      const dropped = this.queue.shift()
      this.queued -= dropped ? dropped.buf.length : 0
    }
    if (this.queued > QUEUE_HIGH) this.pausePty()
    this.flush()
  }

  private pausePty(): void {
    if (this.paused || this.closed) return
    this.paused = true
    try {
      this.proc.pause()
    } catch {
      // 已经没了
    }
  }

  private resumePty(): void {
    if (!this.paused || this.closed) return
    this.paused = false
    try {
      this.proc.resume()
    } catch {
      // 已经没了
    }
  }

  // ------------------------------------------------------------ 数据通道

  private connectData(): void {
    if (this.closed) return

    const ws = new WebSocket(this.opts.dataUrl, {
      maxPayload: 32 * 1024 * 1024,
      handshakeTimeout: 10_000
    })
    this.ws = ws

    ws.on('open', () => {
      this.reconnectDelay = 1000
      this.opts.log(`会话 ${short(this.sid)} 数据通道已连`)
      this.flush()
    })

    ws.on('message', (data: WebSocket.RawData) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer)
      this.writePty(buf)
    })

    ws.on('error', () => {
      // close 一定会跟着来，重连逻辑只放在 close 里，免得双份。
    })

    ws.on('close', () => {
      if (this.ws === ws) this.ws = null
      if (this.closed) return
      const delay = this.reconnectDelay
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10_000)
      this.reconnectTimer = setTimeout(() => this.connectData(), delay)
      this.reconnectTimer.unref?.()
    })
  }

  private writePty(buf: Buffer): void {
    if (this.closed) return
    try {
      this.proc.write(this.decoder.write(buf))
    } catch {
      // 写不进去就是 PTY 没了，onExit 会收拾
    }
  }

  /** 把攒下的输出尽量推出去；推不动就靠 20ms 后重试。 */
  private flush(): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.schedulePump()
      return
    }
    while (this.queue.length > 0) {
      if (ws.bufferedAmount > WS_BUSY_BYTES) {
        this.schedulePump()
        return
      }
      const item = this.queue.shift()
      if (!item) break
      this.queued -= item.buf.length
      try {
        ws.send(frameIncrement(item.seq, item.buf))
      } catch {
        // 发失败就当丢了，重连后靠快照补
      }
    }

    if (this.paused && this.queued < QUEUE_LOW) this.resumePty()
    if (this.queued > 0) this.schedulePump()
  }

  private schedulePump(): void {
    if (this.pumpTimer || this.closed) return
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null
      this.flush()
    }, 20)
    this.pumpTimer.unref?.()
  }

  // ------------------------------------------------------------ 收尾

  private finish(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.opts.log(`会话 ${short(this.sid)} 结束（${reason}）`)

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer)
      this.pumpTimer = null
    }
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.close()
      } catch {
        // 已经关了
      }
    }
    try {
      this.proc.kill()
    } catch {
      // 已经退出
    }
    this.opts.onExit(this.sid)
  }
}

function shellArgs(): string[] {
  // 登录 shell 才读 ~/.zprofile，用户的环境变量和 PATH 才在。
  return process.platform === 'win32' ? [] : ['-l']
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  // 宿主是拿 Electron 当 Node 跑的，这个变量不能传给用户的 shell。
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.TERM_PROGRAM = 'rpty'
  // 设置里开了终端代理就往环境里塞（只影响新开的会话）：
  // 终端里 git clone / curl 走它，而不是靠用户每次手敲 export。
  Object.assign(env, proxyEnv())
  return env
}

export function clamp(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

export function short(sid: string): string {
  return sid.slice(0, 8)
}

/** 默认 shell：和 Python 版一致，Windows 用系统自带的 PowerShell。 */
export function defaultShell(): string {
  if (process.env.RPTY_SHELL) return process.env.RPTY_SHELL
  // Windows 上 node-pty 走 ConPTY，PowerShell 比 cmd.exe 更适合当交互终端。
  if (process.platform === 'win32') return 'powershell.exe'
  return process.env.SHELL || '/bin/zsh'
}
