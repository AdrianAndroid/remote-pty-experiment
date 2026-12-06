/**
 * 侧栏的「脑」：一个终端一段对话。
 *
 * 三条硬规矩（用户 2026-12-06 拍板）：
 * 1. **不写终端**：这里没有向 PTY 写字节的通道，提示词只负责摆在框里给人复制；
 * 2. **按终端分**：对话与记忆都挂在 sessionKey 上，各管各的，不跨终端继承；
 * 3. **写和记忆不分家**：不分页签，一段对话里既有你说的话，也有它记下的事。
 *
 * 灵魂设定是全局的一份，只放静态事实（机器/IP/密码/路径/规矩），
 * 生成提示词时和这个终端的记忆一起带进去。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BrainChatItem, BrainEntry, BrainState } from '../../../shared/ipc'
import { readTerminalTail } from '../lib/terminal-registry'

interface BrainPanelProps {
  sessionKey: string
  leafId: string
  title: string
  machine: string
  onNotice: (text: string) => void
}

/** 总结一次读多少行：要连回滚历史一起读，所以比聊天大得多。 */
const SUMMARY_LINES = 600
const SUMMARY_BYTES = 64 * 1024
/** 生成提示词只带最近这一屏，够它知道现在在干什么。 */
const DRAFT_LINES = 200
const DRAFT_BYTES = 16 * 1024

function uid(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
}

/**
 * 从屏幕里猜当前目录：只看带提示符的行，猜不到就留空（用户可以自己点开改）。
 *
 * 之所以敢猜：shell 提示符基本都把路径放在最前面，而 `~` 与 `/` 开头的串
 * 在正常输出里很少见。猜错代价很小——目录只是提示词里的背景信息，可手改。
 */
