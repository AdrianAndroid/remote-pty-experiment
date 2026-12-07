/**
 * 宿主本体：一条到 relay /agent 的信令长连接，按指令开/关真 PTY。
 *
 * 协议与 `agent/rpty_agent.py` 一一对应（信令字段名不能改，两端要能互换）：
 *   上行 HELLO / SESSION_LIST / SESSION_CREATED / SESSION_SNAPSHOT / ERROR / PONG / HOST_EXIT
 *   下行 SESSION_CREATE / SESSION_CLOSE / SESSION_RESIZE / VIEWER_JOINED / CTL_ONLINE / PING
 */

import { hostname } from 'node:os'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import WebSocket from 'ws'
import {
  registryDir,
  registryPath,
  sockPath,
  type AgentIdentity
} from './identity'
import { LocalEndpoint } from './local-endpoint'
import { PtySession, clamp, defaultShell, short } from './session'

/** 一个宿主最多挂多少个会话；再多就是异常使用，直接拒。 */
const MAX_SESSIONS = 32

export interface AgentOptions {
  relay: string
  token: string
  identity: AgentIdentity
  log: (message: string) => void
}

export class Agent {
  /** 心跳探测间隔：每 10s 发一次 ws ping，relay 的 pong 回来说明链路还活着。 */
  private static readonly HEARTBEAT_EVERY_MS = 10_000
  /** 超过这么久一个字节都没收到，就当连接已经死了，主动断开重连。 */
  private static readonly HEARTBEAT_DEAD_MS = 40_000

  readonly relay: string
  readonly token: string
  readonly identity: AgentIdentity
  readonly startedAt = Math.floor(Date.now() / 1000)

  private readonly log: (message: string) => void
  private readonly sessions = new Map<string, PtySession>()
  private readonly local: LocalEndpoint
  private ws: WebSocket | null = null
  private backoff = 1000
  private seq = 0
  private stopped = false
  private reconnectTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private lastSeenAt = 0
  private readonly hostname = hostname()

  constructor(opts: AgentOptions) {
    this.relay = opts.relay.replace(/\/+$/, '')
    this.token = opts.token
    this.identity = opts.identity
    this.log = opts.log
    this.local = new LocalEndpoint({
      sockFile: sockPath(this.identity.node),
      identity: () => ({
        node: this.identity.node,
        name: this.identity.name,
        hostname: this.hostname,
        started_at: this.startedAt,
        sessions: this.liveSessions().length
      }),
      log: this.log
    })
  }

  async start(): Promise<void> {
    this.writeRegistration()
    await this.local.start()
    this.log(`本地端点就绪 ${sockPath(this.identity.node)}`)
    this.connectSignal()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // 先告别再断电：relay 立刻清掉本机标签，另一端不用等离线超时。
    this.send({ type: 'HOST_EXIT', node: this.identity.node })
    await new Promise((resolve) => setTimeout(resolve, 150))
    for (const session of this.sessions.values()) session.close()
    this.sessions.clear()
    this.dropSignal()
    this.local.stop()
    for (const path of [sockPath(this.identity.node), registryPath(this.identity.node)]) {
      try {
        unlinkSync(path)
      } catch {
        // 不在了
      }
    }
  }

  // ------------------------------------------------------------ 注册

  private writeRegistration(): void {
    try {
      mkdirSync(registryDir(), { recursive: true })
      writeFileSync(
        registryPath(this.identity.node),
        JSON.stringify(
          {
            node: this.identity.node,
            name: this.identity.name,
            hostname: this.hostname,
            pid: process.pid,
            started_at: this.startedAt,
            sock: sockPath(this.identity.node)
          },
          null,
          2
        ),
        'utf8'
      )
    } catch (err) {
      this.log(`注册文件写不进去：${(err as Error).message}`)
    }
  }

  // ------------------------------------------------------------ 信令

  private signalUrl(): string {
    return `${this.relay}/agent?node=${encodeURIComponent(this.identity.node)}&token=${encodeURIComponent(this.token)}`
  }

  private dataUrl(dataToken: string): string {
    return (
      `${this.relay}/d/${encodeURIComponent(dataToken)}` +
      `?role=agent&node=${encodeURIComponent(this.identity.node)}&token=${encodeURIComponent(this.token)}`
    )
  }

