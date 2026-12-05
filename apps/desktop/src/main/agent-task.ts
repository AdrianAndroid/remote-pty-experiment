/**
 * 侧栏 Agent 的执行层：任务 → 工具调用 → 结果回灌，直到完成或触发边界。
 *
 * 这一层只做三件事：问模型要下一步、把命令交出去执行、把结果收回来。
 * 终端本身不在主进程里（PTY 在宿主 sidecar，画面在渲染层 xterm），
 * 所以取快照 / 写终端 / 弹确认都通过依赖注入回调，由渲染层应答。
 */

import type {
  AgentConfirmRequest,
  AgentStep,
  AgentTask,
  AgentTaskEvent,
  AgentTaskOptions
} from '../shared/ipc'
import { gateCommand } from '../shared/command-policy'
import { loadLocalServices } from './agent'
import { loadSettings } from './settings'

/** 循环上限：步数 / 时长 / token。任何一条触顶都立即熔断。 */
const MAX_STEPS = 12
const MAX_MS = 3 * 60 * 1000
const MAX_TOKENS = 60_000
/** 单条命令最长等多久（超过就认为进后台/长跑，释放锁继续）。 */
const COMMAND_TIMEOUT_MS = 60_000
/** 尾部稳定多久算命令结束。 */
const QUIET_MS = 700
const POLL_MS = 200

export interface TaskDeps {
  /** 取当前终端尾部文本 */
  capture(lines: number): Promise<string>
  /** 往终端写内容（不含回车时自己加） */
  write(data: string): Promise<{ ok: boolean; error?: string }>
  /** 弹确认，等用户点 */
  confirm(req: Omit<AgentConfirmRequest, 'id'>): Promise<boolean>
  /** 状态变化推给渲染层 */
  emit(event: AgentTaskEvent): void
}

interface ChatMsg {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

interface ModelReply {
  text: string
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>
  tokens: number
}

const running = new Map<string, { stop: boolean; task: AgentTask }>()
/** 正在等用户确认的回调：停止时要立刻放行，否则要干等 10 分钟超时。 */
const pendingConfirms = new Map<string, (ok: boolean) => void>()

function id(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function modelConfig(): { url: string; key: string; model: string } | null {
  const cfg = loadSettings().agent
  const local = cfg.apiKey ? null : loadLocalServices().newApi
  const raw = (cfg.baseUrl || local?.baseUrl || '').trim().replace(/\/+$/, '')
  const key = cfg.apiKey || local?.apiKey || ''
  const model = cfg.model || local?.model || ''
  if (!raw || !key || !model) return null
  const url = raw.endsWith('/chat/completions') ? raw : `${raw}/chat/completions`
  return { url, key, model }
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        '在当前终端执行一条 shell 命令，等它跑完并返回输出尾部。需要看文件、跑测试、构建时都用它。一次只跑一条，不要用 && 串联多件事。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '完整命令，单行' },
          why: { type: 'string', description: '一句话说明这条命令要干什么' }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_terminal',
      description: '读取当前终端最后若干行，用于确认上一条命令的结果或当前提示符状态。',
      parameters: {
        type: 'object',
        properties: { lines: { type: 'number', description: '行数，默认 40' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description: '任务目标已经达成或无法继续时调用，给出结论和下一步建议。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '结论：做了什么、结果如何' },
          ok: { type: 'boolean', description: '目标是否达成' }
        },
        required: ['summary']
      }
    }
  }
]

const SYSTEM = `你是 rpty 桌面客户端里的终端执行助手，直接操作用户的终端。
规则：
- 一次只调用一个工具，命令必须单行、非交互（不要 vim/top/less 这类会占住终端的程序）。
- 先看清楚再动手：不确定当前目录或文件是否存在时，先用 run_command 查。
- 命令失败要读输出找原因，再改，不要原样重跑同一条命令。
- 危险操作（删除、覆盖、强推、改系统配置）会被拦截或要求确认，不要试图绕过。
- 目标达成后必须调用 finish，不要自己编造"已完成"。`

async function callModel(messages: ChatMsg[], signal: AbortSignal): Promise<ModelReply> {
  const cfg = modelConfig()
  if (!cfg) throw new Error('先在设置里填 baseUrl、apiKey 和 model')
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cfg.model,
      stream: false,
      temperature: 0.2,
      tools: TOOLS,
      tool_choice: 'auto',
      messages
    }),
    signal
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    if (res.status === 401 || res.status === 403) throw new Error('密钥无效或没有该模型权限')
    throw new Error(body.slice(0, 200) || `模型服务返回 ${res.status}`)
  }
  const json = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
      }
    }>
    usage?: { total_tokens?: number }
  }
  const msg = json.choices?.[0]?.message
  const calls = (msg?.tool_calls ?? []).map((c) => {
    let args: Record<string, unknown> = {}
    try {
      args = JSON.parse(c.function.arguments || '{}') as Record<string, unknown>
    } catch {
      args = {}
    }
    return { id: c.id, name: c.function.name, args }
  })
  return { text: (msg?.content ?? '').trim(), calls, tokens: json.usage?.total_tokens ?? 0 }
}

