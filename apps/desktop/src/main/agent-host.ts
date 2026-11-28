/**
 * 宿主 sidecar 的生命周期。
 *
 * 应用本身就是「控制端 + 宿主」：主进程把打包进 app 的 agent.js 用
 * `ELECTRON_RUN_AS_NODE=1` 拉起（同一个 Electron 二进制，所以目标机器
 * 不需要 Node、不需要 Python），关窗时跟着退，崩了按 1s→30s 退避重拉。
 *
 * 日志写 userData/rpty-agent.log，出问题时用户能自己捞。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, statSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

const LOG_MAX_BYTES = 2 * 1024 * 1024

let child: ChildProcess | null = null
let restartTimer: NodeJS.Timeout | null = null
let backoff = 1000
let currentUrl = ''
let currentToken = ''
let stopping = false

export function agentEntry(): string {
  // 打包后是 app.asar/out/main/agent.js —— 和主进程同目录，asar 里能直接 require。
  return join(__dirname, 'agent.js')
}

function logFile(): string {
  return join(app.getPath('userData'), 'rpty-agent.log')
}

function writeLog(line: string): void {
  try {
    const file = logFile()
    mkdirSync(app.getPath('userData'), { recursive: true })
    try {
      if (statSync(file).size > LOG_MAX_BYTES) truncateSync(file, 0)
    } catch {
      // 还没有这个文件
    }
    appendFileSync(file, line)
  } catch {
    // 日志写不进去不影响主流程
  }
}

function start(): void {
  if (child || !currentUrl || !currentToken) return

  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.ELECTRON_NO_ATTACH_CONSOLE

  const proc = spawn(process.execPath, [agentEntry(), '--relay', currentUrl, '--token', currentToken], {
    env,
    // 打包后的 Electron 不是控制台程序，stdio 只能是 pipe，不能 inherit。
    stdio: ['pipe', 'pipe', 'pipe']
  })
  child = proc
  writeLog(`\n=== ${new Date().toISOString()} 启动宿主 pid=${proc.pid} relay=${currentUrl}\n`)

  proc.stdout?.on('data', (data: Buffer) => writeLog(data.toString()))
  proc.stderr?.on('data', (data: Buffer) => writeLog(data.toString()))

  proc.on('error', (err) => {
    writeLog(`宿主进程启动失败：${err.message}\n`)
  })

  proc.on('exit', (code, signal) => {
    writeLog(`=== 宿主退出 code=${code} signal=${signal}\n`)
    if (child === proc) child = null
    if (stopping) return
    // 配置还在就重拉：宿主挂掉不该让用户手动重启应用。
    const delay = backoff
    backoff = Math.min(backoff * 2, 30_000)
    restartTimer = setTimeout(() => {
      restartTimer = null
      start()
    }, delay)
    restartTimer.unref?.()
  })
}

/** 配置变了（换 relay / 换 token）就重启宿主；url 与 token 都没变就不动。 */
export function syncAgentHost(url: string, token: string): void {
  const nextUrl = (url || '').trim()
  const nextToken = (token || '').trim()
  if (nextUrl === currentUrl && nextToken === currentToken && (child || !nextUrl || !nextToken)) {
    return
  }
  stopAgentHost('配置更新')
  currentUrl = nextUrl
  currentToken = nextToken
  stopping = false
  backoff = 1000
  if (currentUrl && currentToken) start()
}

export function stopAgentHost(reason = '退出'): void {
  stopping = true
  if (restartTimer) {
    clearTimeout(restartTimer)
    restartTimer = null
  }
  const proc = child
  child = null
  if (!proc) return
  writeLog(`=== ${new Date().toISOString()} 停止宿主（${reason}）\n`)
  try {
    proc.stdin?.end()
    proc.kill('SIGTERM')
  } catch {
    // 已经没了
  }
  // 1.2s 还没退就硬杀：不能拖住应用退出。
  const timer = setTimeout(() => {
    try {
      proc.kill('SIGKILL')
    } catch {
      // 已经没了
    }
  }, 1200)
  timer.unref?.()
}

/** 宿主是否在跑，给界面显示状态用。 */
export function agentHostPid(): number | null {
  return child?.pid ?? null
}
