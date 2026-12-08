/**
 * 应用外壳：三个状态，一一对应地画出来。
 *
 *   S1 没上线（phase !== 'online' 或用户主动断开）   → 连接页 / 已断开页
 *   S2 上线了但没进房间（room === null）             → 在线客户端列表
 *   S3 一对一房间（room !== null）                   → 房间工作区
 *
 * 另有「我的终端」：不是第三个状态，它是 S2 上的一个入口 —— 进自己的宿主，
 * 看自己名下的私有终端，随时可以回列表。房间与此互斥。
 *
 * 会话列表放在这里而不是 TerminalPane 里，因为「切换标签」只是换一个
 * display 状态，xterm 实例不能重建 —— 重建会丢掉回滚缓冲和正在跑的程序。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AppSettings,
  ClientInfo,
  ConfigInfo,
  MenuCommand,
  PairMemory,
  PasswordInfo,
  RelayStatus,
  SessionAdoptedPayload
} from '../../shared/ipc'
import type { SessionState } from '../../shared/protocol'
import { AgentPanel } from './components/agent-panel'
import { SessionList, type SessionMeta } from './components/session-list'
import { TerminalPane } from './components/terminal-pane'
import { ConnectScreen } from './screens/connect'
import { DevicesScreen } from './screens/devices'
import { deviceLabel } from './lib/device-label'

const MAX_SESSIONS = 20

/**
 * 配对失败的这些错误码属于「这次输密码」而不是「应用出错了」：
 * 就地显示在密码框里，不往右上角的全局错误条上写。
 */
const JOIN_ERROR_CODES = new Set([
  'bad_password',
  'peer_busy',
  'busy',
  'offline',
  'no_password',
  'password_short',
  'empty'
])

/**
 * 标签元数据的本地存储。
 *
 * 键是 sessionId（relay 侧会话身份），不是 leafId —— leafId 每次进程启动都重新随机，
 * 拿它当身份的话重连之后标题、顺序、选中全部丢失。
 * 按 userData 隔离，所以「换一个客户端」天然是干净标签列。
 *
 * 按「可见域」分桶：`mine` = 自己的私有桌面，`pair:<pairId>` = 这段配对下的桌面。
 * 配对域的终端关房/关客户端都不销毁，所以它们也必须持久化 —— 下次打开还在原位。
 */
interface StoredTab {
  sessionId: string
  title: string
  order: number
}

interface StoredDevice {
  active: string | null
  items: StoredTab[]
}

type TabStore = Record<string, StoredDevice>

const TAB_STORE_KEY = 'rpty.tabs.v3'
/** v2 只有这一桶：老数据原样搬进 v3 的 mine。 */
const LEGACY_TAB_STORE_KEY = 'rpty.tabs.v2'
const MINE_KEY = 'mine'

function readTabStore(): TabStore {
  try {
    const raw = localStorage.getItem(TAB_STORE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as TabStore
      return parsed && typeof parsed === 'object' ? parsed : {}
    }
    const legacy = localStorage.getItem(LEGACY_TAB_STORE_KEY)
    if (!legacy) return {}
    const parsed = JSON.parse(legacy) as TabStore
    if (!parsed || typeof parsed !== 'object') return {}
    // v2 的键就是 mine（只存过自己桌面）。
    const migrated: TabStore = parsed[MINE_KEY] ? { [MINE_KEY]: parsed[MINE_KEY] } : {}
    writeTabStore(migrated)
    localStorage.removeItem(LEGACY_TAB_STORE_KEY)
    return migrated
  } catch {
    return {}
  }
}

/** 这段配对的标签桶；不在配对桌面里返回空。 */
function pairScopeKey(pairId: string): string {
  return `pair:${pairId}`
}

function writeTabStore(store: TabStore): void {
  try {
    localStorage.setItem(TAB_STORE_KEY, JSON.stringify(store))
  } catch {
    // 存不下就算了，标签还能用，只是重连后回到默认标题
  }
}

/**
 * 粗估一个尺寸给新 PTY，随后 fit() 会校准并发 SESSION_RESIZE。
 *
 * 之前量的是「当前 active 的面板」——新建第一个终端时它还不存在，
 * 新建后续终端时量到的是上一个标签的尺寸。改成量舞台本身，新终端一挂上就是对的，
 * 少一次创建后的 SIGWINCH（TUI 最怕开局被 resize 打断）。
 * 除数按 13px / lineHeight 1.2 的单元格（约 7.9 × 15.8）估。
 */
function estimateSize(): { cols: number; rows: number } {
  const stage = document.querySelector('.stage') as HTMLElement | null
  const width = (stage?.clientWidth ?? window.innerWidth - 216) - 28
  const height = (stage?.clientHeight ?? window.innerHeight) - 32
  return {
    cols: Math.max(20, Math.floor(width / 7.9)),
    rows: Math.max(8, Math.floor(height / 15.8))
  }
}