/** 命令写下去之后，等终端安静下来再取尾部。 */
async function runInTerminal(command: string, deps: TaskDeps): Promise<{ output: string; ms: number }> {
  const started = Date.now()
  await deps.write(`${command}\r`)
  let last = ''
  let changed = false
  let quietSince = 0
  while (Date.now() - started < COMMAND_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS))
    const tail = await deps.capture(80).catch(() => '')
    if (tail !== last) {
      last = tail
      changed = true
      quietSince = Date.now()
      continue
    }
    if (changed && Date.now() - quietSince >= QUIET_MS) break
    if (!changed && Date.now() - started > 3000) break
  }
  const tail = await deps.capture(80).catch(() => '')
  return { output: tail.split('\n').slice(-45).join('\n'), ms: Date.now() - started }
}

function stepOf(kind: AgentStep['kind'], command: string, reason: string): AgentStep {
  return { id: id('step'), kind, command, reason, startedAt: Date.now() }
}

export function stopTask(taskId: string): void {
  const entry = running.get(taskId)
  if (entry) entry.stop = true
  const pending = pendingConfirms.get(taskId)
  if (pending) {
    pendingConfirms.delete(taskId)
    pending(false)
  }
}

export function stopAllTasks(): void {
  for (const entry of running.values()) entry.stop = true
}

