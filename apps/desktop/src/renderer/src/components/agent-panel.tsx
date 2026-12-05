/**
 * 右侧侧栏（壳）。
 *
 * 2026-12-06 起它的主身份变了：不是「聊天助手」，而是**替人敲键盘的打字工**。
 * 默认页签是队列，主机本是断线后的重启器；v1 的对话能力留在 `showLegacyChat` 后面。
 *
 * 这个文件只管三件事：宽度/折叠、页签切换、把设置读进来。
 * 业务判定在 lib/queue-engine.ts，屏幕识别在 lib/screen.ts。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentInfo, AppSettings } from '../../../shared/ipc'
import { ChatTab } from './agent-chat'
import { HostsTab } from './agent-hosts'
import { QueueTab } from './agent-queue'

interface AgentPanelProps {
  sessionKey: string
  leafId: string
  title: string
  owned: boolean
  readOnly: boolean
  toggleSignal: number
  onNotice: (text: string) => void
}

type TabKey = 'queue' | 'hosts' | 'chat'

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
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [tab, setTab] = useState<TabKey>('queue')
  const [collapsed, setCollapsed] = useState(false)
  const [width, setWidth] = useState(360)

  useEffect(() => {
    void window.rpty.agentInfo().then((v) => {
      setInfo(v)
      setCollapsed(v.collapsed)
      setWidth(Math.max(320, v.width))
    })
    void window.rpty.getSettings().then(setSettings)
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
        latest = Math.min(560, Math.max(300, startW - (e.clientX - startX)))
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
          title="展开侧栏（⌘J）"
          onClick={() => {
            setCollapsed(false)
            persistView(width, false)
          }}
        >
          ⌨
        </button>
      </aside>
    )
  }

  const legacy = settings?.queue.showLegacyChat ?? false
  const active: TabKey = tab === 'chat' && !legacy ? 'queue' : tab

  return (
    <aside className="agent" style={{ width }}>
      <div className="agent__grip" onPointerDown={startResize} title="拖动调整宽度" />

      <div className="cop__head">
        <div className="cop__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            className="cop__tab"
            data-on={active === 'queue'}
            onClick={() => setTab('queue')}
          >
            队列
          </button>
          <button
            type="button"
            role="tab"
            className="cop__tab"
            data-on={active === 'hosts'}
            onClick={() => setTab('hosts')}
          >
            主机
          </button>
          {legacy && (
            <button
              type="button"
              role="tab"
              className="cop__tab"
              data-on={active === 'chat'}
              onClick={() => setTab('chat')}
            >
              对话
            </button>
          )}
        </div>
        <span className="agent__dot" data-on={Boolean(info?.hasKey)} title={info?.model || '未配置模型'} />
        <button
          type="button"
          className="agent__icon"
          title="收起（⌘J）"
          onClick={() => {
            setCollapsed(true)
            persistView(width, true)
          }}
        >
          ⌄
        </button>
      </div>

      {active === 'queue' && (
        <QueueTab
          leafId={leafId}
          readOnly={readOnly}
          stallTimeoutMs={settings?.queue.stallTimeoutMs ?? 20000}
          onNotice={onNotice}
        />
      )}
      {active === 'hosts' && (
        <HostsTab
          leafId={leafId}
          startCommand={settings?.queue.sharedStartCommand ?? 'claude'}
          stallTimeoutMs={settings?.queue.stallTimeoutMs ?? 20000}
          showLegacyChat={legacy}
          onNotice={onNotice}
        />
      )}
      {active === 'chat' && (
        <ChatTab
          sessionKey={sessionKey}
          leafId={leafId}
          title={title}
          owned={owned}
          readOnly={readOnly}
          info={info}
          onNotice={onNotice}
        />
      )}
    </aside>
  )
}