  private connectSignal(): void {
    if (this.stopped) return

    const ws = new WebSocket(this.signalUrl(), {
      maxPayload: 32 * 1024 * 1024,
      handshakeTimeout: 15_000
    })
    this.ws = ws

    ws.on('open', () => {
      this.backoff = 1000
      this.log(`已连上 relay ${this.relay}（node=${this.identity.node}）`)
      this.send({ type: 'HELLO', node_id: this.identity.node, name: this.identity.name, platform: process.platform })
      this.sendSessionList()
      this.startHeartbeat(ws)
    })

    ws.on('pong', () => {
      this.lastSeenAt = Date.now()
    })

    ws.on('message', (raw: WebSocket.RawData) => {
      this.lastSeenAt = Date.now()
      let message: Record<string, unknown>
      try {
        message = JSON.parse(raw.toString()) as Record<string, unknown>
      } catch {
        return
      }
      this.dispatch(message)
    })

    ws.on('error', (err) => {
      this.log(`信令连接异常：${err.message}`)
    })

    ws.on('close', () => {
      if (this.ws === ws) this.ws = null
      this.stopHeartbeat()
      if (this.stopped) return
      const delay = this.backoff
      this.backoff = Math.min(this.backoff * 2, 30_000)
      this.log(`${(delay / 1000).toFixed(1)}s 后重连 relay`)
      this.reconnectTimer = setTimeout(() => this.connectSignal(), delay)
      this.reconnectTimer.unref?.()
    })
  }

  private dropSignal(): void {
    const ws = this.ws
    this.ws = null
    this.stopHeartbeat()
    if (!ws) return
    try {
      ws.close()
    } catch {
      // 已经断了
    }
  }

