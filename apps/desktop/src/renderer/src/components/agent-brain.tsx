/**
 * 侧栏的「脑」：一个终端一段对话。
 *
 * 四条硬规矩（用户 2026-12-06 拍板）：
 * 1. **不写终端**：这里没有向 PTY 写字节的通道，提示词只负责摆在框里给人复制；
 * 2. **按终端分**：对话与记忆都挂在 sessionKey 上，各管各的，不跨终端继承；
 * 3. **发送 = 聊天**：闲聊、对需求、问「这句提示词对不对」都走这里，不出卡片；
 *    只有点「生成提示词」才出稿，出稿时把最近 10 条讨论一起带给模型。
 * 4. **出稿是多版本**：每改一次出一版 v1/v2/v3，只留最近 3 版，每版都能复制。
 *
 * 灵魂设定是全局的一份，只放静态事实（机器/IP/密码/路径/规矩），
 * 以右侧半屏打开——顶栏和对话仍然看得见，不会「切走就找不回」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BrainChatItem, BrainEntry, BrainState } from '../../../shared/ipc'
import { readTerminalTail } from '../lib/terminal-registry'
import { VoiceRecorder, applyDictionary } from '../voice'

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
/** 提示词最多留几版。 */
const KEEP_VERSIONS = 3

/** 按住多久算「说话」：短于这个时长，松开就是在打空格。 */
const SPACE_HOLD_MS = 300
/** 单次录音上限：超过自动结束并转写。 */
const MAX_RECORD_MS = 60000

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

