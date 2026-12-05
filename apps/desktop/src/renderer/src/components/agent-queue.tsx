/**
 * 队列页签：把一串话按顺序喂给远端 CLI。
 *
 * 这里一行业务判定都不写——判定全在 lib/queue-engine.ts，
 * 本组件只负责「编辑列表」和「把状态画出来」，以及把窗口里的按键交给引擎。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { readScreen } from '../lib/screen'
import {
  QueueEngine,
  humanTypingFor,
  type QueueItem
} from '../lib/queue-engine'

interface QueueTabProps {
  leafId: string
  readOnly: boolean
  stallTimeoutMs: number
  onNotice: (text: string) => void
}

const STATUS_TEXT: Record<QueueItem['status'], string> = {
  pending: '待打',
  running: '跑着',
  done: '完了',
  failed: '失败',
  skipped: '跳过'
}

let seq = 0
function newId(): string {
  seq += 1
  return `q${Date.now().toString(36)}${seq}`
}

export function QueueTab({
  leafId,
  readOnly,
  stallTimeoutMs,
  onNotice
}: QueueTabProps): React.JSX.Element {
  const [items, setItems] = useState<QueueItem[]>([])
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState('')
  const [editText, setEditText] = useState('')
  const [, bump] = useState(0)
  const leafRef = useRef(leafId)
  leafRef.current = leafId
  const readOnlyRef = useRef(readOnly)
  readOnlyRef.current = readOnly

  const engineRef = useRef<QueueEngine | null>(null)
  const engineStallRef = useRef(stallTimeoutMs)
  // 阈值改了重建一次引擎（很少发生），队列内容原样带过去。
  if (engineRef.current && engineStallRef.current !== stallTimeoutMs) {
    const old = engineRef.current
    engineRef.current = null
    engineRef.current = new QueueEngine(
      {
        snapshot: () => readScreen(leafRef.current, 40),
        typeTextPlain: (text) => {
          if (!readOnlyRef.current) window.rpty.write(leafRef.current, text)
        },
        typeText: (text) => {
          if (!readOnlyRef.current) window.rpty.write(leafRef.current, `\x1b[200~${text}\x1b[201~`)
        },
        pressEnter: () => {
          if (!readOnlyRef.current) window.rpty.write(leafRef.current, '\r')
        },
        pressCtrlC: () => window.rpty.write(leafRef.current, '\x03'),
        now: () => Date.now(),
        isHumanTyping: () => humanTypingFor(2000),
        emit: () => bump((v) => v + 1)
      },
      { stallTimeoutMs }
    )
    engineRef.current.setItems(old.items)
    engineRef.current.cursor = old.cursor
  }
  engineStallRef.current = stallTimeoutMs
  if (!engineRef.current) {
    engineRef.current = new QueueEngine(
      {
        snapshot: () => readScreen(leafRef.current, 40),
        typeTextPlain: (text) => {
          if (readOnlyRef.current) return
          window.rpty.write(leafRef.current, text)
        },
        typeText: (text) => {
          if (readOnlyRef.current) return
          // bracketed paste：多行整块贴进去，不让 CLI 把每个换行当成一次提交。
          window.rpty.write(leafRef.current, `\x1b[200~${text}\x1b[201~`)
        },
        pressEnter: () => {
          if (!readOnlyRef.current) window.rpty.write(leafRef.current, '\r')
        },
        pressCtrlC: () => window.rpty.write(leafRef.current, '\x03'),
        now: () => Date.now(),
        isHumanTyping: () => humanTypingFor(2000),
        emit: () => bump((v) => v + 1)
      },
      { stallTimeoutMs }
    )
  }
  const engine = engineRef.current

  useEffect(() => {
    const id = window.setInterval(() => engine.tick(), 200)
    return () => window.clearInterval(id)
  }, [engine])

  // 切标签：队列跟着当前终端，不和别的标签串。
  useEffect(() => {
    engine.setItems([])
    setItems([])
    engine.cursor = 0
    engine.stop()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leafId])

  const sync = useCallback(
    (next: QueueItem[]) => {
      setItems(next)
      engine.setItems(next)
      bump((v) => v + 1)
    },
    [engine]
  )

  const add = useCallback(() => {
    const text = draft.trim()
    if (!text) return
    sync([...items, { id: newId(), text, status: 'pending' }])
    setDraft('')
  }, [draft, items, sync])

  const move = useCallback(
    (index: number, delta: number) => {
      if (engine.running || engine.paused) return
      const target = index + delta
      if (target < 0 || target >= items.length) return
      const next = items.slice()
      const [it] = next.splice(index, 1)
      next.splice(target, 0, it)
      sync(next)
    },
    [items, sync, engine]
  )

  const remove = useCallback(
    (index: number) => {
      if (engine.running || engine.paused) return
      sync(items.filter((_, i) => i !== index))
    },
    [items, sync, engine]
  )

  const saveEdit = useCallback(
    (index: number) => {
      const text = editText.trim()
      if (!text) return setEditing('')
      const next = items.slice()
      next[index] = { ...next[index], text }
      // 编辑会改变对象引用，引擎得拿到新数组才不会丢状态。
      engine.setItems(next)
      setItems(next)
      setEditing('')
      bump((v) => v + 1)
    },
    [editText, items, engine]
  )

  const locked = engine.running || engine.paused
  const phaseText = useMemo(() => {
    switch (engine.phase) {
      case 'sending':
        return '正在打'
      case 'waiting':
        return '等它跑'
      case 'stalled':
        return engine.note || '没动静'
      case 'failed':
        return engine.note || '失败'
      case 'finished':
        return '全部打完了'
      default:
        return items.length ? '待开始' : '空队列'
    }
  }, [engine.phase, engine.note, items.length])

  const pendingCount = items.filter((it) => it.status === 'pending').length

  return (
    <div className="cop-body">
      <div className="queue__bar">
        <span className="queue__phase" data-phase={engine.phase}>
          {phaseText}
        </span>
        {engine.approvals > 0 && (
          <span className="queue__meta" title="这轮自动答掉的确认提示数量">
            自动答 {engine.approvals}
          </span>
        )}
        <span className="queue__meta">
          {items.length - pendingCount}/{items.length}
        </span>
      </div>

      <div className="queue__list">
        {items.length === 0 && (
          <p className="agent__empty">
            把想让它做的事一条条写下来，点「开始」。它逐条打进终端，
            等那边回到输入框再打下一句；确认提示自动回车。
          </p>
        )}
        {items.map((it, i) => (
          <div
            key={it.id}
            className="queue__item"
            data-status={it.status}
            data-current={i === engine.cursor && engine.running}
          >
            <div className="queue__idx">{i + 1}</div>
            <div className="queue__main">
              {editing === it.id ? (
                <textarea
                  className="queue__edit"
                  value={editText}
                  rows={Math.min(6, editText.split('\n').length + 1)}
                  autoFocus
                  onChange={(e) => setEditText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setEditing('')
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveEdit(i)
                  }}
                  onBlur={() => saveEdit(i)}
                />
              ) : (
                <div className="queue__text">{it.text}</div>
              )}
              <div className="queue__sub">
                <span className="queue__status">{STATUS_TEXT[it.status]}</span>
                {!locked && (
                  <>
                    <button type="button" className="queue__mini" onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button type="button" className="queue__mini" onClick={() => move(i, 1)}>
                      ↓
                    </button>
                    <button
                      type="button"
                      className="queue__mini"
                      onClick={() => {
                        setEditing(it.id)
                        setEditText(it.text)
                      }}
                    >
                      改
                    </button>
                    <button type="button" className="queue__mini" onClick={() => remove(i)}>
                      删
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      {engine.paused && (
        <div className="queue__pause">
          <span>{engine.phase === 'failed' ? '这条失败了' : '这条卡住了'}</span>
          <div className="queue__pause-actions">
            <button type="button" className="btn btn--small btn--primary" onClick={() => engine.retry()}>
              重跑
            </button>
            <button type="button" className="btn btn--small" onClick={() => engine.skip()}>
              跳过
            </button>
            <button
              type="button"
              className="btn btn--small"
              onClick={() => {
                const it = engine.current()
                if (!it) return
                setEditing(it.id)
                setEditText(it.text)
                engine.stop()
              }}
            >
              改这条
            </button>
          </div>
        </div>
      )}

      {engine.log.length > 0 && (
        <details className="queue__log">
          <summary>发过什么（{engine.log.length}）</summary>
          <div className="queue__log-list">
            {engine.log.map((l, i) => (
              <button
                type="button"
                key={`${l.at}-${i}`}
                className="queue__log-row"
                title="点一下填回输入框"
                onClick={() => setDraft(l.text)}
              >
                <span className="queue__log-time">
                  {new Date(l.at).toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit'
                  })}
                </span>
                <span className="queue__log-text">{l.text.replace(/\n/g, ' ⏎ ')}</span>
              </button>
            ))}
          </div>
        </details>
      )}

      <div className="queue__composer">
        <textarea
          className="agent__input queue__draft"
          rows={2}
          value={draft}
          placeholder={
            readOnly
              ? '只读会话：队列不能写字'
              : '写一条要它做的事（Enter 添加，Shift+Enter 换行，可多行）'
          }
          disabled={readOnly}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              add()
            }
          }}
        />
        <div className="queue__actions">
          <button
            type="button"
            className="btn btn--small"
            disabled={!draft.trim() || readOnly}
            onClick={add}
          >
            添加
          </button>
          {engine.running ? (
            <button type="button" className="btn btn--primary" onClick={() => engine.stop()}>
              停止
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--primary"
              disabled={readOnly || !items.some((it) => it.status === 'pending')}
              onClick={() => {
                engine.start()
                onNotice('队列开始')
              }}
            >
              {engine.phase === 'finished' ? '重新跑' : '开始'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}