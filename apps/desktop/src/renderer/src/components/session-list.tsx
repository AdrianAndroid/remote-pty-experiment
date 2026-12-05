/**
 * 左侧竖向标签列。
 *
 * v1 不做分屏、不做拖拽排序 —— 这一列就是「换台」用的，右侧同一时刻
 * 只有一个终端在画。
 */

import { useState } from 'react'

import type { ConnectionPhase } from '../../../shared/ipc'
import type { SessionState } from '../../../shared/protocol'

export interface SessionMeta {
  id: string
  title: string
  state: SessionState
  /** true = 本窗口建的终端；false = 别的窗口建的，这里只是镜像 */
  owned: boolean
  /** 这个终端属于哪个客户端（谁的桌面）。界面按它分桌面，各看各的 */
  owner?: string
  /** PTY 语言尺寸，镜像端据此锁死 xterm，避免换行错位 */
  cols?: number
  rows?: number
  /** 这个终端跑在哪台机器上（多节点时才有意义，界面不显示） */
  node?: string
  /**
   * 会话身份（relay 侧），PTY 活着就不变。
   * 标签标题 / 顺序 / 选中靠它持久化 —— leafId 每次启动都会变，不能当身份。
   */
  sessionId?: string
  /** relay 给定的编号：房间一套、私有桌面一套，从 1 开始 */
  index?: number
  /** 用户改过名字：之后编号再变也不覆盖标题 */
  renamed?: boolean
  /** 用户摆的位置，越小越前；没摆过就按 relay 的 index */
  order?: number
  /** 配对 id：非空 = 拥有它的人现在配着对（房间散了也不消失） */
  pair?: string
}

interface SessionListProps {
  sessions: SessionMeta[]
  activeId: string | null
  collapsed: boolean
  phase: ConnectionPhase
  agentOnline: boolean
  hostname: string
  readOnly: boolean
  onSelect: (id: string) => void
  onCreate: () => void
  onClose: (id: string) => void
  onRename: (id: string, title: string) => void
  /** 打开设置面板（左下角 ⚙）：终端代理等 */
  onSettings: () => void
  onToggle: () => void
  onToggleReadOnly: () => void
  /** 离开这个客户端（撤画面回列表），不是断中继 */
  onDisconnect: () => void
  /** 这一屏是一对一房间：文案要说「通话」，不要说「宿主机」 */
  room?: boolean
  /** 这一屏是配对桌面：不进通话也能看这段配对下的终端（对方离线也在） */
  pairMode?: boolean
  /** 我的宿主 node：用来判断房间里这条终端是谁那边在跑（自己共享 / 对方共享） */
  ownNode?: string
  /** 返回在线客户端列表（只撤画面，对方宿主上的 PTY 不动） */
  onBack?: () => void
  backLabel?: string
}

const STATE_LABEL: Record<SessionState, string> = {
  connecting: '连接中',
  active: '运行中',
  disconnected: '已断开',
  exited: '已退出',
  error: '出错'
}