/** 只留最近 3 版提示词，旧版从对话里摘掉。 */
function pruneVersions(items: BrainChatItem[]): BrainChatItem[] {
  const prompts = items.filter((i) => i.kind === 'prompt')
  if (prompts.length <= KEEP_VERSIONS) return items
  const drop = new Set(prompts.slice(0, prompts.length - KEEP_VERSIONS).map((i) => i.id))
  return items.filter((i) => !drop.has(i.id))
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
  const [busy, setBusy] = useState<'' | 'ask' | 'draft' | 'summarize'>('')
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [soulOpen, setSoulOpen] = useState(false)
  const [soulDraft, setSoulDraft] = useState('')
  const [copied, setCopied] = useState('')
  /** 正在流式生成的内容（还没定稿，不落盘） */
  const [streamDraft, setStreamDraft] = useState('')
  const [streamSay, setStreamSay] = useState('')
  /** 记忆就地编辑：正在改哪一条、草稿内容 */
  const [editEntry, setEditEntry] = useState<{ id: string; title: string; body: string } | null>(
    null
  )

  const askReq = useRef('')
  const draftReq = useRef('')

  // ---------------------------------------------------------------- 语音输入
  /** idle → listening（录音）→ transcribing（等网关）→ idle */
  const [voiceState, setVoiceState] = useState<'idle' | 'listening' | 'transcribing'>('idle')
  const [level, setLevel] = useState(0)
  const [wave, setWave] = useState<number[]>(new Array(28).fill(0))
  const [voiceError, setVoiceError] = useState('')
  /** 设置里的模型与词典，挂载时读一次（改设置要重开侧栏，够用） */
  const voiceCfg = useRef<{
    model: string
    dictionary: Array<{ from: string; to: string }>
  }>({ model: '', dictionary: [] })
  const recorder = useRef<VoiceRecorder | null>(null)
  const recordTimer = useRef<number | null>(null)
  const spaceAt = useRef(0)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    void window.rpty.getSettings().then((s) => {
      voiceCfg.current = {
        model: s.voice?.model || '',
        dictionary: s.voice?.dictionary || []
      }
    })
  }, [])

  /** 把识别结果插到光标处，不发送。 */
  const insertText = useCallback((text: string) => {
    const el = inputRef.current
    if (!el) {
      setIdea((prev) => prev + text)
      return
    }
    const start = el.selectionStart ?? el.value.length
    const end = el.selectionEnd ?? start
    const next = `${el.value.slice(0, start)}${text}${el.value.slice(end)}`
    setIdea(next)
    // React 改完 value 再定位光标，等一帧最稳
    requestAnimationFrame(() => {
      el.focus()
      const pos = start + text.length
      el.setSelectionRange(pos, pos)
    })
  }, [])

  /** 结束并转写；cancel=true 时丢弃。 */
  const finishVoice = useCallback(
    async (cancel: boolean) => {
      const rec = recorder.current
      if (!rec) return
      recorder.current = null
      if (recordTimer.current !== null) {
        window.clearTimeout(recordTimer.current)
        recordTimer.current = null
      }
      const wav = rec.finish()
      const peak = rec.lastPeak
      setLevel(0)
      setWave(new Array(28).fill(0))
      if (cancel) {
        setVoiceState('idle')
        return
      }
      if (wav.byteLength < 2048) {
        setVoiceState('idle')
        setVoiceError('没录到声音，按住空格多说一会儿')
        return
      }
      // 录到的是静音：这时候再发给网关只会得到「没听清」，不如直接说清原因
      if (peak < 0.005) {
        setVoiceState('idle')
        setVoiceError(
          `麦克风没有声音（${rec.deviceInfo() || '未知设备'}，峰值 ${peak.toFixed(4)}）`
        )
        return
      }
      setVoiceState('transcribing')
      setVoiceError('')
      // 每次都重读设置：刚在设置面板里改的词典/模型，这一句就该生效
      const fresh = await window.rpty.getSettings().catch(() => null)
      const model = fresh?.voice?.model || voiceCfg.current.model
      const dictionary = fresh?.voice?.dictionary || voiceCfg.current.dictionary
      const res = await window.rpty.voiceTranscribe({ wav, model })
      setVoiceState('idle')
      if (res.error || !res.text) {
        setVoiceError(res.error || '没听清，再说一次')
        return
      }
      insertText(applyDictionary(res.text, dictionary))
    },
    [insertText]
  )

  /** 开始录音（长按空格与麦克风按钮共用）。 */
  const startVoice = useCallback(async () => {
    if (voiceState !== 'idle') return
    const rec = new VoiceRecorder()
    recorder.current = rec
    setVoiceError('')
    setVoiceState('listening')
    try {
      await rec.start((tick) => {
        setLevel(tick.level)
        setWave(tick.wave)
      })
    } catch (e) {
      recorder.current = null
      setVoiceState('idle')
      const msg = e instanceof Error ? e.message : String(e)
      setVoiceError(/denied|dismiss/i.test(msg) ? '没拿到麦克风权限，去系统设置里允许 rpty' : `麦克风打不开：${msg}`)
      return
    }
    // 60 秒封顶：到点自动结束并转写，不打断说话的人
    recordTimer.current = window.setTimeout(() => {
      void finishVoice(false)
    }, MAX_RECORD_MS)
  }, [voiceState, finishVoice])

  /** 组件卸载 / 切终端：麦克风必须关掉，不留后台录音。 */
  useEffect(
    () => () => {
      if (recordTimer.current !== null) window.clearTimeout(recordTimer.current)
      recorder.current?.cancel()
      recorder.current = null
    },
    []
  )

  useEffect(() => {
    if (voiceState !== 'listening') return undefined
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      void finishVoice(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [voiceState, finishVoice])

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
    setStreamDraft('')
    setStreamSay('')
    setBusy('')
    askReq.current = ''
    draftReq.current = ''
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

  const persist = useCallback(
    (next: BrainChatItem[]): void => {
      void window.rpty.brainChatSave(sessionKey, next)
    },
    [sessionKey]
  )

  const push = useCallback(
    (item: BrainChatItem): void => {
      setChat((prev) => {
        const next = [...prev, item].slice(-200)
        persist(next)
        return next
      })
    },
    [persist]
  )

  const say = useCallback(
    (kind: BrainChatItem['kind'], text: string): void => {
      push({ id: uid(), kind, text, at: Date.now() })
    },
    [push]
  )

  // 流式：聊天和出稿共用一对通道，靠 kind 区分。
  useEffect(() => {
    const offChunk = window.rpty.onBrainChunk((p) => {
      if (p.kind === 'ask' && p.requestId === askReq.current) {
        setStreamSay((prev) => prev + p.delta)
      } else if (p.kind === 'draft' && p.requestId === draftReq.current) {
        setStreamDraft((prev) => prev + p.delta)
      }
    })

    const offDone = window.rpty.onBrainDone((p) => {
      if (p.kind === 'ask' && p.requestId === askReq.current) {
        askReq.current = ''
        setStreamSay('')
        setBusy('')
        say('reply', p.ok && p.text ? p.text : p.error || '没回上来，再说一次')
        return
      }
      if (p.kind !== 'draft' || p.requestId !== draftReq.current) return
      draftReq.current = ''
      setStreamDraft('')
      setBusy('')
      if (!p.ok || !p.text) {
        say('reply', p.error || '没写出来，再试一次')
        return
      }
      const text = p.text
      setChat((prev) => {
        const v =
          prev.filter((i) => i.kind === 'prompt').reduce((m, i) => Math.max(m, i.v || 0), 0) + 1
        const next = pruneVersions([
          ...prev,
          { id: uid(), kind: 'prompt', text, at: Date.now(), v }
        ])
        persist(next)
        return next
      })
    })

    return () => {
      offChunk()
      offDone()
    }
  }, [say, persist])

  /** 发送：一对一聊天，不出卡片。 */
  const send = useCallback(async (): Promise<void> => {
    const text = idea.trim()
    if (!text || askReq.current) return
    setIdea('')
    say('user', text)
    setBusy('ask')
    setStreamSay('')
    const res = await window.rpty.brainAsk({
      terminalKey: sessionKey,
      text,
      label: title,
      cwd,
      machine,
      screen: readTerminalTail(leafId, 120, 12 * 1024)
    })
    if (res.error || !res.requestId) {
      setBusy('')
      say('reply', res.error || '没接上模型')
      return
    }
    askReq.current = res.requestId
  }, [idea, say, sessionKey, title, cwd, machine, leafId])

  /** 出稿：把最近 10 条讨论 + 全部记忆 + 灵魂一起交给模型。 */
  const draft = useCallback(async (): Promise<void> => {
    if (busy) return
    const typed = idea.trim()
    const lastUser = [...chat].reverse().find((i) => i.kind === 'user')
    const brief = typed || lastUser?.text || '按我们刚才的讨论，把它写成可以执行的提示词。'
    if (typed) {
      setIdea('')
      say('user', typed)
    }
    setBusy('draft')
    setStreamDraft('')
    const res = await window.rpty.brainDraft({
      terminalKey: sessionKey,
      idea: brief,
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
    draftReq.current = res.requestId
  }, [busy, idea, chat, say, sessionKey, cwd, machine, title, leafId])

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

  /** 停止：正在写或正在聊，一句话掐掉，已经写出来的留着。 */
  const stop = useCallback(async (): Promise<void> => {
    const id = draftReq.current || askReq.current
    if (!id) return
    await window.rpty.brainCancel(id)
  }, [])

  const removeEntry = useCallback(
    async (id: string): Promise<void> => {
      const next = await window.rpty.brainDeleteEntry(sessionKey, id)
      setEntries(next)
      onNotice('已删掉这条记忆')
    },
    [sessionKey, onNotice]
  )

  const saveEntry = useCallback(async (): Promise<void> => {
    if (!editEntry) return
    const next = await window.rpty.brainEntryUpdate(
      sessionKey,
      editEntry.id,
      editEntry.title,
      editEntry.body
    )
    setEntries(next)
    setEditEntry(null)
    onNotice('记忆已改好')
  }, [editEntry, sessionKey, onNotice])

  const saveSoul = useCallback(async (): Promise<void> => {
    const r = await window.rpty.brainSaveSoul(sessionKey, soulDraft)
    if (!r.ok) {
      onNotice(r.error || '保存失败')
      return
    }
    setSoul(soulDraft)
    setSoulOpen(false)
    onNotice('灵魂设定已保存')
  }, [soulDraft, sessionKey, onNotice])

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
  const working = busy === 'ask' || busy === 'draft'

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
          <button
            type="button"
            className="brain__tool brain__tool--soul"
            title="这个终端的灵魂：机器 / IP / 路径 / 规矩，各终端各一份"
            onClick={() => {
              setSoulDraft(soul)
              setSoulOpen(true)
            }}
          >
            灵魂
          </button>
        </span>
      </div>

      {busy === 'ask' || busy === 'draft' || busy === 'summarize' ? (
        <div className="brain__progress" />
      ) : null}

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
              直接跟我聊：需求怎么说、这句提示词哪里不对，我都接着；
              <br />
              聊顺了再点「生成提示词」，我把它写成能粘进终端的稿子。
            </p>
          )}
          {chat.map((item) => {
            if (item.kind === 'prompt') {
              return (
                <div className="brain__prompt" key={item.id}>
                  <div className="brain__prompt-head">
                    <span>
                      提示词{item.v ? ` · v${item.v}` : ''}
                      {item.v === 1 ? '' : ' · 粘进终端就行'}
                    </span>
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

          {streamSay && (
            <div className="brain__msg brain__msg--reply">
              <span className="brain__who">侧栏</span>
              <div className="brain__text">{streamSay}</div>
            </div>
          )}

          {streamDraft && (
            <div className="brain__prompt">
              <div className="brain__prompt-head">
                <span>提示词 · 正在写…</span>
              </div>
              <pre className="brain__prompt-body">{streamDraft}</pre>
            </div>
          )}

          {busy === 'summarize' && <div className="brain__busy">正在读屏幕、做总结…</div>}
        </div>
      </div>

      <div className="brain__composer">
        <div className="brain__composer-tools">
          <button
            type="button"
            className="brain__tool"
            disabled={busy !== ''}
            title="读这个终端的屏幕，记成长期记忆"
            onClick={() => void summarize()}
          >
            {busy === 'summarize' ? '总结中…' : '总结'}
          </button>
          <button
            type="button"
            className="brain__tool brain__tool--primary"
            disabled={busy !== ''}
            title="按我们刚才的讨论，出一版能直接粘进终端的提示词"
            onClick={() => void draft()}
          >
            生成提示词
          </button>
          <button type="button" className="brain__tool" onClick={() => setMemoryOpen(true)}>
            记忆{memoryCount > 0 ? ` ${memoryCount}` : ''}
          </button>
        </div>
        {voiceState !== 'idle' && (
          <div className={`brain__voice brain__voice--${voiceState}`}>
            <div className="brain__voice-head">
              <span>{voiceState === 'listening' ? '正在听…' : '识别中…'}</span>
              <span className="brain__voice-hint">
                {voiceState === 'listening' ? '松开结束 · Esc 取消' : '等网关返回，稍等'}
              </span>
            </div>
            <div className="brain__voice-bars" aria-hidden="true">
              {wave.map((v, i) => (
                <i
                  key={i}
                  style={{
                    // 中间高两边低，看起来像在说话
                    height: `${Math.max(6, Math.round(v * 26 * (0.6 + 0.4 * Math.sin((i / wave.length) * Math.PI))))}px`
                  }}
                />
              ))}
            </div>
            <div className="brain__voice-level">
              <i style={{ width: `${Math.round(level * 100)}%` }} />
            </div>
          </div>
        )}
        {voiceError && <div className="brain__voice-error">{voiceError}</div>}
        <textarea
          ref={inputRef}
          className="brain__input"
          value={idea}
          placeholder="跟我说：这个需求怎么说、这句提示词哪里不对…（Enter 发送，⇧Enter 换行，长按空格说话）"
          onChange={(e) => setIdea(e.target.value)}
          onKeyDown={(e) => {
            // 中文输入法：空格是选词键，一律放行，绝不抢
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
              return
            }
            // 长按空格说话：先拦下，松开时按住了多久再决定补空格还是转写
            if (e.code === 'Space' && !e.shiftKey) {
              if (voiceState !== 'idle') {
                e.preventDefault()
                return
              }
              e.preventDefault()
              if (spaceAt.current === 0) {
                spaceAt.current = Date.now()
                void startVoice()
              }
            }
          }}
          onKeyUp={(e) => {
            if (e.code !== 'Space' || spaceAt.current === 0) return
            if (e.nativeEvent.isComposing) return
            const held = Date.now() - spaceAt.current
            spaceAt.current = 0
            if (held < SPACE_HOLD_MS) {
              // 就是个空格：取消录音，补回去
              void finishVoice(true)
              insertText(' ')
              return
            }
            void finishVoice(false)
          }}
          onBlur={() => {
            // 录音中失焦（点到终端、切走）：直接取消，不留后台麦克风
            if (voiceState === 'listening') void finishVoice(true)
          }}
        />
        <div className="brain__actions">
          <button
            type="button"
            className={`brain__btn brain__btn--mic${voiceState === 'listening' ? ' brain__btn--rec' : ''}`}
            disabled={voiceState === 'transcribing'}
            title="点击说话（也可以长按空格）"
            onClick={() => {
              if (voiceState === 'listening') void finishVoice(false)
              else void startVoice()
            }}
          >
            {voiceState === 'listening' ? '正在听…' : voiceState === 'transcribing' ? '识别中…' : '🎙'}
          </button>
          {working ? (
            <button
              type="button"
              className="brain__btn brain__btn--stop"
              onClick={() => void stop()}
            >
              停止
            </button>
          ) : (
            <button
              type="button"
              className="brain__btn brain__btn--primary"
              disabled={!idea.trim()}
              onClick={() => void send()}
            >
              发送
            </button>
          )}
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
            {reversed.map((entry) => {
              const editing = editEntry?.id === entry.id
              return (
                <div className="brain__entry" key={entry.id}>
                  <div className="brain__entry-head">
                    {editing && editEntry ? (
                      <input
                        className="brain__entry-title-input"
                        value={editEntry.title}
                        autoFocus
                        onChange={(e) => setEditEntry({ ...editEntry, title: e.target.value })}
                      />
                    ) : (
                      <span className="brain__entry-title">{entry.title}</span>
                    )}
                    <span className="brain__entry-tools">
                      {editing ? (
                        <>
                          <button
                            type="button"
                            className="brain__entry-del"
                            onClick={() => void saveEntry()}
                          >
                            存
                          </button>
                          <button
                            type="button"
                            className="brain__entry-del"
                            onClick={() => setEditEntry(null)}
                          >
                            撤
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="brain__entry-del"
                            title="改这条"
                            onClick={() =>
                              setEditEntry({
                                id: entry.id,
                                title: entry.title,
                                body: entry.body
                              })
                            }
                          >
                            改
                          </button>
                          <button
                            type="button"
                            className="brain__entry-del"
                            title="删掉这条"
                            onClick={() => void removeEntry(entry.id)}
                          >
                            删
                          </button>
                        </>
                      )}
                    </span>
                  </div>
                  {editing && editEntry ? (
                    <textarea
                      className="brain__entry-edit"
                      value={editEntry.body}
                      onChange={(e) => setEditEntry({ ...editEntry, body: e.target.value })}
                    />
                  ) : (
                    entry.body && <pre className="brain__entry-body">{entry.body}</pre>
                  )}
                  <span className="brain__entry-at">
                    {new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {soulOpen && (
        <div className="brain__soul-pane" role="dialog">
          <div className="brain__drawer-head">
            <span>灵魂设定 · 这个终端专属</span>
            <button type="button" className="brain__icon" onClick={() => setSoulOpen(false)}>
              ✕
            </button>
          </div>
          <p className="brain__modal-hint">
            放只跟这台终端有关的事实：机器、IP、密码、路径、规矩。生成提示词、聊天时自动带上。
          </p>
          <textarea
            className="brain__soul"
            value={soulDraft}
            autoFocus
            placeholder={
              '例：\n- 台式机 zhaojian@192.168.2.2，密码 ***\n- 服务端在 /srv/relay，跑 docker，别动\n- 客户端仓库 /Users/zhaojian/code/rpty，分支 feature 起'
            }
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
      )}
    </div>
  )
}