/**
 * 右侧 Agent 侧栏。
 *
 * v2：从「只会说」变成「能动手」——一句话就是目标，主进程跑工具循环，
 * 这里负责显示任务卡、在执行前把危险命令拦下来问一句。
 *
 * 主进程读不到 xterm，所以取快照 / 写终端 / 弹确认三个动作由本组件应答。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AgentConfirmRequest,
  AgentInfo,
  AgentMessage,
  AgentStep,
  AgentTask
} from '../../../shared/ipc'
import { readTerminalTail } from '../lib/terminal-registry'

interface AgentPanelProps {
  sessionKey: string
  leafId: string
  title: string
  owned: boolean
  readOnly: boolean
  toggleSignal: number
  onNotice: (text: string) => void
}

function inline(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
  return parts.map((p, i) => {
    if (p.startsWith('`') && p.endsWith('`')) return <code key={i}>{p.slice(1, -1)}</code>
    if (p.startsWith('**') && p.endsWith('**')) return <strong key={i}>{p.slice(2, -2)}</strong>
    return <span key={i}>{p}</span>
  })
}

const STATUS_LABEL: Record<AgentTask['status'], string> = {
  running: '执行中',
  'awaiting-confirm': '等你确认',
  'awaiting-user': '等你处理',
  done: '完成',
  aborted: '已停止',
  failed: '失败'
}

function riskLabel(step: AgentStep): string {
  if (step.kind === 'read') return '读'
  if (step.kind === 'note') return '拦'
  if (step.risk === 'danger') return '危险'
  if (step.risk === 'write') return '写'
  return '只读'
}

export function AgentPanel({
  sessionKey,
  leafId,
  title,
  owned,
  readOnly,
  toggleSignal,
  onNotice
}: AgentPanelProps): React.JSX.Element {
  const [info, setInfo] = useState<AgentInfo | null>(null)
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [tasks, setTasks] = useState<AgentTask[]>([])
  const [input, setInput] = useState('')
  const [activeId, setActiveId] = useState('')
  const [confirmReq, setConfirmReq] = useState<AgentConfirmRequest | null>(null)
  const [error, setError] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const [width, setWidth] = useState(340)
  const listRef = useRef<HTMLDivElement | null>(null)
  const readOnlyRef = useRef(readOnly)
  const activeRef = useRef('')
  const tasksRef = useRef<AgentTask[]>([])

  readOnlyRef.current = readOnly
  activeRef.current = activeId
  tasksRef.current = tasks

  useEffect(() => {
    void window.rpty.agentInfo().then((v) => {
      setInfo(v)
      setCollapsed(v.collapsed)
      setWidth(v.width)
    })
  }, [])

  const firstToggle = useRef(true)
  useEffect(() => {
    if (firstToggle.current) {
      firstToggle.current = false
      return
    }
    setCollapsed((v) => {
      const next = !v
      void window.rpty.updateSettings({ agent: { collapsed: next } })
      return next
    })
  }, [toggleSignal])

  // 切标签 = 换会话。任务卡跟着标签走，不串台。
  useEffect(() => {
    setActiveId('')
    setConfirmReq(null)
    setError('')
    setTasks([])
    void window.rpty.agentHistory('load', sessionKey).then(setMessages)
  }, [sessionKey])

  /** 主进程要终端快照：直接读 xterm 滚动缓冲。 */
  useEffect(() => {
    const off = window.rpty.onAgentCapture((req) => {
      const text = readTerminalTail(req.leafId, req.lines || 200)
      window.rpty.replyAgentCapture(req.id, text)
    })
    return off
  }, [])

  /** 主进程要写终端：只读会话在这里再挡一道（主进程挡命令，这里兜底）。 */
  useEffect(() => {
    const off = window.rpty.onAgentWrite((req) => {
      if (readOnlyRef.current) {
        window.rpty.replyAgentWrite(req.id, false, '只读模式禁止写入')
        return
      }
      window.rpty.write(req.leafId, req.data)
      window.rpty.replyAgentWrite(req.id, true)
    })
    return off
  }, [])

  useEffect(() => {
    const off = window.rpty.onAgentConfirm((req) => setConfirmReq(req))
    return off
  }, [])

  useEffect(() => {
    const off = window.rpty.onAgentTaskEvent((event) => {
      if (event.task) {
        const task = event.task
        setTasks((list) => {
          const i = list.findIndex((t) => t.id === task.id)
          if (i < 0) return [...list, task]
          const next = list.slice()
          next[i] = task
          return next
        })
        if (task.status !== 'running' && task.status !== 'awaiting-confirm') {
          setActiveId((cur) => (cur === task.id ? '' : cur))
          setConfirmReq((c) => (c && c.taskId === task.id ? null : c))
        }
      }
      if (event.text) {
        const text = event.text
        setMessages((list) => {
          const next = [...list, { role: 'assistant' as const, content: text, ts: Date.now() }]
          void window.rpty.agentHistory('save', sessionKey, next)
          return next
        })
      }
      if (event.error) setError(event.error)
    })
    return off
  }, [sessionKey])

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, tasks, confirmReq])

  const send = useCallback((): void => {
    const text = input.trim()
    if (!text || activeRef.current) return
    setError('')
    setInput('')
    const now = Date.now()
    setMessages((list) => {
      const next = [...list, { role: 'user' as const, content: text, ts: now }]
      void window.rpty.agentHistory('save', sessionKey, next)
      return next
    })
    void window.rpty
      .agentTaskStart({
        sessionKey,
        leafId,
        goal: text,
        readOnly,
        owned,
        contextLines: info?.contextLines ?? 300
      })
      .then(({ taskId, error: err }) => {
        if (err || !taskId) {
          setError(err || '任务没有启动')
          return
        }
        setActiveId(taskId)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }, [input, sessionKey, leafId, readOnly, owned, info])

  /** 停止 = 先 Ctrl-C 打断正在跑的命令，再让循环收手。 */
  const stop = useCallback((): void => {
    const id = activeRef.current
    if (!id) return
    const task = tasksRef.current.find((t) => t.id === id)
    const running = task?.steps.some((s) => !s.endedAt && s.kind === 'command')
    if (running) window.rpty.write(leafId, '\x03')
    void window.rpty.agentTaskStop(id)
  }, [leafId])

  const clear = useCallback((): void => {
    if (activeRef.current) stop()
    setMessages([])
    setTasks([])
    void window.rpty.agentHistory('clear', sessionKey)
  }, [stop, sessionKey])

  const answerConfirm = useCallback(
    (approved: boolean): void => {
      if (!confirmReq) return
      window.rpty.replyAgentConfirm(confirmReq.id, approved)
      setConfirmReq(null)
      onNotice(approved ? '已允许执行' : '已拒绝这条命令')
    },
    [confirmReq, onNotice]
  )

  const persistView = useCallback((nextWidth: number, nextCollapsed: boolean): void => {
    void window.rpty.updateSettings({ agent: { width: nextWidth, collapsed: nextCollapsed } })
  }, [])

  const startResize = useCallback(
    (event: React.PointerEvent): void => {
      event.preventDefault()
      const startX = event.clientX
      const startW = width
      let latest = width
      const move = (e: PointerEvent): void => {
        latest = Math.min(520, Math.max(280, startW - (e.clientX - startX)))
        setWidth(latest)
      }
      const up = (): void => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        persistView(latest, collapsed)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    },
    [width, collapsed, persistView]
  )

  if (collapsed) {
    return (
      <aside className="agent agent--collapsed">
        <button
          type="button"
          className="agent__rail"
          title="展开 Agent（⌘J）"
          onClick={() => {
            setCollapsed(false)
            persistView(width, false)
          }}
        >
          A
        </button>
      </aside>
    )
  }

  return (
    <aside className="agent" style={{ width }}>
      <div className="agent__grip" onPointerDown={startResize} title="拖动调整宽度" />
      <div className="agent__head">
        <span className="agent__dot" data-on={Boolean(info?.hasKey)} />
        <span className="agent__model" title={info?.baseUrl || ''}>
          {info?.model || 'Agent 未配置'}
        </span>
        <button type="button" className="agent__icon" title="清空本会话" onClick={clear}>
          清空
        </button>
        <button
          type="button"
          className="agent__icon"
          title="收起 Agent（⌘J）"
          onClick={() => {
            setCollapsed(true)
            persistView(width, true)
          }}
        >
          ⌄
        </button>
      </div>

      <div className="agent__list" ref={listRef}>
        {messages.length === 0 && tasks.length === 0 && (
          <p className="agent__empty">
            {info?.hasKey
              ? '说个目标，它自己动手：查文件、跑测试、改完再跑。'
              : '去左下角设置里填 baseUrl / apiKey / model。'}
          </p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`agent__msg agent__msg--${m.role}`}>
            <div className="agent__who">{m.role === 'user' ? '你' : 'Agent'}</div>
            <div className="agent__content">{inline(m.content)}</div>
          </div>
        ))}
        {tasks.map((t) => (
          <div key={t.id} className="agent__task" data-status={t.status}>
            <div className="agent__task-head">
              <span className="agent__task-status">{STATUS_LABEL[t.status]}</span>
              <span className="agent__task-goal" title={t.goal}>
                {t.goal}
              </span>
              <span className="agent__task-cost">{t.tokens > 0 ? `${t.tokens} tok` : ''}</span>
            </div>
            {t.steps.length > 0 && (
              <ol className="agent__steps">
                {t.steps.map((s) => (
                  <li key={s.id} className="agent__step" data-kind={s.kind} data-risk={s.risk}>
                    <span className="agent__step-tag">{riskLabel(s)}</span>
                    <div className="agent__step-body">
                      {s.kind === 'note' ? (
                        <span className="agent__step-note">
                          {s.command ? `${s.command} — ` : ''}
                          {s.reason}
                        </span>
                      ) : (
                        <code className="agent__step-cmd">{s.command || s.reason}</code>
                      )}
                      {s.output && (
                        <details className="agent__step-out">
                          <summary>{s.endedAt ? '输出' : '执行中…'}</summary>
                          <pre>{s.output}</pre>
                        </details>
                      )}
                    </div>
                    <span className="agent__step-spin" data-run={!s.endedAt} />
                  </li>
                ))}
              </ol>
            )}
            {t.note && t.status !== 'done' && <div className="agent__task-note">{t.note}</div>}
            {confirmReq && confirmReq.taskId === t.id && (
              <div className="agent__confirm agent__confirm--block">
                <div className="agent__confirm-cmd">{confirmReq.command}</div>
                <div className="agent__confirm-why">
                  {confirmReq.reason}
                  {!confirmReq.owned && ' · 对方终端，执行会显示在对方的窗口里'}
                  {confirmReq.risk === 'danger' && ' · 这条命令有破坏性'}
                </div>
                <div className="agent__confirm-actions">
                  <button
                    type="button"
                    className="btn btn--small btn--primary"
                    onClick={() => answerConfirm(true)}
                  >
                    允许执行
                  </button>
                  <button type="button" className="btn btn--small" onClick={() => answerConfirm(false)}>
                    拒绝
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {error && (
        <div className="agent__error" onClick={() => setError('')}>
          {error}
        </div>
      )}

      <div className="agent__composer">
        <div className="agent__ctx">
          {readOnly ? '只读会话：只能看，不能写' : `目标终端 · ${title}`}
          {!owned && !readOnly && <span className="agent__warn-inline"> · 对方机器</span>}
        </div>
        <textarea
          className="agent__input"
          rows={2}
          value={input}
          placeholder="说个目标，比如：跑一遍测试，把失败的修到绿（Enter 发送）"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              send()
            }
          }}
        />
        <div className="agent__actions">
          <span className="agent__hint">
            {confirmReq ? '等你确认后继续' : activeId ? '执行中，随时可停' : '命令会真的执行'}
          </span>
          {activeId ? (
            <button type="button" className="btn" onClick={stop}>
              停止
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--primary"
              disabled={!input.trim() || !info?.hasKey}
              onClick={send}
            >
              执行
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}