export function SessionList({
  sessions,
  activeId,
  collapsed,
  phase,
  agentOnline,
  hostname,
  readOnly,
  onSelect,
  onCreate,
  onClose,
  onRename,
  onSettings,
  onToggle,
  onToggleReadOnly,
  onDisconnect,
  room = false,
  pairMode = false,
  ownNode,
  onBack,
  backLabel = '客户端'
}: SessionListProps): React.JSX.Element {
  const online = phase === 'online' && agentOnline
  // 正在改名的那个标签（只有一个）：{ id, value }
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null)
  return (
    <aside className={collapsed ? 'sidebar sidebar--collapsed' : 'sidebar'}>
      <header className="sidebar__head">
        <div
          className="sidebar__brand"
          title={
            room
              ? `一对一私密房间：与 ${hostname} 通话中，房间外的人看不到这些终端`
              : hostname
                ? `所有终端的 shell 都跑在这台宿主机上：${hostname}`
                : '未连接'
          }
        >
          <span className="sidebar__logo">▚</span>
          {!collapsed && (
            <div className="sidebar__names">
              <strong>rpty</strong>
              <span className={online ? 'dot dot--on' : 'dot dot--off'}>
                {online ? (
                  <>
                    <span className="sidebar__role">
                      {room ? '通话' : pairMode ? '配对' : '客户端'}
                    </span>
                    {(hostname || '已连接').replace(/\.local$/, '')}
                    {room && (
                      <span className="sidebar__paired" title="一对一私密房间">
                        通话中
                      </span>
                    )}
                  </>
                ) : phase === 'connecting' ? (
                  '连接中…'
                ) : (
                  '未连接'
                )}
              </span>
            </div>
          )}
        </div>
        <button
          type="button"
          className="iconbtn"
          onClick={onToggle}
          title={collapsed ? '展开标签列 ⌘B' : '收起标签列 ⌘B'}
        >
          {collapsed ? '»' : '«'}
        </button>
      </header>

      {onBack && (
        <button
          type="button"
          className="backbtn"
          onClick={onBack}
          title={`返回${backLabel}列表（⌘⇧E）· 这里的终端会继续跑`}
        >
          <span className="backbtn__arrow">←</span>
          {!collapsed && <span>{backLabel}</span>}
          {!collapsed && <kbd>⌘⇧E</kbd>}
        </button>
      )}

      {!collapsed && (
        <div className="sidebar__section">终端</div>
      )}

      <ul className="tablist">
        {sessions.map((session, index) => {
          // 标签改名：回车/失焦提交，Esc 放弃。
          // 只把意图发给 relay，标题等 SESSION_RENAME 回执再落 —— 两端看到的永远是同一个值。
          const commitRename = (): void => {
            if (!editing) return
            const next = editing.value.trim()
            setEditing(null)
            if (next && next !== session.title) onRename(session.id, next)
          }
          return (
          <li key={session.id}>
            <button
              type="button"
              className={[
                'tab',
                session.id === activeId ? 'tab--active' : '',
                session.state === 'exited' ? 'tab--dead' : ''
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => onSelect(session.id)}
              onDoubleClick={() => setEditing({ id: session.id, value: session.title })}
              title={`${session.title} · ${
                room
                  ? session.node && ownNode && session.node === ownNode
                    ? '自己共享（PTY 跑在你这台机器上）'
                    : '对方共享（PTY 跑在对方那台机器上）'
                  : session.owned
                    ? '本窗口创建'
                    : '镜像自另一个窗口'
              } · ${STATE_LABEL[session.state]}${index < 9 ? ` · ⌘${index + 1}` : ''}`}
            >
              <span className={`led led--${session.state}`} />
              {!collapsed &&
                (editing?.id === session.id ? (
                  <input
                    className="tab__rename"
                    value={editing.value}
                    maxLength={24}
                    autoFocus
                    spellCheck={false}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => setEditing({ id: session.id, value: event.target.value })}
                    onBlur={commitRename}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        commitRename()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        setEditing(null)
                      }
                    }}
                  />
                ) : (
                  <span className={session.owned ? 'tab__title' : 'tab__title tab__title--mirror'}>
                    {session.title}
                  </span>
                ))}
              {!collapsed && (room || pairMode) && (
                <span
                  className={
                    session.node && ownNode && session.node === ownNode
                      ? 'tab__badge tab__badge--mine'
                      : 'tab__badge tab__badge--peer'
                  }
                  title={
                    session.node && ownNode && session.node === ownNode
                      ? '这条终端跑在你这台机器上，对面看到的是同一块画面（属于这段配对，房间散了也不销毁）'
                      : '这条终端跑在对方那台机器上，你看到的是同一块画面（属于这段配对）'
                  }
                >
                  {session.node && ownNode && session.node === ownNode ? '自己共享' : '对方共享'}
                </span>
              )}
              {!collapsed && (!room || session.owned) && (
                <span
                  className="tab__close"
                  role="button"
                  tabIndex={-1}
                  title="关闭 ⌘W"
                  onClick={(event) => {
                    event.stopPropagation()
                    onClose(session.id)
                  }}
                  onKeyDown={() => undefined}
                >
                  ×
                </span>
              )}
            </button>
          </li>
          )
        })}
      </ul>

      <button type="button" className="newtab" onClick={onCreate} title="新建终端 ⌘T">
        <span className="newtab__plus">+</span>
        {!collapsed && <span>新建终端</span>}
        {!collapsed && <kbd>⌘T</kbd>}
      </button>

      <button
        type="button"
        className={readOnly ? 'modebtn modebtn--readonly' : 'modebtn'}
        onClick={onToggleReadOnly}
        title={
          readOnly
            ? '只读中：只能看，敲键盘不会发出去（⌘⇧L 切回可操作）'
            : '可操作：键盘会发到被控端（⌘⇧L 切成只读）'
        }
      >
        <span className="modebtn__dot" />
        {!collapsed && <span>{readOnly ? '只读' : '可操作'}</span>}
        {!collapsed && <kbd>⌘⇧L</kbd>}
      </button>

      <button
        type="button"
        className="modebtn"
        onClick={onSettings}
        title="设置：终端代理（新开的终端走 Clash）等"
      >
        <span className="modebtn__dot" />
        {!collapsed && <span>设置</span>}
        {!collapsed && <kbd>⚙</kbd>}
      </button>

      <button
        type="button"
        className="modebtn modebtn--disconnect"
        onClick={onDisconnect}
        title="离开这个客户端，回到在线列表（⌘⇧D）· 只是撤掉画面，对方机器上的终端继续跑"
      >
        <span className="modebtn__dot" />
        {!collapsed && <span>离开</span>}
        {!collapsed && <kbd>⌘⇧D</kbd>}
      </button>

      {!collapsed && (
        <footer className="sidebar__foot">
          {readOnly && <span className="foot__ro">只读模式</span>}
          {sessions.length} / 20 个会话
        </footer>
      )}
    </aside>
  )
}
