/**
 * 右侧侧栏（壳）。
 *
 * 2026-12-06 起它的身份是**一个只读的脑**：
 * 每个终端一段独立对话，读屏幕、写记忆、生成可粘贴的提示词。
 * 它不往终端写任何字节 —— 队列版（替人敲键盘）与主机本已被移除。
 *
 * 这个文件只管壳：宽度 / 折叠 / 设置读取，内容全在 agent-brain.tsx。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentInfo } from '../../../shared/ipc'
import { BrainPanel } from './agent-brain'
import { ChatTab } from './agent-chat'

interface AgentPanelProps {
  sessionKey: string
  leafId: string
  title: string
  machine?: string
  owned: boolean
  readOnly: boolean
  toggleSignal: number
  onNotice: (text: string) => void
}

export function AgentPanel({
  sessionKey,
  leafId,
  title,
  machine,
  owned,
  readOnly,
  toggleSignal,
  onNotice
}: AgentPanelProps): React.JSX.Element {
  const [info, setInfo] = useState<AgentInfo | null>(null)
  const [legacy, setLegacy] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [width, setWidth] = useState(360)

  useEffect(() => {
    void window.rpty.agentInfo().then((v) => {
      setInfo(v)
      setCollapsed(v.collapsed)
      setWidth(Math.max(320, v.width))
    })
    void window.rpty.getSettings().then((v) => setLegacy(v.agent.showLegacyChat))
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

  return (
    <aside className="agent" style={{ width }}>
      <div className="agent__grip" onPointerDown={startResize} title="拖动调整宽度" />

      <div className="cop__head">
        <span className="agent__dot" data-on={Boolean(info?.hasKey)} title={info?.model || '未配置模型'} />
        <span className="agent__model">{info?.model || '未配置模型'}</span>
        {legacy && (
          <button
            type="button"
            className="agent__icon"
            title="旧版对话（v1）"
            onClick={() => setLegacy(false)}
          >
            旧
          </button>
        )}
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

      {legacy ? (
        <ChatTab
          sessionKey={sessionKey}
          leafId={leafId}
          title={title}
          owned={owned}
          readOnly={readOnly}
          info={info}
          onNotice={onNotice}
        />
      ) : (
        <BrainPanel
          sessionKey={sessionKey}
          leafId={leafId}
          title={title}
          machine={machine || ''}
          onNotice={onNotice}
        />
      )}
    </aside>
  )
}