  // 半开连接（对端进程没了、NAT 掉了）时 'close' 事件可能永远不来：
  // 进程还在、socket 还在，但 relay 早已把我们踢掉，界面就停在「已连上」的假状态。
  // 靠 ping/pong 往返探测：连续 HEARTBEAT_DEAD_MS 收不到任何数据就主动断掉重连。
  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat()
    this.lastSeenAt = Date.now()
    const tick = setInterval(() => {
      if (this.ws !== ws) {
        this.stopHeartbeat()
        return
      }
      if (Date.now() - this.lastSeenAt > Agent.HEARTBEAT_DEAD_MS) {
        this.log(`${Math.round(Agent.HEARTBEAT_DEAD_MS / 1000)}s 没收到 relay 任何数据，判定连接已死，主动重连`)
        this.stopHeartbeat()
        try {
          ws.terminate()
        } catch {
          // ignore
        }
        return
      }
      try {
        ws.ping()
      } catch {
        // ignore
      }
    }, Agent.HEARTBEAT_EVERY_MS)
    tick.unref?.()
    this.heartbeatTimer = tick
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private send(payload: Record<string, unknown>): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      // 断了，重连后靠 SESSION_LIST 补齐
    }
  }

  private sendSessionList(): void {
    this.send({
      type: 'SESSION_LIST',
      node: this.identity.node,
      hostname: this.identity.name,
      platform: process.platform,
      sessions: this.liveSessions().map((session) => ({
        session_id: session.sid,
        data_token: session.token,
        cols: session.cols,
        rows: session.rows,
        index: session.index
      }))
    })
  }

  private liveSessions(): PtySession[] {
    return [...this.sessions.values()].filter((session) => !session.isClosed)
  }

  // ------------------------------------------------------------ 指令

  private dispatch(message: Record<string, unknown>): void {
    const kind = typeof message.type === 'string' ? message.type : ''
    switch (kind) {
      case 'SESSION_CREATE':
        this.onCreate(message)
        break
      case 'SESSION_CLOSE':
        this.onClose(String(message.session_id ?? ''))
        break
      case 'SESSION_RESIZE': {
        const session = this.sessions.get(String(message.session_id ?? ''))
        if (session) session.resize(clamp(message.cols, 2, 1000, session.cols), clamp(message.rows, 2, 500, session.rows))
        break
      }
      case 'VIEWER_JOINED':
        this.onViewerJoined(message)
        break
      case 'CTL_ONLINE':
        // 控制端刚连上，收不到之前的列表，补一份。
        this.sendSessionList()
        break
      case 'PING':
        this.send({ type: 'PONG', at: Math.floor(Date.now() / 1000) })
        break
      default:
        break
    }
  }

  private onCreate(message: Record<string, unknown>): void {
    const sid = String(message.session_id ?? '')
    const dataToken = String(message.data_token ?? '')
    if (!sid || !dataToken) {
      this.send({ type: 'ERROR', code: 'bad_request', message: '缺少 session_id 或 data_token' })
      return
    }

    const existing = this.sessions.get(sid)
    if (existing && !existing.isClosed) {
      // 幂等：控制端重连会用同一个 session_id 再要一次，绝不能新建 PTY。
      this.log(`会话 ${short(sid)} 已存在，按重连处理`)
      this.send({
        type: 'SESSION_CREATED',
        session_id: sid,
        data_token: existing.token,
        pid: existing.pid,
        title: 'reconnect'
      })
      return
    }
    if (existing) this.sessions.delete(sid)

    if (this.liveSessions().length >= MAX_SESSIONS) {
      this.send({ type: 'ERROR', code: 'too_many', message: '会话数超过上限' })
      return
    }

    const shell = String(message.shell || '') || defaultShell()
    const cols = clamp(message.cols, 2, 1000, 80)
    const rows = clamp(message.rows, 2, 500, 24)

    let session: PtySession
    try {
      session = new PtySession({
        sid,
        token: dataToken,
        cols,
        rows,
        shell,
        dataUrl: this.dataUrl(dataToken),
        log: this.log,
        onExit: (id) => this.dropSession(id)
      })
    } catch (err) {
      this.log(`创建 PTY 失败：${(err as Error).message}`)
      this.send({ type: 'ERROR', code: 'pty_failed', message: (err as Error).message })
      return
    }

    // 编号由 relay 全局分配；老 relay 不回 index 时本地兜底。
    const index = Number(message.index)
    if (Number.isInteger(index) && index > 0) {
      session.index = index
    } else {
      this.seq += 1
      session.index = this.seq
    }
    this.sessions.set(sid, session)

    this.send({
      type: 'SESSION_CREATED',
      session_id: sid,
      data_token: dataToken,
      pid: session.pid,
      title: shell.split(/[\\/]/).pop() || shell
    })
    this.sendSessionList()
  }

  private onViewerJoined(message: Record<string, unknown>): void {
    const dataToken = String(message.data_token ?? '')
    const cid = String(message.cid ?? '')
    if (!cid) return

    // resume：这块屏幕上已经有画面（重连 / 换 token 重订阅），只要增量。
    // 把 256KB 环形缓冲重新喂给一个正在跑的 TUI（vim / claude / htop），
    // 放进去的是半截转义流，画出来就是错位的残帧 —— 宁可不补。
    if (message.resume) {
      const live = this.liveSessions().find((session) => session.token === dataToken)
      this.log(
        `viewer ${cid} 复用画面（不补快照${live ? `，会话 ${short(live.sid)}` : ''}）`
      )
      return
    }

    const target = this.liveSessions().find((session) => session.token === dataToken)
    // 没有历史也要回一条空快照，否则 relay 那边这个 viewer 会一直等，增量全卡住。
    const payload: Record<string, unknown> = {
      type: 'SESSION_SNAPSHOT',
      cid,
      data_token: dataToken,
      data: ''
    }
    if (target) {
      payload.session_id = target.sid
      payload.data = target.snapshot().toString('base64')
      this.log(`给新 viewer ${cid} 补快照 ${target.snapshot().length} 字节（会话 ${short(target.sid)}）`)
    } else {
      this.log(`VIEWER_JOINED 找不到会话 token=${dataToken.slice(0, 8)}`)
    }
    this.send(payload)
  }

  private onClose(sid: string): void {
    const session = this.sessions.get(sid)
    if (!session) return
    this.sessions.delete(sid)
    session.close()
    this.sendSessionList()
  }

  private dropSession(sid: string): void {
    if (!this.sessions.has(sid)) return
    this.sessions.delete(sid)
    this.sendSessionList()
  }
}
