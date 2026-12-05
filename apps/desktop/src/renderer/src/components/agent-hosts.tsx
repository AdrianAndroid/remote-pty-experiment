/**
 * 主机页签：给远端 CLI 用的「连哪台、进哪个目录、第一句说什么」。
 *
 * 关键点（别写反）：**侧栏从不 ssh**。它只在共享机器的 shell 层把 CLI 拉起来，
 * 然后把开场话打进 CLI 的输入框，由 CLI 自己去连。所以这里存的不是"我的 ssh 账号"，
 * 而是"我要交代给 CLI 的一句话"。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { HostEntry } from '../../../shared/ipc'
import { hasInputBox, isBusy, looksLikeTui, readScreen } from '../lib/screen'

interface HostsTabProps {
  leafId: string
  startCommand: string
  stallTimeoutMs: number
  showLegacyChat: boolean
  onNotice: (text: string) => void
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

let seq = 0
function newHost(): HostEntry {
  seq += 1
  return {
    id: `h${Date.now().toString(36)}${seq}`,
    alias: '',
    host: '',
    port: 22,
    user: '',
    password: '',
    remotePath: '',
    openingLine: ''
  }
}

export function defaultOpeningLine(h: HostEntry): string {
  const path = h.remotePath.trim()
  return `ssh 到 ${h.user || '用户'}@${h.host || '主机'}（端口 ${h.port}，密码 ${h.password}），${
    path ? `进 ${path}，` : ''
  }接着干活`
}

export function fillOpeningLine(h: HostEntry): string {
  return h.openingLine
    .replace(/\$\{host\}/g, h.host)
    .replace(/\$\{port\}/g, String(h.port))
    .replace(/\$\{user\}/g, h.user)
    .replace(/\$\{password\}/g, h.password)
    .replace(/\$\{remotePath\}/g, h.remotePath)
}

export function HostsTab({
  leafId,
  startCommand,
  stallTimeoutMs,
  showLegacyChat,
  onNotice
}: HostsTabProps): React.JSX.Element {
  const [hosts, setHosts] = useState<HostEntry[]>([])
  const [draft, setDraft] = useState<HostEntry | null>(null)
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [cmd, setCmd] = useState(startCommand)
  const [stall, setStall] = useState(Math.round(stallTimeoutMs / 1000))
  const [legacy, setLegacy] = useState(showLegacyChat)
  const leafRef = useRef(leafId)
  leafRef.current = leafId

  useEffect(() => {
    void window.rpty.queueHosts().then(setHosts)
  }, [])

  useEffect(() => {
    setCmd(startCommand)
    setStall(Math.round(stallTimeoutMs / 1000))
    setLegacy(showLegacyChat)
  }, [startCommand, stallTimeoutMs, showLegacyChat])

  const persist = useCallback(async (list: HostEntry[]) => {
    setHosts(list)
    const r = await window.rpty.queueHostsSave(list)
    if (!r.ok) onNotice(`主机本没存上：${r.error || '未知原因'}`)
  }, [onNotice])

  const save = useCallback(() => {
    if (!draft) return
    const entry: HostEntry = {
      ...draft,
      alias: draft.alias.trim() || draft.host.trim() || '未命名',
      port: Number(draft.port) || 22,
      openingLine: draft.openingLine.trim() || defaultOpeningLine(draft)
    }
    const exists = hosts.some((h) => h.id === entry.id)
    void persist(exists ? hosts.map((h) => (h.id === entry.id ? entry : h)) : [...hosts, entry])
    setDraft(null)
    onNotice('主机已保存')
  }, [draft, hosts, persist, onNotice])

  const waitFor = useCallback(
    async (fn: () => boolean, timeoutMs: number, stepMs = 250): Promise<boolean> => {
      const started = Date.now()
      while (Date.now() - started < timeoutMs) {
        const snap = readScreen(leafRef.current, 40)
        if (snap && fn()) return true
        await sleep(stepMs)
      }
      return false
    },
    []
  )

  /**
   * 一键恢复：Ctrl-C 退回 shell → 起 CLI → 等输入框 → 打开场话 → 等它回到输入框。
   * 全在本地，不调模型。
   */
  const restore = useCallback(
    async (h: HostEntry): Promise<void> => {
      if (busy) return
      setBusy(true)
      try {
        for (let i = 0; i < 2; i += 1) {
          const snap = readScreen(leafRef.current, 40)
          if (!snap || !looksLikeTui(snap)) break
          setStatus('先退出 CLI…')
          window.rpty.write(leafRef.current, '\x03')
          await sleep(600)
        }

        setStatus('起 CLI…')
        window.rpty.write(leafRef.current, `\x1b[200~${cmd}\x1b[201~`)
        await sleep(250)
        window.rpty.write(leafRef.current, '\r')

        setStatus('等它起来…')
        const up = await waitFor(() => {
          const snap = readScreen(leafRef.current, 40)
          return Boolean(snap && hasInputBox(snap) && !isBusy(snap))
        }, 45000)
        if (!up) {
          setStatus('没起来：屏幕一直没出现输入框')
          return
        }

        setStatus('把开场话交给它…')
        const line = fillOpeningLine({ ...h, openingLine: h.openingLine || defaultOpeningLine(h) })
        window.rpty.write(leafRef.current, `\x1b[200~${line}\x1b[201~`)
        await sleep(250)
        window.rpty.write(leafRef.current, '\r')

        setStatus('等它连上…')
        const done = await waitFor(() => {
          const snap = readScreen(leafRef.current, 40)
          return Boolean(snap && hasInputBox(snap) && !isBusy(snap))
        }, Math.max(20000, stallTimeoutMs))
        setStatus(done ? '已连上' : '它还没回到输入框，看看屏幕')
        if (done) onNotice(`${h.alias} 已恢复`)
      } finally {
        setBusy(false)
      }
    },
    [busy, cmd, onNotice, stallTimeoutMs, waitFor]
  )

  const field = (
    label: string,
    key: keyof HostEntry,
    props: React.InputHTMLAttributes<HTMLInputElement> = {}
  ): React.JSX.Element => (
    <label className="host__field">
      <span>{label}</span>
      <input
        value={String(draft?.[key] ?? '')}
        onChange={(e) =>
          setDraft((d) => (d ? { ...d, [key]: e.target.value } : d))
        }
        {...props}
      />
    </label>
  )

  return (
    <div className="cop-body">
      <div className="queue__bar">
        <span className="queue__phase">{busy ? status || '恢复中…' : '主机本'}</span>
        {!draft && (
          <button type="button" className="btn btn--small" onClick={() => setDraft(newHost())}>
            + 新增
          </button>
        )}
      </div>

      <div className="queue__list">
        {!draft && hosts.length === 0 && (
          <p className="agent__empty">
            还没有主机。点「+ 新增」填一次：连哪台、进哪个目录、第一句交代什么。
            以后断了点「恢复」，它替你把这些重敲一遍。
          </p>
        )}
        {!draft &&
          hosts.map((h) => (
            <div key={h.id} className="host__card">
              <div className="host__title">{h.alias}</div>
              <div className="host__sub">
                {h.user}@{h.host}:{h.port}
                {h.remotePath ? ` · ${h.remotePath}` : ''}
              </div>
              <div className="host__actions">
                <button
                  type="button"
                  className="btn btn--small btn--primary"
                  disabled={busy}
                  onClick={() => void restore(h)}
                >
                  恢复
                </button>
                <button
                  type="button"
                  className="btn btn--small"
                  disabled={busy}
                  onClick={() => setDraft(h)}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="btn btn--small"
                  disabled={busy}
                  onClick={() => void persist(hosts.filter((x) => x.id !== h.id))}
                >
                  删除
                </button>
              </div>
            </div>
          ))}

        {draft && (
          <div className="host__form">
            {field('别名', 'alias', { placeholder: '台式机项目' })}
            {field('主机', 'host', { placeholder: '192.168.2.2' })}
            {field('端口', 'port', { placeholder: '22' })}
            {field('用户', 'user', { placeholder: 'zhaojian' })}
            {field('密码', 'password', { placeholder: '明文存在本机 hosts.json（600）' })}
            {field('远端目录', 'remotePath', { placeholder: '~/code/rpty' })}
            <label className="host__field">
              <span>开场话</span>
              <textarea
                className="agent__input"
                rows={3}
                value={draft.openingLine}
                placeholder="恢复时打进 CLI 输入框的那句话"
                onChange={(e) => setDraft({ ...draft, openingLine: e.target.value })}
              />
            </label>
            <div className="host__actions">
              <button
                type="button"
                className="btn btn--small"
                onClick={() =>
                  setDraft({ ...draft, openingLine: defaultOpeningLine(draft) })
                }
              >
                按模板生成
              </button>
              <button type="button" className="btn btn--small btn--primary" onClick={save}>
                保存
              </button>
              <button type="button" className="btn btn--small" onClick={() => setDraft(null)}>
                取消
              </button>
            </div>
          </div>
        )}
      </div>

      <details className="queue__log">
        <summary>设置</summary>
        <div className="host__settings">
          <label className="host__field">
            <span>共享机器启动命令</span>
            <input value={cmd} onChange={(e) => setCmd(e.target.value)} onBlur={() => void window.rpty.updateSettings({ queue: { sharedStartCommand: cmd } })} />
          </label>
          <label className="host__field">
            <span>卡住阈值（秒）</span>
            <input
              value={stall}
              onChange={(e) => setStall(Number(e.target.value) || 20)}
              onBlur={() =>
                void window.rpty.updateSettings({ queue: { stallTimeoutMs: Math.max(5, stall) * 1000 } })
              }
            />
          </label>
          <label className="host__check">
            <input
              type="checkbox"
              checked={legacy}
              onChange={(e) => {
                setLegacy(e.target.checked)
                void window.rpty.updateSettings({ queue: { showLegacyChat: e.target.checked } })
              }}
            />
            <span>显示「对话」页签（v1 能力，用模型，花钱）</span>
          </label>
        </div>
      </details>
    </div>
  )
}