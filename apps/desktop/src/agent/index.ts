/**
 * 宿主进程入口。
 *
 * 由应用主进程用 `ELECTRON_RUN_AS_NODE=1 process.execPath out/main/agent.js` 拉起：
 * 目标机器上不需要装 python3、不需要 pip、也不需要单独装一个 agent 包 ——
 * 装一个应用就有终端能力。
 *
 * 也可以手动跑：`node out/main/agent.js --relay wss://host --token xxx`。
 */

import { Agent } from './agent'
import { resolveIdentity } from './identity'

function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`)
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1]
  const inline = process.argv.find((item) => item.startsWith(`--${name}=`))
  return inline ? inline.slice(name.length + 3) : ''
}

function log(message: string): void {
  const time = new Date().toISOString().replace('T', ' ').slice(0, 19)
  process.stdout.write(`${time} ${message}\n`)
}

async function main(): Promise<void> {
  const relay = arg('relay') || process.env.RPTY_RELAY || process.env.RPty_RELAY || ''
  const token = arg('token') || process.env.RPTY_TOKEN || process.env.RPty_TOKEN || ''
  const node = arg('node') || process.env.RPTY_NODE || ''
  const name = arg('name') || process.env.RPTY_NAME || ''

  if (!relay || !token) {
    log('启动失败：需要 --relay 与 --token（或 RPTY_RELAY / RPTY_TOKEN）')
    process.exit(2)
  }

  const identity = resolveIdentity(node, name)
  const agent = new Agent({ relay, token, identity, log })
  await agent.start()

  let stopping = false
  const shutdown = (reason: string): void => {
    if (stopping) return
    stopping = true
    log(`收到退出信号（${reason}），正在收尾`)
    void agent.stop().finally(() => process.exit(0))
    // 收尾卡住也不能拖着：1.5s 后强退，PTY 会跟着 SIGHUP 走。
    setTimeout(() => process.exit(0), 1500).unref()
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  // 应用崩了 / 被强杀时 stdin 会断，跟着退，别留孤儿进程占着 node id。
  process.stdin.on('end', () => shutdown('parent gone'))
  process.stdin.on('close', () => shutdown('parent gone'))
  process.stdin.resume()

  log(`宿主已启动：node=${identity.node} name=${identity.name} relay=${relay}`)
}

void main().catch((err: unknown) => {
  log(`启动失败：${err instanceof Error ? err.stack || err.message : String(err)}`)
  process.exit(1)
})