function detectCwd(screen: string): string {
  const lines = screen.split('\n').slice(-40)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    const m = /(?:^|[\s[({])((?:~\/|\/)[\w@.\-+ /]*\w)\s*[$#%❯➜>]/.exec(line)
    if (m) return m[1].trim()
  }
  return ''
}

export function BrainPanel({
  sessionKey,
  leafId,
  title,
  machine,
  onNotice
}: BrainPanelProps): React.JSX.Element {
  const [soul, setSoul] = useState('')
  const [entries, setEntries] = useState<BrainEntry[]>([])
  const [chat, setChat] = useState<BrainChatItem[]>([])
  const [cwd, setCwd] = useState('')
  const [cwdDraft, setCwdDraft] = useState('')
  const [editingCwd, setEditingCwd] = useState(false)

  const [idea, setIdea] = useState('')
  const [busy, setBusy] = useState<'' | 'draft' | 'summarize'>('')
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [soulOpen, setSoulOpen] = useState(false)
  const [soulDraft, setSoulDraft] = useState('')
  const [copied, setCopied] = useState('')
  /** 正在流式生成的提示词（还没定稿，不落盘） */
  const [streaming, setStreaming] = useState('')
  const activeReq = useRef('')

  const listRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  /** 用户往上翻了就别硬拽回底部 */
  const stick = useRef(true)

  // 换终端 = 换一份大脑：先把旧状态清掉，避免串到别的终端。
  useEffect(() => {
    setChat([])
    setEntries([])
    setCwd('')
    setIdea('')
    void window.rpty.brainGet(sessionKey).then((state: BrainState) => {
      setSoul(state.soul)
      setEntries(state.entries)
      setChat(state.chat)
      if (state.cwd) setCwd(state.cwd)
    })
  }, [sessionKey])

  // 目录自动识别：终端换了目录，顶栏跟着变；用户手改过就不再覆盖。
  const manualCwd = useRef(false)
  useEffect(() => {
    manualCwd.current = false
    const tick = (): void => {
      if (manualCwd.current) return
      const guess = detectCwd(readTerminalTail(leafId, 80, 8192))
      if (guess) setCwd((prev) => (prev === guess ? prev : guess))
    }
    tick()
    const timer = setInterval(tick, 5000)
    return () => clearInterval(timer)
  }, [leafId])

  // 贴底：内容高度一变（新消息、流式增量、长提示词排版完成）就滚到底，
  // 但用户主动往上翻时不打断他。
  useEffect(() => {
    const el = listRef.current
    const inner = innerRef.current
    if (!el || !inner) return
    const toBottom = (): void => {
      if (!stick.current) return
      el.scrollTop = el.scrollHeight
    }
    toBottom()
    const ro = new ResizeObserver(toBottom)
    ro.observe(inner)
    return () => ro.disconnect()
  }, [])

  const push = useCallback(
    (item: BrainChatItem): void => {
      setChat((prev) => {
        const next = [...prev, item].slice(-200)
        void window.rpty.brainChatSave(sessionKey, next)
        return next
      })
    },
    [sessionKey]
  )

  const say = useCallback(
    (kind: BrainChatItem['kind'], text: string): void => {
      push({ id: uid(), kind, text, at: Date.now() })
    },
    [push]
  )

  // 提示词是流式生成的：边写边显示，定稿才落盘。
  useEffect(() => {
    const offChunk = window.rpty.onBrainChunk((p) => {
      if (p.requestId !== activeReq.current) return
      setStreaming((prev) => prev + p.delta)
    })
    const offDone = window.rpty.onBrainDone((p) => {
      if (p.requestId !== activeReq.current) return
      activeReq.current = ''
      setStreaming('')
      setBusy('')
      if (!p.ok || !p.text) {
        say('reply', p.error || '没写出来，再试一次')
        return
      }
      say('prompt', p.text)
    })
    return () => {
      offChunk()
      offDone()
    }
  }, [say])

  const draft = useCallback(async (): Promise<void> => {
    const text = idea.trim()
    if (!text) {
      onNotice('先说一句你想让终端干什么')
      return
    }
    setBusy('draft')
    setIdea('')
    say('user', text)
    setStreaming('')
    const res = await window.rpty.brainDraft({
      terminalKey: sessionKey,
      idea: text,
      cwd,
      machine,
      label: title,
      screen: readTerminalTail(leafId, DRAFT_LINES, DRAFT_BYTES)
    })
    if (res.error || !res.requestId) {
      setBusy('')
      say('reply', res.error || '没写出来，再试一次')
      return
    }
    activeReq.current = res.requestId
  }, [idea, cwd, machine, title, leafId, sessionKey, say, onNotice])

  const summarize = useCallback(async (): Promise<void> => {
    const screen = readTerminalTail(leafId, SUMMARY_LINES, SUMMARY_BYTES)
    if (!screen.trim()) {
      onNotice('这个终端还没有输出')
      return
    }
    setBusy('summarize')
    const res = await window.rpty.brainSummarize({
      terminalKey: sessionKey,
      label: title,
      cwd,
      machine,
      screen
    })
    setBusy('')
    if (!res.ok) {
      say('reply', res.error || '总结失败')
      return
    }
    if (res.entries) setEntries(res.entries)
    const lines = [res.summary || '']
    if (res.added && res.added.length > 0) {
      lines.push('', `记下 ${res.added.length} 条：`)
      for (const item of res.added) lines.push(`- ${item.title}`)
    }
    say('summary', lines.join('\n').trim())
  }, [leafId, sessionKey, title, cwd, machine, say, onNotice])

  const removeEntry = useCallback(
    async (id: string): Promise<void> => {
      const next = await window.rpty.brainDeleteEntry(sessionKey, id)
      setEntries(next)
      onNotice('已删掉这条记忆')
    },
    [sessionKey, onNotice]
  )

  const saveSoul = useCallback(async (): Promise<void> => {
    const r = await window.rpty.brainSaveSoul(soulDraft)
    if (!r.ok) {
      onNotice(r.error || '保存失败')
      return
    }
    setSoul(soulDraft)
    setSoulOpen(false)
    onNotice('灵魂设定已保存')
  }, [soulDraft, onNotice])

  const copy = useCallback(
    async (item: BrainChatItem): Promise<void> => {
      try {
        await navigator.clipboard.writeText(item.text)
        setCopied(item.id)
        setTimeout(() => setCopied((v) => (v === item.id ? '' : v)), 1500)
      } catch {
        onNotice('复制失败，手动选一下')
      }
    },
    [onNotice]
  )

  const memoryCount = entries.length
  const reversed = useMemo(() => [...entries].reverse(), [entries])

  return (
    <div className="brain">
      <div className="brain__id">
        <span className="brain__title" title={title}>
          {title || '终端'}
        </span>
        {editingCwd ? (
          <input
            className="brain__cwd-input"
            value={cwdDraft}
            autoFocus
            onChange={(e) => setCwdDraft(e.target.value)}
            onBlur={() => {
              const v = cwdDraft.trim()
              if (v) {
                manualCwd.current = true
                setCwd(v)
              }
              setEditingCwd(false)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
              if (e.key === 'Escape') setEditingCwd(false)
            }}
          />
        ) : (
          <button
            type="button"
            className="brain__cwd"
            title="点一下改目录（会记住）"
            onClick={() => {
              setCwdDraft(cwd)
              setEditingCwd(true)
            }}
          >
            {cwd || '未识别目录'}
          </button>
        )}
        <span className="brain__right">
          <button type="button" className="brain__tool" onClick={() => setMemoryOpen(true)}>
            记忆{memoryCount > 0 ? ` ${memoryCount}` : ''}
          </button>
          <button
            type="button"
            className="brain__tool brain__tool--soul"
            title="全局：机器 / IP / 路径 / 规矩，所有终端共用"
            onClick={() => {
              setSoulDraft(soul)
              setSoulOpen(true)
            }}
          >
            灵魂
          </button>
        </span>
      </div>

      <div
        className="brain__list"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 32
        }}
      >
        <div className="brain__list-inner" ref={innerRef}>
        {chat.length === 0 && (
          <p className="brain__empty">
            这台终端还没有对话。
            <br />
            说一句你想干什么，我写成能直接粘进终端的提示词；
            <br />
            点「总结」我会读屏幕，把它记下来。
          </p>
        )}
        {chat.map((item) => {
          if (item.kind === 'prompt') {
            return (
              <div className="brain__prompt" key={item.id}>
                <div className="brain__prompt-head">
                  <span>提示词 · 粘进终端就行</span>
                  <button type="button" className="brain__copy" onClick={() => void copy(item)}>
                    {copied === item.id ? '已复制' : '复制'}
                  </button>
                </div>
                <pre className="brain__prompt-body">{item.text}</pre>
              </div>
            )
          }
          if (item.kind === 'summary') {
            return (
              <div className="brain__summary" key={item.id}>
                <span className="brain__tag">刚记下的</span>
                <div className="brain__summary-body">{item.text}</div>
              </div>
            )
          }
          return (
            <div className={`brain__msg brain__msg--${item.kind}`} key={item.id}>
              <span className="brain__who">{item.kind === 'user' ? '我' : '侧栏'}</span>
              <div className="brain__text">{item.text}</div>
            </div>
          )
        })}
        {streaming && (
          <div className="brain__prompt">
            <div className="brain__prompt-head">
              <span>提示词 · 正在写…</span>
            </div>
            <pre className="brain__prompt-body">{streaming}</pre>
          </div>
        )}
        {busy && !streaming && (
          <div className="brain__busy">
            {busy === 'draft' ? '正在写提示词…' : '正在读屏幕、做总结…'}
          </div>
        )}
        </div>
      </div>

      <div className="brain__composer">
        <textarea
          className="brain__input"
          value={idea}
          placeholder="一句话说你想让终端干什么…（⌘Enter 生成提示词）"
          onChange={(e) => setIdea(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void draft()
            }
          }}
        />
        <div className="brain__actions">
          <button
            type="button"
            className="brain__btn brain__btn--primary"
            disabled={busy !== ''}
            onClick={() => void draft()}
          >
            生成提示词
          </button>
          <button
            type="button"
            className="brain__btn"
            disabled={busy !== ''}
            onClick={() => void summarize()}
          >
            总结这个终端
          </button>
        </div>
      </div>

      {memoryOpen && (
        <div className="brain__drawer" role="dialog">
          <div className="brain__drawer-head">
            <span>这个终端的记忆 · {memoryCount} 条</span>
            <button type="button" className="brain__icon" onClick={() => setMemoryOpen(false)}>
              ✕
            </button>
          </div>
          <div className="brain__drawer-body">
            {reversed.length === 0 && <p className="brain__empty">还什么都没记。</p>}
            {reversed.map((entry) => (
              <div className="brain__entry" key={entry.id}>
                <div className="brain__entry-head">
                  <span className="brain__entry-title">{entry.title}</span>
                  <button
                    type="button"
                    className="brain__entry-del"
                    title="删掉这条"
                    onClick={() => void removeEntry(entry.id)}
                  >
                    删
                  </button>
                </div>
                {entry.body && <pre className="brain__entry-body">{entry.body}</pre>}
                <span className="brain__entry-at">
                  {new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {soulOpen && (
        <div className="brain__modal" role="dialog">
          <div className="brain__modal-box">
            <div className="brain__drawer-head">
              <span>灵魂设定 · 全局共享</span>
              <button type="button" className="brain__icon" onClick={() => setSoulOpen(false)}>
                ✕
              </button>
            </div>
            <p className="brain__modal-hint">
              放静态事实：机器、IP、密码、路径、规矩。生成提示词时自动带上。
            </p>
            <textarea
              className="brain__soul"
              value={soulDraft}
              autoFocus
              placeholder={'例：\n- 台式机 zhaojian@192.168.2.2，密码 ***\n- 服务端在 /srv/relay，跑 docker，别动\n- 客户端仓库 /Users/zhaojian/code/rpty，分支 feature 起'}
              onChange={(e) => setSoulDraft(e.target.value)}
            />
            <div className="brain__actions">
              <button
                type="button"
                className="brain__btn brain__btn--primary"
                onClick={() => void saveSoul()}
              >
                保存
              </button>
              <button type="button" className="brain__btn" onClick={() => setSoulOpen(false)}>
                取消
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}