export async function startTask(options: AgentTaskOptions, deps: TaskDeps): Promise<string> {
  const cfg = modelConfig()
  if (!cfg) throw new Error('先在设置里填 baseUrl、apiKey 和 model')

  const task: AgentTask = {
    id: id('task'),
    sessionKey: options.sessionKey,
    leafId: options.leafId,
    goal: options.goal,
    status: 'running',
    steps: [],
    tokens: 0,
    cost: null,
    startedAt: Date.now()
  }
  const entry = { stop: false, task }
  running.set(task.id, entry)
  deps.emit({ taskId: task.id, task })

  const abort = new AbortController()
  void (async () => {
    const push = (): void => deps.emit({ taskId: task.id, task })
    const end = (status: AgentTask['status'], note?: string): void => {
      task.status = status
      task.note = note
      task.endedAt = Date.now()
      running.delete(task.id)
      push()
    }

    // 目标 + 约束独立成字段，压缩历史时也不会丢。
    const messages: ChatMsg[] = [
      { role: 'system', content: SYSTEM },
      {
        role: 'user',
        content: [
          `目标：${options.goal}`,
          `终端归属：${options.owned ? '本机' : '对方共享（每步都要确认）'}`,
          `只读会话：${options.readOnly ? '是（禁止任何写入）' : '否'}`,
          '请一步一步执行，直到调用 finish。'
        ].join('\n')
      }
    ]

    const startedAt = Date.now()
    let lastCommand = ''
    let repeat = 0

    try {
      for (let i = 0; i < MAX_STEPS; i += 1) {
        if (entry.stop) return end('aborted', '用户停止')
        if (Date.now() - startedAt > MAX_MS) return end('failed', '超过 3 分钟，预算熔断')
        if (task.tokens > MAX_TOKENS) return end('failed', '超过 token 预算，熔断')

        // 每步开头都带上终端现状：模型不用猜。
        const tail = await deps.capture(options.contextLines || 60).catch(() => '')
        const turn: ChatMsg[] = [
          ...messages,
          { role: 'user', content: `当前终端最后若干行：\n${tail.slice(-6000) || '（空）'}` }
        ]
        const reply = await callModel(turn, abort.signal)
        task.tokens += reply.tokens
        push()
        if (entry.stop) return end('aborted', '用户停止')

        if (reply.calls.length === 0) {
          // 没调工具，就是一句结论；仍算完成，但文本要让用户看见。
          deps.emit({ taskId: task.id, text: reply.text || '（模型没有给出内容）' })
          return end('done', reply.text ? undefined : '模型未调用工具')
        }

        for (const call of reply.calls) {
          if (entry.stop) return end('aborted', '用户停止')
          messages.push({
            role: 'assistant',
            content: reply.text || '',
            tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }]
          })

          if (call.name === 'finish') {
            const summary = String(call.args.summary ?? '完成')
            deps.emit({ taskId: task.id, text: summary })
            messages.push({ role: 'tool', tool_call_id: call.id, content: '已记录' })
            return end(call.args.ok === false ? 'failed' : 'done', summary)
          }

          if (call.name === 'read_terminal') {
            const lines = Math.max(10, Math.min(200, Number(call.args.lines) || 40))
            const out = await deps.capture(lines).catch(() => '')
            const step = stepOf('read', '', `读 ${lines} 行`)
            step.output = out.split('\n').slice(-12).join('\n')
            step.endedAt = Date.now()
            task.steps.push(step)
            push()
            messages.push({ role: 'tool', tool_call_id: call.id, content: out.slice(-6000) || '（空）' })
            continue
          }

          if (call.name !== 'run_command') {
            messages.push({ role: 'tool', tool_call_id: call.id, content: `未知工具 ${call.name}` })
            continue
          }

          const command = String(call.args.command ?? '').trim()
          const why = String(call.args.why ?? '').trim()
          if (!command) {
            messages.push({ role: 'tool', tool_call_id: call.id, content: '命令为空' })
            continue
          }

          // 重复命令熔断：同一条命令连续两次，多半是模型在原地打转。
          if (command === lastCommand) repeat += 1
          else {
            repeat = 0
            lastCommand = command
          }
          if (repeat >= 1) return end('failed', '同一条命令重复执行，已熔断')

          const gate = gateCommand(command, { readOnly: options.readOnly, owned: options.owned })
          const verdict = gate.verdict

          if (gate.action === 'reject') {
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: '当前是只读会话，这条命令会写终端/改文件，已拒绝。请改用只读方式查看。'
            })
            const step = stepOf('note', command, '只读会话拒绝')
            step.endedAt = Date.now()
            task.steps.push(step)
            push()
            continue
          }

          const auto = gate.action === 'run'
          if (!auto) {
            task.status = 'awaiting-confirm'
            push()
            const approved = await new Promise<boolean>((resolve) => {
              pendingConfirms.set(task.id, resolve)
              deps
                .confirm({
                  taskId: task.id,
                  command,
                  reason: verdict.reason || why || '需要确认',
                  risk: verdict.risk,
                  owned: options.owned
                })
                .then((ok) => {
                  if (pendingConfirms.delete(task.id)) resolve(ok)
                })
                .catch(() => {
                  if (pendingConfirms.delete(task.id)) resolve(false)
                })
            })
            task.status = 'running'
            push()
            if (!approved) {
              messages.push({
                role: 'tool',
                tool_call_id: call.id,
                content: '用户拒绝了这条命令。不要重试同一条，换个做法或直接 finish 说明卡点。'
              })
              const step = stepOf('note', command, '用户拒绝')
              step.endedAt = Date.now()
              task.steps.push(step)
              push()
              continue
            }
          }

          const step = stepOf('command', command, verdict.reason || why)
          step.risk = verdict.risk
          step.auto = auto
          task.steps.push(step)
          push()

          const result = await runInTerminal(command, deps)
          step.output = result.output.split('\n').slice(-15).join('\n')
          step.endedAt = Date.now()
          push()
          messages.push({ role: 'tool', tool_call_id: call.id, content: result.output.slice(-6000) || '（无输出）' })
        }
      }
      end('failed', `超过 ${MAX_STEPS} 步仍没完成，已停手`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      deps.emit({ taskId: task.id, error: msg })
      end('failed', msg)
    }
  })()

  return task.id
}