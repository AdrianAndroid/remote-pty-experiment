/**
 * v1 的「对话 + 任务卡」页面。
 *
 * 2026-12-06 起它不是侧栏的默认形态了（默认是队列），
 * 但代码留着：`queue.showLegacyChat` 打开时就能看到它，用来聊需要模型判断的事。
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

interface ChatTabProps {
  sessionKey: string
  leafId: string
  title: string
  owned: boolean
  readOnly: boolean
  info: AgentInfo | null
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

export function ChatTab({
  sessionKey,
  leafId,
  title,
  owned,
  readOnly,
  info,
  onNotice
}: ChatTabProps): React.JSX.Element {
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [tasks, setTasks] = useState<AgentTask[]>([])
  const [input, setInput] = useState('')
  const [activeId, setActiveId] = useState('')
  const [confirmReq, setConfirmReq] = useState<AgentConfirmRequest | null>(null)
  const [error, setError] = useState('')
  const listRef = useRef<HTMLDivElement | null>(null)
  const readOnlyRef = useRef(readOnly)
  const activeRef = useRef('')
  const tasksRef = useRef<AgentTask[]>([])

  readOnlyRef.current = readOnly
  activeRef.current = activeId
  tasksRef.current = tasks

  useEffect(() => {
    setActiveId('')
    setConfirmReq(null)
    setError('')
    setTasks([])
    void window.rpty.agentHistory('load', sessionKey).then(setMessages)
  }, [sessionKey])

  useEffect(() => {
    const off = window.rpty.onAgentCapture((req) => {
      const text = readTerminalTail(req.leafId, req.lines || 200)
      window.rpty.replyAgentCapture(req.id, text)
    })
    return off
  }, [])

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

  const stop = useCallback((): void => {
    const id = activeRef.current
    if (!id) return
    const task = tasksRef.current.find((t) => t.id === id)
    const running = task?.steps.some((s) => !s.endedAt && s.kind === 'command')
    if (running) window.rpty.write(leafId, '\x03')
    void window.rpty.agentTaskStop(id)
  }, [leafId])

  const answerConfirm = useCallback(
    (approved: boolean): void => {
      if (!confirmReq) return
      window.rpty.replyAgentConfirm(confirmReq.id, approved)
      setConfirmReq(null)
      onNotice(approved ? '已允许执行' : '已拒绝这条命令')
    },
    [confirmReq, onNotice]
  )

  return (
    <div className="cop-body">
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
            {confirmReq ? '等你确认后继续' : activeId ? '执行中，随时可停' : '会真的动终端'}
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
    </div>
  )
}