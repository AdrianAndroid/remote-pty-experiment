/**
 * 本地端点：`<node>.sock` 上只回答一句「我是谁」。
 *
 * 控制端不猜主机名，连这个 socket 问一次就确定「这台机器的宿主是谁」，
 * 认领是事实而不是推断。协议一行 JSON 进、一行 JSON 出。
 */

import { createServer, type Server, type Socket } from 'node:net'

export interface WhoAmI {
  ok: true
  node: string
  name: string
  hostname: string
  pid: number
  started_at: number
  sessions: number
  version: 1
}

export interface LocalEndpointOptions {
  sockFile: string
  identity: () => Omit<WhoAmI, 'ok' | 'version' | 'pid'>
  log: (message: string) => void
}

export class LocalEndpoint {
  private server: Server | null = null
  private readonly opts: LocalEndpointOptions

  constructor(opts: LocalEndpointOptions) {
    this.opts = opts
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((socket) => this.handle(socket))
      this.server = server
      server.on('error', (err) => {
        this.opts.log(`本地端点启动失败：${err.message}`)
        resolve()
      })
      server.listen(this.opts.sockFile, () => {
        resolve()
      })
    })
  }

  stop(): void {
    const server = this.server
    this.server = null
    if (!server) return
    try {
      server.close()
    } catch {
      // 已经关了
    }
  }

  private handle(socket: Socket): void {
    let buffer = ''
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      socket.destroy()
    }
    const timer = setTimeout(finish, 3000)
    timer.unref?.()

    socket.setEncoding('utf8')
    socket.on('error', () => {
      clearTimeout(timer)
      finish()
    })
    socket.on('close', () => clearTimeout(timer))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const nl = buffer.indexOf('\n')
      if (nl < 0 && buffer.length < 4096) return
      clearTimeout(timer)

      let op = 'whoami'
      try {
        const parsed = JSON.parse((nl >= 0 ? buffer.slice(0, nl) : buffer) || '{}') as {
          op?: unknown
        }
        if (parsed && typeof parsed.op === 'string') op = parsed.op
      } catch {
        op = 'whoami'
      }

      const info = this.opts.identity()
      const payload =
        op === 'whoami'
          ? { ok: true, ...info, pid: process.pid, version: 1 }
          : { ok: false, error: `unknown op ${op}` }
      try {
        socket.write(`${JSON.stringify(payload)}\n`)
      } catch {
        // 对面已经断了，无所谓
      }
      finish()
    })
  }
}