export default function App(): React.JSX.Element {
  const [status, setStatus] = useState<RelayStatus>({ phase: 'idle', agentOnline: false })
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [config, setConfig] = useState<ConfigInfo>({ url: '', hasToken: false })
  const [busy, setBusy] = useState(false)
  // 主进程的提示（例如「已新建客户端」）：应用内 Toast，几秒后自己消失。
  const [notice, setNotice] = useState('')
  /** 对方掉线后的剩余整秒；null = 不在等待状态 */
  const [peerGoneLeft, setPeerGoneLeft] = useState<number | null>(null)
  /** 倒计时的锚：第一次看到 half 时定下截止时间，后续 status 刷新不重置 */
  const peerGoneUntilRef = useRef<number | null>(null)
  /** 倒计时归零后由本端主动离开：用来抑制服务端回来的「你已离开通话」 */
  const autoLeftRef = useRef(false)
  const [readOnly, setReadOnly] = useState(false)
  const [error, setError] = useState('')
  /** 手动断开过：连接页要显示「已断开 + 重新连接」，而不是首次配置的样子 */
  const [detached, setDetached] = useState(false)
  /** 密码框当前对着谁：错误回调里要用最新值，避免闭包拿到旧的 */
  const joinTargetRef = useRef<ClientInfo | null>(null)
  /** 进了自己的桌面：node id；null = 停在列表 */
  const [privateNode, setPrivateNode] = useState<string | null>(null)
  /** 正在输密码要连的那个客户端；null = 没开密码框 */
  const [joinTarget, setJoinTarget] = useState<ClientInfo | null>(null)
  /** 密码框里原地显示的失败原因（密码错、对方忙…） */
  const [joinError, setJoinError] = useState('')
  const [joinBusy, setJoinBusy] = useState(false)
  /** 「我的密码」设置弹窗 */
  const [passwordOpen, setPasswordOpen] = useState(false)
  /** 设置面板（代理等）；左下角 ⚙ 打开 */
  const [settingsOpen, setSettingsOpen] = useState(false)
  /** Agent 侧栏折叠：菜单/快捷键发来的 toggle 计数，组件自己记得展开态 */
  const [agentToggle, setAgentToggle] = useState(0)
  /** 新建终端时「在哪台机器上开」的选择框；null = 没开 */
  const [createPicker, setCreatePicker] = useState<CreateTargetOption[] | null>(null)
  /** 本机记着的上次配对：离开通话会解除配对，这份记忆用来一键恢复 */
  const [pairMemory, setPairMemory] = useState<PairMemory | null>(null)
  /** 配对请求的超时计时：relay 不回话时也得把「连接中…」收掉，不能一直转 */
  const joinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const room = status.room ?? null
  const pair = status.pair ?? null
  const pairOpen = Boolean(status.pairOpen && pair)
  const pairId = pair?.id ?? ''
  const online = status.phase === 'online'
  const pairIdRef = useRef('')
  pairIdRef.current = pairId
  const pairOpenRef = useRef(false)
  pairOpenRef.current = pairOpen

  useEffect(() => {
    let alive = true
    void window.rpty.pairMemory().then((memory) => {
      if (alive) setPairMemory(memory)
    })
    return () => {
      alive = false
    }
  }, [status.phase, pair?.id, status.room?.id])

  const statusRef = useRef(status)
  statusRef.current = status
  const seqRef = useRef(0)
  const readOnlyRef = useRef(false)
  readOnlyRef.current = readOnly
  const privateNodeRef = useRef<string | null>(null)
  const activeIdRef = useRef<string | null>(null)
  const sessionsRef = useRef<SessionMeta[]>([])
  const roomRef = useRef(status.room ?? null)
  roomRef.current = status.room ?? null
  activeIdRef.current = activeId
  sessionsRef.current = sessions
  /** 进自己桌面时要从存储里选回来的那个 sessionId（只生效一次） */
  const pendingActiveRef = useRef<string | null>(null)

  /** 「我」= 我的客户端。列表按客户端展示，所以自己那条直接按 client id 认。 */
  const mySelf = (status.clients ?? []).find((item) => item.client === status.clientId)
  /** 我认领的宿主：自己机器上跑 PTY 的那个 agent */
  const ownHostNode = mySelf?.host ?? ''
  const ownHostNodeRef = useRef('')
  ownHostNodeRef.current = ownHostNode
  const myClientId = status.clientId ?? ''
  const myClientIdRef = useRef('')
  myClientIdRef.current = myClientId

  // ---------------------------------------------------------- 标签持久化

  /** 当前这一屏属于哪个标签桶：房间也跟着配对走（房间和配对是同一批终端）。 */
  const currentScopeKey = useCallback((): string | null => {
    if (roomRef.current) {
      const id = roomRef.current.pairId
      return id ? pairScopeKey(id) : null
    }
    if (privateNodeRef.current !== null) return MINE_KEY
    // 只有真的站在配对桌面才算配对桶：光「有配对关系」不算，否则
    // 我的终端会往 pair:<id> 里写，重启后标签跑到错误的那一屏去。
    if (pairOpenRef.current && pairIdRef.current) return pairScopeKey(pairIdRef.current)
    return null
  }, [])

  const persistTabs = useCallback(() => {
    const scope = currentScopeKey()
    if (!scope || sessionsRef.current.length === 0) return
    const items = sessionsRef.current
      .filter((item) => item.sessionId)
      .map((item, index) => ({
        sessionId: item.sessionId as string,
        title: item.title,
        order: item.order ?? index
      }))
    if (items.length === 0) return
    const store = readTabStore()
    store[scope] = {
      active:
        sessionsRef.current.find((item) => item.id === activeIdRef.current)?.sessionId ?? null,
      items
    }
    writeTabStore(store)
  }, [currentScopeKey])

  /** 把主进程的会话快照合进标签列（按 leafId 去重，可以反复调）。 */
  const applySnapshot = useCallback((list: SessionAdoptedPayload[]) => {
    if (!Array.isArray(list) || list.length === 0) return
    // 标签桶按可见域取：房间/配对桌面用 pair:<id>，自己的桌面用 mine。
    const scope = currentScopeKey()
    const saved = scope ? readTabStore()[scope] : undefined
    const savedById = new Map((saved?.items ?? []).map((item) => [item.sessionId, item]))
    setSessions((prev) => {
      const known = new Set(prev.map((item) => item.id))
      const added = list
        .filter((item) => !known.has(item.leafId))
        .map((item) => {
          // 编号跟被控机走：两个窗口看到的是同一个「终端 N」。
          if (item.index > seqRef.current) seqRef.current = item.index
          const old = savedById.get(item.sessionId)
          // 名字的优先级和 onAdopted 一致：relay（两端一致的真值）> 本机这份标签记忆 > 「终端 N」。
          // 启动时的快照会带 relay 上的 title —— 漏了这一步，重连后对面改过的名字会退回「终端 N」。
          const title = item.title || old?.title || tabTitle(item.index || ++seqRef.current)
          return {
            id: item.leafId,
            sessionId: item.sessionId,
            title,
            index: item.index || undefined,
            renamed: Boolean(item.title),
            order: old?.order ?? item.index,
            state: 'active' as const,
            owned: item.owned,
            owner: item.owner,
            cols: item.cols,
            rows: item.rows,
            node: item.node,
            pair: item.pair
          }
        })
      if (added.length === 0) return prev
      const merged = [...prev, ...added].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      setActiveId((current) => {
        const want = pendingActiveRef.current ?? saved?.active
        const hit = want ? merged.find((item) => item.sessionId === want) : undefined
        if (hit) pendingActiveRef.current = null
        return hit?.id ?? current ?? merged[0].id
      })
      return merged
    })
  }, [currentScopeKey])

  useEffect(() => {
    persistTabs()
  }, [sessions, activeId, persistTabs, pairId])

  useEffect(() => {
    void window.rpty.getConfigInfo().then(setConfig)
    void window.rpty.getStatus().then(setStatus)
    void window.rpty.getReadOnly().then(setReadOnly)
  }, [])

  // ---------------------------------------------------------- 事件订阅

  useEffect(() => {
    const offStatus = window.rpty.onStatus((next) => {
      setStatus(next)
      if (next.phase === 'online') setBusy(false)
      // 房间开了 = 密码对了：密码框可以收了，上一间房留下的提示也该走了。
      if (next.room) {
        if (joinTimerRef.current) clearTimeout(joinTimerRef.current)
        setJoinTarget(null)
        setJoinError('')
        setJoinBusy(false)
        setError('')
      }
    })

    const offState = window.rpty.onState(({ leafId, state }) => {
      setSessions((prev) =>
        prev.map((item) => (item.id === leafId ? { ...item, state } : item))
      )
    })

    const offExit = window.rpty.onExit(({ leafId }) => {
      setSessions((prev) =>
        prev.map((item) => (item.id === leafId ? { ...item, state: 'exited' } : item))
      )
    })

    // 宿主上已有会话（房间里的另一台机器、或我上次留下的）：挂上去镜像同一块终端。
    const offAdopted = window.rpty.onAdopted(
      ({ leafId, sessionId, owned, index, cols, rows, node, owner, title: relayTitle, pair }) => {
        setSessions((prev) => {
          if (prev.some((item) => item.id === leafId)) return prev
          if (index > seqRef.current) seqRef.current = index
          const scope = currentScopeKey()
          const saved = scope
            ? readTabStore()[scope]?.items.find((item) => item.sessionId === sessionId)
            : undefined
          // 名字的优先级：relay（两端一致的真值）> 本机这份标签记忆 > 「终端 N」
          const title = relayTitle || saved?.title || tabTitle(index || ++seqRef.current)
          const order = saved?.order ?? index
          const wantActive = pendingActiveRef.current === sessionId
          if (wantActive) pendingActiveRef.current = null
          setActiveId((current) => (wantActive ? leafId : (current ?? leafId)))
          return [
            ...prev,
            {
              id: leafId,
              sessionId,
              title,
              index: index || undefined,
              renamed: Boolean(relayTitle),
              order,
              state: 'active' as const,
              owned,
              owner,
              cols,
              rows,
              node,
              pair: pair || undefined
            }
          ].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        })
      }
    )

    const offOwned = window.rpty.onOwned(({ leafId, owned }) => {
      setSessions((prev) => prev.map((item) => (item.id === leafId ? { ...item, owned } : item)))
    })

    const offRemoved = window.rpty.onRemoved(({ leafId }) => {
      setSessions((prev) => {
        const next = prev.filter((item) => item.id !== leafId)
        if (activeIdRef.current === leafId) {
          setActiveId(next.length > 0 ? next[next.length - 1].id : null)
        }
        return next
      })
    })

    const offResized = window.rpty.onResized(({ leafId, cols, rows }) => {
      setSessions((prev) =>
        prev.map((item) => (item.id === leafId ? { ...item, cols, rows } : item))
      )
    })

    // relay 定号 / 改号：标题跟它走，用户自己改过名的不动。
    // 以前创建端用本地计数器、镜像端用 relay 编号，同一个终端两边一个叫「终端 42」、
    // 一个叫「终端 50」。
    const offIndexed = window.rpty.onIndexed(({ leafId, index }) => {
      setSessions((prev) =>
        prev.map((item) => {
          if (item.id !== leafId) return item
          const title = item.renamed ? item.title : tabTitle(index)
          return { ...item, index, title, order: item.renamed ? item.order : index }
        })
      )
    })

    // 终端被改名：名字的权威在 relay，自己改的和对方改的都走这一条。
    // 不在本端先改标题 —— 两边各写一份必然出现"我这里是构建、他那里还是终端 3"。
    const offRenamed = window.rpty.onRenamed(({ leafId, title }) => {
      setSessions((prev) =>
        prev.map((item) => {
          if (item.id !== leafId) return item
          if (!title) return { ...item, renamed: false, title: tabTitle(item.index ?? 1) }
          return { ...item, title, renamed: true }
        })
      )
    })

    const offError = window.rpty.onError(({ code, message }) => {
      // 配对失败是"这次尝试"的事：显示在密码框里，不往全局横幅上写。
      if (JOIN_ERROR_CODES.has(code) || joinTargetRef.current) {
        if (joinTimerRef.current) clearTimeout(joinTimerRef.current)
        setJoinBusy(false)
        setJoinError(message || `配对失败（${code}）`)
        return
      }
      setError(message ? `${message}（${code}）` : code)
    })

    const offReadOnly = window.rpty.onReadOnly((value) => setReadOnly(value))

    // 房间关了：终端属于配对，不跟着房间走 —— 只清掉房间这一层状态。
    const offRoomClosed = window.rpty.onRoomClosed(({ reason, peerName, byMe }) => {
      privateNodeRef.current = null
      // 房间没了：正在跑的 Agent 任务不能继续往一条已结束的终端里写。
      void window.rpty.agentTaskStop('')
      // 没有配对（旧 relay / 旧客户端开的终端）才清屏；配对终端继续留在桌面上。
      if (!roomRef.current?.pairId && !pairIdRef.current) {
        setSessions([])
        setActiveId(null)
        setPrivateNode(null)
      } else {
        setPrivateNode(null)
      }
      // 倒计时归零时我们已经自己走了：这条是回声，别再弹一次。
      if (autoLeftRef.current) {
        autoLeftRef.current = false
        return
      }
      setError(
        reason === 'gone'
          ? '这间通话已经结束（服务端不再认它）'
          : reason === 'peer_timeout'
            ? peerName
              ? `${peerName} 掉线超过 30 秒，通话已结束`
              : '对方掉线超过 30 秒，通话已结束'
            : byMe
              ? '你已离开通话'
              : peerName
                ? `${peerName} 离开了通话`
                : '通话已结束'
      )
    })

    const offPairClosed = window.rpty.onPairClosed(({ byMe }) => {
      void window.rpty.agentTaskStop('')
      setSessions([])
      setActiveId(null)
      setPrivateNode(null)
      privateNodeRef.current = null
      setError(
        byMe ? '已解除配对：挂在这段配对下的终端已结束' : '对方解除了配对：那段配对下的终端已结束'
      )
    })

    return () => {
      offStatus()
      offState()
      offExit()
      offAdopted()
      offOwned()
      offRemoved()
      offResized()
      offIndexed()
      offRenamed()
      offError()
      offReadOnly()
      offRoomClosed()
      offPairClosed()
    }
  }, [])

  // ---------------------------------------------------------- 连接

  const handleConnect = useCallback(async (url: string, token: string) => {
    setBusy(true)
    setError('')
    try {
      const next = await window.rpty.connect({ url, token })
      setStatus(next)
      if (next.phase === 'error') setError(next.message ?? '连接失败')
      else {
        setDetached(false)
        setPrivateNode(null)
        privateNodeRef.current = null
        setSessions([])
        setActiveId(null)
        setJoinTarget(null)
        void window.rpty.getConfigInfo().then(setConfig)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  /**
   * 断开中继：只断这台客户端到 relay 的链路，宿主上的 PTY 一个都不动。
   *
   * 标签必须清掉 —— 重连后会话会重新以 adopt 的方式回来，留着旧标签就会重复。
   */
  const handleDisconnect = useCallback(async () => {
    setError('')
    try {
      await window.rpty.disconnect()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSessions([])
      setActiveId(null)
      setStatus({ phase: 'idle', agentOnline: false })
      setPrivateNode(null)
      privateNodeRef.current = null
      setJoinTarget(null)
      setJoinError('')
      setDetached(true)
    }
  }, [])

  const handleReconnect = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      const next = await window.rpty.reconnect()
      setStatus(next)
      if (next.phase === 'error') setError(next.message ?? '重连失败')
      else {
        setDetached(false)
        setSessions([])
        setActiveId(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  // ---------------------------------------------------------- 只读

  const toggleReadOnly = useCallback(async () => {
    // 用 ref 读当前值：菜单订阅只建一次，闭包里的 readOnly 会是首次渲染的旧值。
    const next = await window.rpty.setReadOnly(!readOnlyRef.current)
    setReadOnly(next)
  }, [])

  // ---------------------------------------------------------- 会话操作

  const createSession = useCallback(async (targetNode?: string) => {
    if (sessionsRef.current.length >= MAX_SESSIONS) {
      setError(`最多 ${MAX_SESSIONS} 个终端`)
      return
    }
    const roomNow = roomRef.current
    if (!roomNow && privateNodeRef.current === null && !pairOpenRef.current) return
    // 配对桌面没有「当前节点」：⌘T 默认开在自己宿主机上（PTY 在本机跑，
    // 对方看得见）；本机宿主没起来时明确报错，不要静默什么都不做。
    if (!roomNow && privateNodeRef.current === null && !ownHostNodeRef.current) {
      setError('本机宿主没上线：配对桌面里新建终端需要本机 agent 在跑')
      return
    }
    setError('')
    const { cols, rows } = estimateSize()
    const leafId = crypto.randomUUID()
    // 编号由 relay 定（房间一套、私有桌面一套）。这里先按当前可见的最大号 +1 占个位，
    // 收到 relay 的真号后 onIndexed 会改掉 —— 两个窗口才会显示同一个「终端 N」。
    const guess =
      sessionsRef.current.reduce((max, item) => Math.max(max, item.index ?? 0), 0) + 1
    // 房间里没有私有终端：开在谁的机器上都进房间，标签只标「自己共享 / 对方共享」。
    const title = tabTitle(guess)
    // 先乐观插标签再发请求：连点两下会立刻出现两个标签，
    // 各自走自己的 IPC，不会因为上一发还没回来就被吃掉。
    setSessions((prev) => {
      const maxOrder = prev.reduce((max, item) => Math.max(max, item.order ?? -1), -1)
      return [
        ...prev,
        {
          id: leafId,
          title,
          state: 'connecting',
          owned: true,
          owner: roomNow ? '' : myClientIdRef.current,
          node: targetNode ?? privateNodeRef.current ?? ownHostNodeRef.current ?? undefined,
          index: guess,
          renamed: false,
          // 房间里顺序只认 relay 的编号，两端才会一模一样。
          order: roomNow ? guess : maxOrder + 1
        }
      ]
    })
    setActiveId(leafId)
    // 房间里的机器由用户在弹窗里选（对方优先）；私有桌面就是自己这台。
    const target =
      targetNode ??
      (roomNow ? undefined : (privateNodeRef.current ?? ownHostNodeRef.current ?? undefined))
    const result = await window.rpty.create({ leafId, cols, rows, target })
    if (!result.ok) {
      setSessions((prev) => prev.filter((item) => item.id !== leafId))
      setError(result.error ?? '创建终端失败')
      return
    }
    if (result.sessionId) {
      const sessionId = result.sessionId
      setSessions((prev) =>
        prev.map((item) =>
          item.id === leafId
            ? {
                ...item,
                sessionId,
                title: item.renamed ? item.title : tabTitle(item.index ?? 1)
              }
            : item
        )
      )
    }
  }, [])

  /**
   * 新建终端：先决定「在哪台机器上开」。
   *
   * 房间里有两台机器可选时必须问一句 —— 以前不问，控制端点「新建终端」直接
   * 开在自己的宿主上，用户以为在操作对方机器，看到的却是本机 shell。
   */
  const requestCreate = useCallback(async () => {
    const roomNow = roomRef.current
    const nodes = (statusRef.current.nodes ?? []).filter((item) => item.online)
    if (!roomNow) {
      await createSession(privateNodeRef.current ?? undefined)
      return
    }
    const peerNode = roomNow.peer.host
      ? nodes.find((item) => item.node === roomNow.peer.host)
      : undefined
    const ownNode = ownHostNode ? nodes.find((item) => item.node === ownHostNode) : undefined
    const options: CreateTargetOption[] = []
    if (peerNode) {
      options.push({
        node: peerNode.node,
        title: `共享对方 · ${peerNode.name || peerNode.node}`,
        hint: 'PTY 跑在对方那台机器上，这条终端在对面标「自己共享」，我这边标「对方共享」'
      })
    }
    if (ownNode) {
      options.push({
        node: ownNode.node,
        title: `共享自己 · ${ownNode.name || ownNode.node}`,
        hint: 'PTY 跑在我这台机器上，这条终端在我这侧标「自己共享」，对面标「对方共享」'
      })
    }
    if (options.length > 1) {
      setError('')
      setCreatePicker(options)
      return
    }
    if (options.length === 0) {
      setError('双方宿主都不在线，开不了终端')
      return
    }
    await createSession(options[0].node)
  }, [createSession, ownHostNode])

  const closeSession = useCallback(async (leafId: string) => {
    // 房间里的共享终端只有创建它那一端能关：否则撤掉画面，两端的列表就不一样了。
    if (roomRef.current) {
      const target = sessionsRef.current.find((item) => item.id === leafId)
      if (target && !target.owned) {
        setError('这条终端跑在对方那台机器上，只有创建它的一端能关闭')
        return
      }
    }
    await window.rpty.close(leafId)
    setSessions((prev) => {
      const next = prev.filter((item) => item.id !== leafId)
      if (activeIdRef.current === leafId) {
        setActiveId(next.length > 0 ? next[next.length - 1].id : null)
      }
      return next
    })
  }, [])

  /**
   * 改名：只把意图交给主进程，标题等 relay 的回执再改。
   *
   * 本地先改会让"我改了但对方没变"这种半成功看起来像成功了 ——
   * 而这条路本来就是为了两个人看到同一个名字。
   */
  const renameSession = useCallback((leafId: string, title: string) => {
    const clean = title.trim().slice(0, 24)
    if (!clean) return
    window.rpty.rename(leafId, clean)
  }, [])

  // 屏幕上的标签：房间看全部（relay 已经筛过），且只按 relay 的编号排序 ——
  // 两端集合一致、顺序也一致，唯一差别是「自己共享 / 对方共享」的标注。
  const visibleSessions = useMemo(() => {
    if (room || pairOpen) {
      // 房间与配对桌面是同一批终端：只按 relay 的编号排，两端集合与顺序一致。
      const scoped = pairId ? sessions.filter((item) => !item.pair || item.pair === pairId) : sessions
      return [...scoped].sort(
        (a, b) => (a.index ?? a.order ?? 0) - (b.index ?? b.order ?? 0)
      )
    }
    if (!myClientId) return sessions.filter((item) => !item.pair)
    return sessions.filter((item) => !item.pair && (!item.owner || item.owner === myClientId))
  }, [sessions, room, pairOpen, pairId, myClientId])

  const stepTab = useCallback(
    (delta: number) => {
      if (visibleSessions.length === 0) return
      const current = visibleSessions.findIndex((item) => item.id === activeIdRef.current)
      const base = current < 0 ? 0 : current
      const next = (base + delta + visibleSessions.length) % visibleSessions.length
      setActiveId(visibleSessions[next].id)
    },
    [visibleSessions]
  )

  const gotoTab = useCallback(
    (index: number) => {
      const target = visibleSessions[index]
      if (target) setActiveId(target.id)
    },
    [visibleSessions]
  )

  // 空桌面不自动建终端：进到一台没有终端的机器时显示空状态，等用户按 ⌘T。
  // 以前这里 0.7 秒后自动 createSession，副作用是一个刚建的新客户端会未经询问
  // 就在宿主上多 spawn 一个 shell —— 见 openspec/changes/start-at-device-list。

  // ---------------------------------------------------------- 我的终端 / 房间

  /** 进自己的桌面：只看自己宿主上的私有终端，随时回列表。 */
  const openMine = useCallback(async () => {
    if (!ownHostNode) {
      setError('本机宿主没上线：这台机器上的 agent 没在跑（或还没注册节点）。起来之后再点一次。')
      return
    }
    setError('')
    setSessions([])
    setActiveId(null)
    privateNodeRef.current = ownHostNode
    pendingActiveRef.current = readTabStore()[MINE_KEY]?.active ?? null
    await window.rpty.activateNode(ownHostNode)
    setPrivateNode(ownHostNode)
    const list = await window.rpty.snapshotSessions()
    applySnapshot(list)
  }, [ownHostNode, applySnapshot])

  /** 进配对桌面：不进通话也能看这段配对下的终端（对方离线也在）。 */
  const openPairWorkspace = useCallback(async () => {
    setError('')
    setSessions([])
    setActiveId(null)
    privateNodeRef.current = null
    pendingActiveRef.current = pairId ? (readTabStore()[pairScopeKey(pairId)]?.active ?? null) : null
    const ok = await window.rpty.openPair()
    if (!ok) {
      setError('还没有配对：点一个客户端输密码，配对成功后这里会常驻')
      return
    }
    const list = await window.rpty.snapshotSessions()
    applySnapshot(list)
  }, [pairId, applySnapshot])

  /** 回列表：撤画面、不动 PTY。 */
  const closeWorkspace = useCallback(async () => {
    privateNodeRef.current = null
    // 必须读 ref 而不是闭包里的 pairOpen：这个回调的依赖是 []（故意不随状态重建），
    // 闭包里会一直是首次渲染那个 false，于是「在配对桌面点离开」根本不调 closePair，
    // 主进程仍在配对模式，界面就一直停在配对桌面 —— 退不出去。
    if (pairOpenRef.current) await window.rpty.closePair()
    await window.rpty.activateNode(null)
    setPrivateNode(null)
    setSessions([])
    setActiveId(null)
    setError('')
  }, [])

  /** 点卡片：先要密码，输了再连 —— 不再有「对方同意」这一步。 */
  const openJoin = useCallback((item: ClientInfo) => {
    setError('')
    setJoinError('')
    setJoinBusy(false)
    setJoinTarget(item)
    joinTargetRef.current = item
  }, [])

  const closeJoin = useCallback(() => {
    if (joinTimerRef.current) clearTimeout(joinTimerRef.current)
    joinTargetRef.current = null
    setJoinTarget(null)
    setJoinError('')
    setJoinBusy(false)
  }, [])

  /** 提交密码：主进程发 ROOM_JOIN，结果由 relay 回（房间开 / 报错）。 */
  const submitJoin = useCallback(async (password: string) => {
    const target = joinTarget
    if (!target) return
    setJoinBusy(true)
    setJoinError('')
    if (joinTimerRef.current) clearTimeout(joinTimerRef.current)
    // 8 秒没有回音：旧 relay 会把 ROOM_JOIN 当成未知信令，界面就会一直停在「连接中…」。
    joinTimerRef.current = setTimeout(() => {
      setJoinBusy(false)
      setJoinError('中继没有响应，可能服务端版本不匹配，稍后再试')
    }, 8000)
    const result = await window.rpty.joinRoom(target.client, password)
    if (!result.ok) {
      if (joinTimerRef.current) clearTimeout(joinTimerRef.current)
      setJoinBusy(false)
      setJoinError(result.message ?? '连不上')
    }
  }, [joinTarget])

  /**
   * 用本机记着的配对一键恢复。
   *
   * 记着密码就直接进房；没有密码（比如上一版留下的旧配对）就把这个客户端
   * 丢进密码框，让人补一次 —— 别拿空密码去撞 relay 再回一句看不懂的错。
   */
  const rejoinPair = useCallback(async () => {
    setError('')
    if (!pairMemory) return
    if (!pairMemory.password) {
      openJoin({
        client: pairMemory.client,
        name: pairMemory.name,
        host: pairMemory.host
      })
      return
    }
    setBusy(true)
    const result = await window.rpty.rejoinPairMemory()
    setBusy(false)
    if (!result.ok) {
      setError(result.message ?? '恢复失败：对方可能改了密码，点它重新输一次')
      return
    }
    void window.rpty.getStatus().then(setStatus)
  }, [pairMemory, openJoin])

  /** 按本机清单把上次这段配对开着的终端重开出来。 */
  const restorePairSessions = useCallback(async () => {
    const result = await window.rpty.restorePair()
    setError(result.ok ? '' : (result.message ?? '恢复失败'))
    const list = await window.rpty.snapshotSessions()
    applySnapshot(list)
  }, [applySnapshot])

  const openPasswordSettings = useCallback(() => {
    setPasswordOpen(true)
  }, [])

  /** 主动离开房间：relay 会把另一端一起带回列表。 */
  const leaveRoom = useCallback(async () => {
    await window.rpty.leaveRoom()
    setSessions([])
    setActiveId(null)
    setJoinTarget(null)
    setJoinError('')
  }, [])

  /**
   * 房间开了：主进程已经把观看范围切到房间，这里只要把标签列铺出来。
   *
   * 顺序很重要 —— 先清空再拉快照，否则上一屏的私有标签会和房间里的混在一起。
   */
  const roomId = room?.id ?? ''
  useEffect(() => {
    if (!roomId) return
    setPrivateNode(null)
    privateNodeRef.current = null
    setSessions([])
    setActiveId(null)
    setJoinTarget(null)
    setJoinError('')
    // 新一次通话：上一间房留下的"自动离开"标记不该带进来。
    autoLeftRef.current = false
    void window.rpty.snapshotSessions().then(applySnapshot)
  }, [roomId, applySnapshot])

  // 对方掉线倒计时：锚点只定一次，按 250ms 刷到「剩余整秒」。
  // 用 grace（relay 下发的宽限秒数）而不是写死 30，服务端改时长这里自动跟。
  useEffect(() => {
    if (!room || room.phase !== 'half') {
      peerGoneUntilRef.current = null
      setPeerGoneLeft(null)
      return
    }
    if (peerGoneUntilRef.current === null) {
      peerGoneUntilRef.current = Date.now() + Math.max(1, room.grace ?? 30) * 1000
    }
    const tick = (): void => {
      const until = peerGoneUntilRef.current
      if (until === null) return
      setPeerGoneLeft(Math.max(0, Math.ceil((until - Date.now()) / 1000)))
    }
    tick()
    const timer = window.setInterval(tick, 250)
    return () => window.clearInterval(timer)
  }, [room?.id, room?.phase, room?.grace])

  // 倒计时归零：不停在房间里等服务端，直接结束通话回在线列表。
  useEffect(() => {
    if (peerGoneLeft !== 0) return
    if (!roomRef.current) return
    if (autoLeftRef.current) return
    autoLeftRef.current = true
    const seconds = roomRef.current.grace ?? 30
    setNotice(`对方 ${seconds} 秒没有回来，通话已结束`)
    void leaveRoom()
  }, [peerGoneLeft, leaveRoom])

  // 房间没了：清屏（原因提示由 onRoomClosed 负责）。
  const prevRoomIdRef = useRef('')
  useEffect(() => {
    if (prevRoomIdRef.current && !roomId) {
      setSessions([])
      setActiveId(null)
    }
    prevRoomIdRef.current = roomId
  }, [roomId])

  // ---------------------------------------------------------- 菜单与快捷键

  const workspaceOpen = !!(room || privateNode || pairOpen)
  const closeOrLeaveRef = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    closeOrLeaveRef.current = async () => {
      if (roomRef.current) {
        // 离开通话只是挂电话：配对还在，配对下的终端也还在（关房不杀 PTY）。
        // 解除配对是另一个显式动作（设备列表的配对卡里）。
        await leaveRoom()
        return
      }
      if (pairOpenRef.current) {
        await closeWorkspace()
        return
      }
      if (privateNodeRef.current) await closeWorkspace()
    }
  }, [leaveRoom, closeWorkspace])

  const requestCreateRef = useRef(requestCreate)
  requestCreateRef.current = requestCreate

  useEffect(() => {
    const offNotice = window.rpty.onNotice((text: string) => setNotice(text))
    return offNotice
  }, [])

  // Toast 自己退场：8 秒，够读完但不占地方；点一下也能关。
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 8000)
    return () => clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    const offMenu = window.rpty.onMenu((command: MenuCommand, arg?: number) => {
      switch (command) {
        case 'new-tab':
          void requestCreateRef.current()
          break
        case 'close-tab':
          if (activeIdRef.current) void closeSession(activeIdRef.current)
          break
        case 'next-tab':
          stepTab(1)
          break
        case 'prev-tab':
          stepTab(-1)
          break
        case 'goto-tab':
          if (typeof arg === 'number') gotoTab(arg)
          break
        case 'toggle-sidebar':
          setCollapsed((value) => !value)
          break
        case 'toggle-readonly':
          void toggleReadOnly()
          break
        case 'toggle-agent':
          setAgentToggle((value) => value + 1)
          break
        case 'devices':
          void closeOrLeaveRef.current()
          break
        case 'disconnect':
          // 在工作区里按 ⌘⇧D = 回列表；停在列表上才是断中继。
          if (workspaceOpen) void closeOrLeaveRef.current()
          else void handleDisconnect()
          break
        case 'reconnect':
          // 菜单「重新连接 relay ⌘R」：以前这里错发成 new-tab，按 ⌘R 会开一个终端。
          void handleReconnect()
          break
        default:
          break
      }
    })
    return offMenu
  }, [closeSession, stepTab, gotoTab, toggleReadOnly, handleDisconnect, workspaceOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const meta = event.metaKey || event.ctrlKey
      if (!meta) return
      // ⌘J：折叠 / 展开侧栏 Agent（⌘K 被 xterm 清屏占了，所以选 J）。
      if (!event.shiftKey && (event.key === 'j' || event.key === 'J')) {
        event.preventDefault()
        event.stopPropagation()
        setAgentToggle((value) => value + 1)
        return
      }
      const digit = Number.parseInt(event.key, 10)
      if (Number.isFinite(digit) && digit >= 1 && digit <= 9) {
        event.preventDefault()
        event.stopPropagation()
        gotoTab(digit - 1)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [gotoTab])

  // ---------------------------------------------------------- 渲染

  // S1：没有连上中继（或用户主动断开）。这一屏只做一件事：建立链路。
  // 但手上还有终端时不能退到这一屏：一退，工作区连同里面的 xterm 实例一起被卸载，
  // 回滚缓冲、正在跑的程序、光标位置全丢，重连回来就是一块空屏 —— 用户看到的
  // 就是「画面被我们自己清空了」。这时留在工作区，靠顶部的「正在重连 relay…」说话。
  const keepWorkbench = sessions.length > 0 && !detached && status.phase !== 'error'
  if (!keepWorkbench && (detached || !online || status.phase === 'error')) {
    return (
      <ConnectScreen
        initialUrl={config.url}
        hasToken={config.hasToken}
        busy={busy}
        error={error}
        detached={detached}
        reason="self"
        onConnect={(url, token) => void handleConnect(url, token)}
        onReconnect={() => void handleReconnect()}
      />
    )
  }

  // S2：上线了、没进房间、也没停在配对桌面 —— 在线客户端列表。
  if (!room && !privateNode && !pairOpen) {
    return (
      <>
        <DevicesScreen
          clients={status.clients ?? []}
          selfClientId={status.clientId}
          online={online}
          busy={busy}
          error={error}
          onJoin={openJoin}
          onPasswordSettings={openPasswordSettings}
          onSettings={() => setSettingsOpen(true)}
          passwordIsDefault={status.passwordIsDefault}
          pair={pair}
          restorable={status.restorable ?? 0}
          onRestore={() => void restorePairSessions()}
          onUnpair={() => void window.rpty.unpair()}
          onOpenPair={() => void openPairWorkspace()}
          pairMemory={pairMemory}
          onRejoin={rejoinPair}
          onExitRelay={() => void handleDisconnect()}
          onReload={() => void window.rpty.getStatus().then(setStatus)}
          // 入口常驻：没宿主也要能点一次，点了会明确告诉你「本机 agent 没起来」，
          // 而不是把一个按钮藏起来让用户猜自己的终端去哪了。
          onOpenMine={() => void openMine()}
        />
        <JoinDialog
          target={joinTarget}
          busy={joinBusy}
          error={joinError}
          onSubmit={(password) => void submitJoin(password)}
          onClose={closeJoin}
        />
        {passwordOpen && <PasswordDialog onClose={() => setPasswordOpen(false)} />}
        {settingsOpen && <SettingsDialog onSettingsOpen={setSettingsOpen} onNotice={setNotice} />}
        <Toast text={notice} onClose={() => setNotice('')} />
      </>
    )
  }

  // S3：一对一房间；或「我的终端」（S2 的入口，视觉上同一套工作区）。
  const activeDevice = (status.nodes ?? []).find((item) => item.node === privateNode)
  // 对方名字可能晚到（它比我后重连，relay 手里还没有它的卡片）：先用在线列表补，
  // 再退到「对方」，别把一个裸 client id 摆到标题栏上。
  const peerLabel = room
    ? room.peer.name ||
      (status.clients ?? []).find((item) => item.client === room.peer.client)?.name ||
      '对方'
    : ''
  const title = room
    ? peerLabel
    : pairOpen
      ? pair?.peer.name || pair?.peer.client || '配对'
      : activeDevice
        ? deviceLabel(activeDevice)
        : (privateNode ?? '')
  const banner = !online
    ? status.phase === 'connecting' || status.phase === 'offline'
      ? '正在重连 relay…'
      : 'relay 已断开'
    : room?.phase === 'half'
      ? `对方掉线，正在等他回来 · 还剩 ${peerGoneLeft ?? room.grace ?? 30} 秒`
      : pairOpen && pair && pair.peerOnline === false
        ? `${pair.peer.name || '对方'} 不在线 · 这段配对下的终端仍然在跑`

      : !room && !status.agentOnline
        ? '本机宿主不在线'
        : ''

  const visibleActiveId = visibleSessions.some((item) => item.id === activeId)
    ? activeId
    : (visibleSessions[0]?.id ?? null)
  const activeSession = visibleSessions.find((item) => item.id === visibleActiveId) ?? null
  /**
   * Agent 历史的落盘键：可见域 + relay 的 sessionId。
   * 和终端用同一个 ID：终端在，记忆就在；重启/重连接得上。
   */
  const agentScope = pairOpen && pairId ? pairScopeKey(pairId) : (privateNode !== null ? MINE_KEY : 'mine')
  const agentSessionKey = activeSession?.sessionId
    ? `${agentScope}|${activeSession.sessionId}`
    : ''

  return (
    <div className="app">
      <SessionList
        sessions={visibleSessions}
        activeId={visibleActiveId}
        collapsed={collapsed}
        phase={status.phase}
        agentOnline={room ? true : status.agentOnline}
        hostname={title}
        readOnly={readOnly}
        onSelect={setActiveId}
        onCreate={() => void requestCreate()}
        onClose={(id) => void closeSession(id)}
        onRename={renameSession}
        onSettings={() => setSettingsOpen(true)}
        onToggle={() => setCollapsed((value) => !value)}
        onToggleReadOnly={() => void toggleReadOnly()}
        onDisconnect={() => void closeOrLeaveRef.current()}
        onBack={() => void closeOrLeaveRef.current()}
        backLabel={room ? '离开通话' : '设备列表'}
        room={!!room}
        pairMode={pairOpen}
        ownNode={ownHostNode}
      />

      <main className="stage">
        {banner && <div className={`banner banner--${status.phase}`}>{banner}</div>}

        <div className={readOnly ? 'panes panes--readonly' : 'panes'}>
          {visibleSessions.map((session) => (
            <TerminalPane
              key={session.id}
              leafId={session.id}
              active={session.id === visibleActiveId}
              readOnly={readOnly}
              sizeLock={
                !session.owned && session.cols && session.rows
                  ? { cols: session.cols, rows: session.rows }
                  : undefined
              }
            />
          ))}

          {visibleSessions.length === 0 && (
            <div className="empty">
              <p className="empty__title">还没有终端</p>
              <p className="empty__hint">
                {room || pairOpen
                  ? '按 ⌘T 在配对里开一个，两边都能看见'
                  : '按 ⌘T 新建一个'}
              </p>
              <button type="button" className="btn btn--primary" onClick={() => void requestCreate()}>
                新建终端
              </button>
            </div>
          )}
        </div>

        {error && (
          <div className="toast" onClick={() => setError('')} role="presentation">
            {error}
          </div>
        )}

        <Toast text={notice} onClose={() => setNotice('')} />
      </main>

      {agentSessionKey && activeSession && (
        <AgentPanel
          sessionKey={agentSessionKey}
          leafId={activeSession.id}
          title={activeSession.title}
          machine={activeSession.node}
          owned={activeSession.owned}
          readOnly={readOnly}
          toggleSignal={agentToggle}
          onNotice={setNotice}
        />
      )}

      <TargetPicker
        options={createPicker}
        onPick={(node) => {
          setCreatePicker(null)
          void createSession(node)
        }}
        onClose={() => setCreatePicker(null)}
      />

      {settingsOpen && <SettingsDialog onSettingsOpen={setSettingsOpen} onNotice={setNotice} />}
    </div>
  )
}

/**
 * 设置面板（左下角 ⚙）。
 *
 * 目前只有「终端代理」：开 PTY 时把 HTTP(S)_PROXY / ALL_PROXY 塞进环境变量，
 * 让终端里的 git clone / curl / npm 走代理 —— 不是给 rpty 自己的 WSS 用。
 *
 * 刻意写明「只对新开的终端生效」：已经在跑的 shell 不会因为改设置而改道，
 * 否则用户会看到"两个窗口一个走了代理一个没走"，比不生效更难查。
 */
function SettingsDialog({
  onSettingsOpen,
  onNotice
}: {
  onSettingsOpen: (open: boolean) => void
  onNotice: (text: string) => void
}): React.JSX.Element {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [info, setInfo] = useState<Awaited<ReturnType<typeof window.rpty.agentInfo>> | null>(null)
  const [agentKey, setAgentKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    void window.rpty.getSettings().then(setSettings)
    void window.rpty.agentInfo().then(setInfo)
  }, [])

  const patch = (next: Partial<AppSettings['proxy']>): void => {
    setSettings((prev) => (prev ? { ...prev, proxy: { ...prev.proxy, ...next } } : prev))
  }
  const patchAgent = (next: Record<string, unknown>): void => {
    setSettings((prev) =>
      prev ? { ...prev, agent: { ...prev.agent, ...next } as AppSettings['agent'] } : prev
    )
  }
  const patchVoice = (next: Partial<AppSettings['voice']>): void => {
    setSettings((prev) => (prev ? { ...prev, voice: { ...prev.voice, ...next } } : prev))
  }

  const save = async (): Promise<void> => {
    if (!settings) return
    setError('')
    const url = settings.proxy.url.trim()
    if (settings.proxy.enabled && !/^(https?|socks5h?):\/\//i.test(url)) {
      setError('代理地址要写成 http://127.0.0.1:7897 或 socks5://127.0.0.1:7897')
      return
    }
    setSaving(true)
    try {
      const agentPatch: Partial<AppSettings['agent']> = {
        baseUrl: settings.agent.baseUrl.trim(),
        model: settings.agent.model.trim(),
        systemPrompt: settings.agent.systemPrompt,
        contextLines: settings.agent.contextLines
      }
      if (agentKey.trim()) agentPatch.apiKey = agentKey.trim()
      const next = await window.rpty.updateSettings({
        proxy: { ...settings.proxy, url },
        agent: agentPatch,
        voice: {
          model: settings.voice.model.trim(),
          dictionary: settings.voice.dictionary
            .map((d) => ({ from: d.from.trim(), to: d.to.trim() }))
            .filter((d) => d.from)
        }
      })
      setSettings(next)
      setInfo(await window.rpty.agentInfo())
      setAgentKey('')
      onNotice(
        next.proxy.enabled
          ? `已保存：新开的终端走 ${next.proxy.url}；Agent 配置已更新`
          : '已保存：终端直连；Agent 配置已更新'
      )
      // 存完就关：Toast 在面板底下看不见，关掉才看得到「已开启 / 已关闭」。
      onSettingsOpen(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal" role="dialog" aria-modal="true" onClick={() => onSettingsOpen(false)}>
      <div className="modal__box" onClick={(event) => event.stopPropagation()}>
        <h2 className="modal__title">设置</h2>
        <p className="modal__body">
          终端代理：开了之后，<strong>新开的</strong>终端会带上代理环境变量，
          里面的 git / curl / npm 都走它。已经在跑的终端不受影响。
        </p>

        {settings && (
          <>
            <label className="modal__check">
              <input
                type="checkbox"
                checked={settings.proxy.enabled}
                onChange={(event) => patch({ enabled: event.target.checked })}
              />
              <span>给终端开代理</span>
            </label>

            <input
              className="modal__input"
              type="text"
              value={settings.proxy.url}
              autoComplete="off"
              placeholder="http://127.0.0.1:7897"
              onChange={(event) => patch({ url: event.target.value })}
            />
            <input
              className="modal__input"
              type="text"
              value={settings.proxy.noProxy}
              autoComplete="off"
              placeholder="不走代理的地址，逗号分隔"
              onChange={(event) => patch({ noProxy: event.target.value })}
            />

            {error ? (
              <p className="modal__error">{error}</p>
            ) : (
              <p className="modal__hint">
                默认值是本机 Clash 的混合端口 7897。如果终端开在<strong>别的机器</strong>上，
                要填跑 Clash 那台机器的局域网地址（并在 Clash 里允许局域网连接）——
                127.0.0.1 在对面指的是对面自己。验证：新开一个终端敲
                <code className="modal__code">curl -I https://github.com</code>。
              </p>
            )}

            <div className="modal__identity">
              <p className="modal__identity-title">侧栏 Agent（本机，不经过 relay）</p>
              <p className="modal__hint">
                OpenAI 兼容地址，填到版本号为止。密钥只存在本机设置文件里，另一端看不到。
                {info?.hasKey ? ' 当前已保存密钥；留空表示不修改。' : ' 当前还没有密钥。'}
              </p>
              <input
                className="modal__input"
                type="text"
                value={settings.agent.baseUrl}
                autoComplete="off"
                placeholder="https://newapi.zhaojian.xin/v1"
                onChange={(e) => patchAgent({ baseUrl: e.target.value })}
              />
              <input
                className="modal__input"
                type="password"
                value={agentKey}
                autoComplete="off"
                placeholder={info?.hasKey ? 'apiKey（留空不修改）' : 'apiKey'}
                onChange={(e) => setAgentKey(e.target.value)}
              />
              <input
                className="modal__input"
                type="text"
                value={settings.agent.model}
                autoComplete="off"
                placeholder="模型名，例如 ark-code-latest"
                onChange={(e) => patchAgent({ model: e.target.value })}
              />
              <input
                className="modal__input"
                type="number"
                min={0}
                max={800}
                value={settings.agent.contextLines}
                placeholder="带上下文行数（0 = 不带）"
                onChange={(e) => patchAgent({ contextLines: Number(e.target.value) })}
              />
              <textarea
                className="modal__input"
                rows={2}
                value={settings.agent.systemPrompt}
                placeholder="附加 system 提示（可留空）"
                onChange={(e) => patchAgent({ systemPrompt: e.target.value })}
              />
            </div>

            <div className="modal__identity">
              <p className="modal__identity-title">语音输入（侧栏长按空格说话）</p>
              <p className="modal__hint">
                走上面同一个网关的 <code className="modal__code">/audio/transcriptions</code>。
                SenseVoice 免费但中英混说容易听错，Qwen3-ASR 更准、约 ¥0.013/分钟。
              </p>
              <select
                className="modal__input"
                value={settings.voice.model}
                onChange={(e) => patchVoice({ model: e.target.value })}
              >
                <option value="FunAudioLLM/SenseVoiceSmall">SenseVoiceSmall（免费）</option>
                <option value="Qwen/Qwen3-ASR-1.7B">Qwen3-ASR-1.7B（¥0.013/分钟）</option>
              </select>
              <p className="modal__hint">
                替换词典：识别结果落字前先过一遍。左边是常被听错的写法，右边是想要的。
              </p>
              {settings.voice.dictionary.map((item, index) => (
                <div className="modal__dict-row" key={`${item.from}-${index}`}>
                  <input
                    className="modal__input"
                    type="text"
                    value={item.from}
                    placeholder="听成"
                    onChange={(e) => {
                      const next = settings.voice.dictionary.map((d, i) =>
                        i === index ? { ...d, from: e.target.value } : d
                      )
                      patchVoice({ dictionary: next })
                    }}
                  />
                  <span className="modal__dict-arrow">→</span>
                  <input
                    className="modal__input"
                    type="text"
                    value={item.to}
                    placeholder="改成"
                    onChange={(e) => {
                      const next = settings.voice.dictionary.map((d, i) =>
                        i === index ? { ...d, to: e.target.value } : d
                      )
                      patchVoice({ dictionary: next })
                    }}
                  />
                  <button
                    type="button"
                    className="btn"
                    title="删掉这条"
                    onClick={() =>
                      patchVoice({
                        dictionary: settings.voice.dictionary.filter((_, i) => i !== index)
                      })
                    }
                  >
                    ✕
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="btn"
                onClick={() =>
                  patchVoice({ dictionary: [...settings.voice.dictionary, { from: '', to: '' }] })
                }
              >
                + 加一条
              </button>
            </div>

            <div className="modal__actions">
              <button type="button" className="btn" onClick={() => onSettingsOpen(false)}>
                关闭
              </button>
              <button type="button" className="btn btn--primary" disabled={saving} onClick={() => void save()}>
                {saving ? '保存中…' : '保存'}
              </button>
            </div>

            <div className="modal__identity">
              <p className="modal__identity-title">这一项改的是</p>
              <p className="modal__hint">
                本机设置文件 <code className="modal__code">settings.json</code>（跟 client-id 在同一个数据目录）。
                每个客户端各存各的：在 Ubuntu 上要单独设一遍，填这台 Mac 的局域网地址。
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** 选机器：房间里新建终端要先说清楚「开在谁的机器上」。 */
function TargetPicker({
  options,
  onPick,
  onClose
}: {
  options: CreateTargetOption[] | null
  onPick: (node: string) => void
  onClose: () => void
}): React.JSX.Element | null {
  if (!options) return null
  return (
    <div className="modal" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="modal__box" onClick={(event) => event.stopPropagation()}>
        <h2 className="modal__title">共享对方，还是共享自己</h2>
        <p className="modal__body">
          房间里没有「只我自己看得见」的终端：开在哪一边都进这次通话，
          两端的标签列表和顺序完全一样 —— 唯一的区别是标注，
          PTY 在哪台机器上，那台就标「自己共享」，另一侧标「对方共享」。
        </p>
        {options.map((option, index) => (
          <button
            key={option.node}
            type="button"
            className={index === 0 ? 'btn btn--primary modal__choice' : 'btn modal__choice'}
            onClick={() => onPick(option.node)}
          >
            <strong>{option.title}</strong>
            <span className="modal__choice-hint">{option.hint}</span>
          </button>
        ))}
        <div className="modal__actions">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 标签标题。房间里开在「我这台机器」的私有终端单独写成「本机 N」——
 * 否则它和房间里的「终端 1」同号，两个标签看起来一模一样，谁也说不清哪个对面能看见。
 */
function tabTitle(index: number): string {
  return `终端 ${index}`
}

/** 新建终端时可选的一台机器。 */
interface CreateTargetOption {
  node: string
  title: string
  hint: string
}

/** 应用内提示条：主进程说一句就走，不弹模态框、不打断手上的操作。 */
function Toast({ text, onClose }: { text: string; onClose: () => void }): React.JSX.Element | null {
  if (!text) return null
  return (
    <div className="toast toast--info" onClick={onClose} role="presentation">
      {text}
    </div>
  )
}

/**
 * 输密码配对。密码对了 relay 立刻建房 —— 对方不需要任何确认。
 * 失败就地显示在这张框里，用户改一下就能重试，不用先关掉再点一次卡片。
 */
function JoinDialog({
  target,
  busy,
  error,
  onSubmit,
  onClose
}: {
  target: ClientInfo | null
  busy: boolean
  error: string
  onSubmit: (password: string) => void
  onClose: () => void
}): React.JSX.Element | null {
  const [password, setPassword] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!target) return
    setPassword('')
    // 打开就聚焦：用户点完卡片可以直接敲密码，不用再点一次输入框。
    const timer = setTimeout(() => inputRef.current?.focus(), 30)
    return () => clearTimeout(timer)
  }, [target])

  if (!target) return null
  return (
    <div className="modal" role="dialog" aria-modal="true">
      <form
        className="modal__box"
        onSubmit={(event) => {
          event.preventDefault()
          if (!busy && password) onSubmit(password)
        }}
      >
        <h2 className="modal__title">进入「{target.name || target.client.slice(0, 8)}」</h2>
        <p className="modal__body">输入对方的通话密码，直接进入一对一私密房间。</p>
        <input
          ref={inputRef}
          className="modal__input"
          type="password"
          value={password}
          autoComplete="off"
          placeholder="通话密码"
          onChange={(event) => setPassword(event.target.value)}
          disabled={busy}
        />
        {error ? (
          <p className="modal__error">{error}</p>
        ) : (
          <p className="modal__hint">
            对方不用同意；连上后你们两个人的终端会合到同一个工作区，房间外看不到。
          </p>
        )}
        <div className="modal__actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || !password}>
            {busy ? '连接中…' : '进入'}
          </button>
        </div>
      </form>
    </div>
  )
}

/**
 * 「我的密码」：别人连进来要过的门。
 *
 * 改密码不要求旧密码 —— 能操作这个客户端就等于能改它，加一道"旧密码"只是
 * 防不住真正拿着这台机器的人。但默认密码必须显性提示：否则等于把门虚掩着。
 */
function PasswordDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const [info, setInfo] = useState<PasswordInfo | null>(null)
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [resetArm, setResetArm] = useState(false)
  const [resetting, setResetting] = useState(false)

  useEffect(() => {
    void window.rpty.getPasswordInfo().then((current) => {
      setInfo(current)
      // 已经改过密码的，输入框留空让人重新填；还在默认值的，把默认值填上方便直接改。
      setNext(current.isDefault ? current.password : '')
    })
  }, [])

  /** 换新身份：主进程删掉 id 文件、重新生成，并用新身份重连中继。 */
  const resetIdentity = async (): Promise<void> => {
    setResetting(true)
    const result = await window.rpty.resetIdentity()
    setResetting(false)
    setResetArm(false)
    if (!result.ok) {
      setError(result.message ?? '换身份失败')
      return
    }
    const current = await window.rpty.getPasswordInfo()
    setInfo(current)
    setSaved(true)
  }

  const submit = async (): Promise<void> => {
    setError('')
    if (next.trim().length < 6) {
      setError('密码至少 6 位')
      return
    }
    if (next.trim() !== confirm.trim()) {
      setError('两次输入不一致')
      return
    }
    const result = await window.rpty.setPassword(next.trim())
    if (!result.ok) {
      setError(result.message ?? '保存失败')
      return
    }
    setSaved(true)
    const fresh = await window.rpty.getPasswordInfo()
    setInfo(fresh)
    onClose()
  }

  return (
    <div className="modal" role="dialog" aria-modal="true">
      <form
        className="modal__box"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <h2 className="modal__title">我的通话密码</h2>
        {info && (
          <p className="modal__body">
            当前密码：<code className="modal__code">{info.password}</code>
            {info.isDefault && <strong className="modal__warn"> · 还是默认的 admin123</strong>}
          </p>
        )}
        <input
          className="modal__input"
          type="text"
          value={next}
          autoComplete="off"
          placeholder="新密码（至少 6 位）"
          onChange={(event) => setNext(event.target.value)}
        />
        <input
          className="modal__input"
          type="text"
          value={confirm}
          autoComplete="off"
          placeholder="再输一次"
          onChange={(event) => setConfirm(event.target.value)}
        />
        {error ? (
          <p className="modal__error">{error}</p>
        ) : (
          <p className="modal__hint">
            别人点你这张卡片时要输它。改完立刻生效，正在通话中的房间不受影响。
          </p>
        )}
        <div className="modal__actions">
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button type="submit" className="btn btn--primary" disabled={!next || !confirm}>
            保存
          </button>
        </div>
        {saved && <p className="modal__hint">已保存</p>}

        {/* 本机身份：装一次就固定。卸载 = 数据目录一起没了 = 新客户端，要重新配对。 */}
        <div className="modal__identity">
          <p className="modal__identity-title">本机身份</p>
          {info && (
            <p className="modal__identity-row">
              <span className="modal__identity-name">{info.clientName}</span>
              <code className="modal__code">{info.clientId.slice(0, 8)}</code>
            </p>
          )}
          <p className="modal__hint">
            这个 id 存在本机数据目录里，重启、升级安装包都不会变，配对关系和「终端是谁开的」都认它。
            卸载（删掉数据目录）重装就是一台新客户端，id 重新生成，需要重新配对。
          </p>
          {resetArm ? (
            <div className="modal__identity-confirm">
              <p className="modal__warn">换成新身份后，当前房间会退出，旧 id 上的配对与归属全部作废。确定？</p>
              <div className="modal__actions">
                <button type="button" className="btn" onClick={() => setResetArm(false)}>
                  算了
                </button>
                <button type="button" className="btn btn--danger" disabled={resetting} onClick={() => void resetIdentity()}>
                  {resetting ? '正在换…' : '确定换新身份'}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="btn btn--ghost" onClick={() => setResetArm(true)}>
              换一个新身份（等同卸载重装）
            </button>
          )}
        </div>
      </form>
    </div>
  )
}

export type { SessionState }
