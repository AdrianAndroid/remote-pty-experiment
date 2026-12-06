/**
 * 主进程入口。
 *
 * 启动时用上次保存的 relay 地址与 token 自动连一次；连不上就停在连接页，
 * 用户重新填。token 只在主进程里存在，永远不回传渲染层。
 */

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow, Menu, app, ipcMain, shell } from 'electron'
import { userDataDir } from './settings'
import type {
  AgentChatOptions,
  AgentHistoryAction,
  AgentInfo,
  AgentMessage,
  AgentTaskOptions,
  BrainAskRequest,
  BrainChatItem,
  BrainDraftRequest,
  BrainSummarizeRequest,
  MenuCommand,
  RelayConfig,
  VoiceTranscribeRequest
} from '../shared/ipc'
import { IpcChannel } from '../shared/ipc'
import {
  agentHistory,
  cancelAll,
  cancelChat,
  seedAgentSettings,
  startChat
} from './agent'
import { startTask, stopAllTasks, stopTask } from './agent-task'
import { stopAgentHost, syncAgentHost } from './agent-host'
import {
  brainAsk,
  brainCancel,
  brainDeleteEntry,
  brainDraft,
  brainGet,
  brainEntryUpdate,
  brainSaveChat,
  brainSaveSoul,
  brainSummarize
} from './brain'
import { RelayClient } from './relay-client'
import {
  initProfile,
  nextProfileName,
  profilesRoot,
  seedProfile
} from './profile'
import {
  hostEnabled,
  loadConfig,
  loadPairMemory,
  saveConfig,
  saveHost,
  savePairMemory,
  saveReadOnly
} from './store'
import { loadSettings, saveSettings } from './settings'
import { voiceTranscribe } from './voice'

/**
 * 兜底：主进程里任何没人接的异常，写进日志而不是弹「A JavaScript error occurred
 * in the main process」把人怼一脸。日志在 userData/main-crash.log，出事再翻。
 */
function logCrash(where: string, e: unknown): void {
  try {
    const msg = e instanceof Error ? `${e.message}\n${e.stack || ''}` : String(e)
    appendFileSync(join(userDataDir(), 'main-crash.log'), `[${new Date().toISOString()}] ${where}: ${msg}\n\n`)
  } catch {
    // 日志都写不了就算了。
  }
  console.error(where, e)
}

process.on('uncaughtException', (e) => logCrash('uncaughtException', e))
process.on('unhandledRejection', (e) => logCrash('unhandledRejection', e))

let win: BrowserWindow | null = null

// 打包后 app.getName() 会变成 productName（rpty），userData 目录会跟着换，
// 导致开发版填过的 relay 地址和 token 在 .app 里读不到。这里固定成开发时的名字。
//
// 一个 profile = 一个客户端 = 一个 userData 目录：
//   默认 profile 还是老路径（老用户零迁移），其余在 <根>/profiles/<名字>。
//   RPTY_USERDATA 仍认，映射成名字叫 custom 的非默认 profile（开发用）。
const profile = initProfile(profilesRoot(app.getPath('appData')), {
  profile: process.env.RPTY_PROFILE,
  userData: process.env.RPTY_USERDATA
})
app.setPath('userData', profile.dir)
// 宿主 agent 是独立进程（拿 Electron 当 Node 跑），它开 PTY 时要读设置（代理），
// 而那里拿不到 app.getPath —— 用环境变量把目录递下去。
process.env.RPTY_USER_DATA = profile.dir
// 新 profile 目录可能还不存在：client-id / client-name 都是直接写文件的，
// 目录不在就会退化成"每次启动换一个 id"的临时身份。
mkdirSync(profile.dir, { recursive: true })

// 同一 profile 只允许一个进程：第二次启动不再起一份，只把已有窗口提到前面。
// 锁的作用范围就是 userData 目录，所以不同 profile 天然各锁各的。
// 想要第二个客户端走「新建客户端…」菜单，别靠双击。
const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
}

const relay = new RelayClient({
  onStatus: (status) => send(IpcChannel.RelayStatusChanged, status),
  onData: (leafId, data) => send(IpcChannel.SessionData, { leafId, data }),
  onState: (leafId, state, message) =>
    send(IpcChannel.SessionStateChanged, { leafId, state, message }),
  onExit: (leafId, exitCode) => send(IpcChannel.SessionExit, { leafId, exitCode }),
  onAdopted: (leafId, sessionId, cols, rows, owned, index, node, owner, title, pair) =>
    send(IpcChannel.SessionAdopted, {
      leafId,
      sessionId,
      cols,
      rows,
      owned,
      index,
      node,
      owner,
      title,
      pair
    }),
  onError: (code, message) => send(IpcChannel.RelayError, { code, message }),
  onOwned: (leafId, owned) => send(IpcChannel.SessionOwned, { leafId, owned }),
  onRemoved: (leafId) => send(IpcChannel.SessionRemoved, { leafId }),
  onResized: (leafId, cols, rows) => send(IpcChannel.SessionResized, { leafId, cols, rows }),
  onIndexed: (leafId, index) => send(IpcChannel.SessionIndexed, { leafId, index }),
  onRenamed: (leafId, title) => send(IpcChannel.SessionRenamed, { leafId, title }),
  onReset: (leafId) => send(IpcChannel.SessionReset, { leafId }),
  onRoomClosed: (reason, peerName, byMe) =>
    send(IpcChannel.RelayRoomClosed, { reason, peerName, byMe }),
  onPairClosed: (pair, byMe) => send(IpcChannel.RelayPairClosed, { pair, byMe }),
})

/**
 * 宿主开关的总闸：地址/token 来自保存的配置，开关关掉就真的不起进程。
 *
 * 单独抽出来是因为它有三个触发点：启动、连上 relay、用户在设置里改开关。
 */
function syncHost(): void {
  const saved = loadConfig()
  const url = (saved.url ?? '').trim()
  const token = (saved.token ?? '').trim()
  if (!hostEnabled() || !url || !token) {
    stopAgentHost('宿主已关闭')
    return
  }
  syncAgentHost(url, token)
}

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload)
  }
}

function sendMenu(command: MenuCommand, arg?: number): void {
  send(IpcChannel.MenuCommand, { command, arg })
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 760,
    minHeight: 480,
    show: false,
    backgroundColor: '#0f1017',
    // 同机多个 profile 同时开着时，Mission Control / Dock / 窗口菜单里要分得清谁是谁。
    title: profile.isDefault ? 'rpty' : `rpty · ${profile.name}`,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 16 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => win?.show())

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  win.on('closed', () => {
    win = null
  })
}

/**
 * 起一个独立客户端：新 profile 目录 + 新进程。
 *
 * 不采用「同一进程再开一个窗口」：一个进程只持有一个 client_id，
 * 多开窗口只会变成同一个客户端的两条连接，反而互相覆盖本地记录。
 */
function createClient(): void {
  const root = profilesRoot(app.getPath('appData'))
  const name = nextProfileName(root)
  const dir = seedProfile(root, name, profile.dir)
  const args = process.defaultApp ? [app.getAppPath(), ...process.argv.slice(2)] : []
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      RPTY_PROFILE: name,
      // 清掉开发后门，否则会盖过 RPTY_PROFILE 之外的判断。
      RPTY_USERDATA: ''
    },
    detached: true,
    stdio: 'ignore'
  })
  child.unref()

  // 用应用内 Toast 说一声，不弹模态框：建客户端是顺手动作，不该打断人正在干的事。
  send(
    IpcChannel.AppNotice,
    `已新建客户端「${name}」：它会出现在设备列表里，终端和标签跟当前这个互不影响（数据目录 ${dir}）`
  )
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'rpty',
      submenu: [
        { role: 'about', label: '关于 rpty' },
        { type: 'separator' },
        {
          label: '重新连接 relay',
          accelerator: 'CmdOrCtrl+R',
          click: () => sendMenu('reconnect')
        },
        { type: 'separator' },
        // 不起眼，但找得到：这是「再开一个客户端」的唯一入口。
        // 起的是独立进程、独立 userData、独立 client_id，和当前这个互不影响。
        {
          label: '新建客户端…',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => {
            void createClient()
          }
        },
        { type: 'separator' },
        // 应用既是控制端也是宿主：这个开关决定「别人能不能连进来开终端」。
        // 默认开，装完就能用；不想被连的人可以关掉，宿主进程会跟着停。
        {
          label: '这台机器提供终端',
          type: 'checkbox',
          checked: hostEnabled(),
          click: (item) => {
            saveHost(item.checked)
            syncHost()
            send(
              IpcChannel.AppNotice,
              item.checked
                ? '已开启：其他客户端可以在设备列表里连到这台机器开终端'
                : '已关闭：本机不再提供终端，别人连不进来'
            )
          }
        },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 rpty' },
        { role: 'quit', label: '退出 rpty' }
      ]
    },
    {
      label: '终端',
      submenu: [
        { label: '新建终端', accelerator: 'CmdOrCtrl+T', click: () => sendMenu('new-tab') },
        {
          label: '关闭当前终端',
          accelerator: 'CmdOrCtrl+W',
          click: () => sendMenu('close-tab')
        },
        { type: 'separator' },
        { label: '下一个终端', accelerator: 'CmdOrCtrl+Shift+]', click: () => sendMenu('next-tab') },
        { label: '上一个终端', accelerator: 'CmdOrCtrl+Shift+[', click: () => sendMenu('prev-tab') },
        { type: 'separator' },
        {
          label: '收起 / 展开标签列',
          accelerator: 'CmdOrCtrl+B',
          click: () => sendMenu('toggle-sidebar')
        },
        {
          label: '收起 / 展开 Agent',
          accelerator: 'CmdOrCtrl+J',
          click: () => sendMenu('toggle-agent')
        },
        { type: 'separator' },
        {
          label: '只读模式（只看不动）',
          accelerator: 'CmdOrCtrl+Shift+L',
          click: () => sendMenu('toggle-readonly')
        },
        { type: 'separator' },
        {
          label: '返回设备列表（终端继续跑）',
          accelerator: 'CmdOrCtrl+Shift+E',
          click: () => sendMenu('devices')
        },
        {
          label: '断开连接（可再连回）',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => sendMenu('disconnect')
        }
      ]
    },
    { role: 'editMenu', label: '编辑' },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'close', label: '关闭窗口' }
      ]
    }
  ]

  // Cmd+1..9 直接跳标签，由渲染层自己处理更简单，菜单里只做占位说明。
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 记下这次配对：对方是谁 + 用的什么密码 + 配对号。
 *
 * 配对号由两端 client id 推导（pair_id_of），所以下次连同一个人一定还是同一个号
 * —— 标签桶 pair:<id> 能直接命中，终端布局看着像「恢复」了。
 */
/** 最近一次手动输入的通话密码：解除配对时用它把记忆补全（含密码）。 */
let lastJoinPassword = ''

/**
 * 离开前补记一次：这时 pair 已经存在，配对号一定拿得到。
 *
 * 刚 join 成功那一刻 applyPair 可能还没到（ROOM_OPEN 后才有），
 * 所以「有 id 的完整记忆」在这里落最靠谱。
 */
function rememberCurrentPair(relay: RelayClient, password: string): void {
  const pair = relay.status.pair
  if (!pair) return
  savePairMemory({
    client: pair.peer.client ?? '',
    name: pair.peer.name ?? '',
    host: pair.peer.host ?? '',
    pair: pair.id,
    password,
    at: Date.now()
  })
}

function rememberPair(relay: RelayClient, clientId: string, password: string): void {
  const status = relay.status
  const peer = (status.clients ?? []).find((item) => item.client === clientId)
  const pair = status.pair?.id || status.room?.pairId || ''
  savePairMemory({
    client: clientId,
    name: peer?.name ?? status.pair?.peer.name ?? '',
    host: peer?.host ?? status.pair?.peer.host ?? '',
    pair,
    password,
    at: Date.now()
  })
}

function registerIpc(): void {
  ipcMain.handle(IpcChannel.ConfigInfo, () => {
    const saved = loadConfig()
    return { url: saved.url ?? '', hasToken: Boolean(saved.token) }
  })

  ipcMain.handle(IpcChannel.RelayConnect, async (_event, config: RelayConfig) => {
    const saved = loadConfig()
    const url = (config.url || saved.url || '').trim()
    const token = (config.token || '').trim() || saved.token || ''
    if (!url || !token) {
      return { phase: 'error', agentOnline: false, message: '请填写 relay 地址与 token' }
    }
    try {
      const status = await relay.connect({ url, token })
      saveConfig({ url, token, readOnly: relay.isReadOnly(), host: hostEnabled() })
      syncHost()
      return status
    } catch (error) {
      return {
        phase: 'error',
        agentOnline: false,
        message: error instanceof Error ? error.message : String(error)
      }
    }
  })

  ipcMain.handle(IpcChannel.RelayDisconnect, async () => {
    await relay.disconnect()
  })

  // 断开之后回来：地址和 token 都在主进程手里，渲染层不需要再问用户要一遍。
  ipcMain.handle(IpcChannel.RelayReconnect, async () => {
    const saved = loadConfig()
    const url = (saved.url ?? '').trim()
    const token = (saved.token ?? '').trim()
    if (!url || !token) {
      return { phase: 'error', agentOnline: false, message: '还没有保存 relay 地址与 token' }
    }
    try {
      // 走 connect：它内部会先关掉旧 ctl（幂等），并顺带刷新保存的配置。
      return await relay.connect({ url, token })
    } catch (error) {
      return {
        phase: 'error',
        agentOnline: false,
        message: error instanceof Error ? error.message : String(error)
      }
    }
  })

  ipcMain.handle(IpcChannel.RelayStatus, async () => {
    // 顺手补问一次宿主：用户点「刷新」就是想要一份当前实话，
    // 不该因为他先开了窗口、后起了 agent 而一直显示「宿主未上线」。
    await relay.refreshHost()
    return relay.status
  })

  ipcMain.handle(
    IpcChannel.NodeActivate,
    async (_event, payload: { node: string | null } | null) => {
      await relay.setActiveNode(payload?.node ?? null)
    }
  )

  ipcMain.handle(
    IpcChannel.RoomJoin,
    async (_event, payload: { clientId: string; password: string }) => {
      const clientId = payload?.clientId ?? ''
      const password = payload?.password ?? ''
      const result = await relay.joinRoom(clientId, password)
      // 配对成功就把「跟谁配的」记在本机：离开通话会解除配对，
      // 下次连同一个人不用再翻密码、也不用重新回忆上次在哪个窗口。
      if (result.ok) {
        lastJoinPassword = password
        rememberPair(relay, clientId, password)
      }
      return result
    }
  )
  ipcMain.handle(IpcChannel.PairMemory, async () => loadPairMemory())
  ipcMain.handle(IpcChannel.PairMemoryRejoin, async () => {
    const memory = loadPairMemory()
    if (!memory) return { ok: false, message: '本机还没有配对记录' }
    const result = await relay.joinRoom(memory.client, memory.password)
    if (result.ok) rememberPair(relay, memory.client, memory.password)
    return result
  })
  ipcMain.handle(IpcChannel.RoomLeave, async () => {
    await relay.leaveRoom()
  })
  ipcMain.handle(IpcChannel.PairOpen, async () => relay.openPair())
  ipcMain.handle(IpcChannel.PairClose, async () => {
    await relay.closePair()
  })
  ipcMain.handle(IpcChannel.PairUnpair, async () => {
    // 解除前把这段配对写进本机记忆：离开即解除，但下次要能一键恢复。
    rememberCurrentPair(relay, lastJoinPassword)
    return relay.unpair()
  })
  ipcMain.handle(IpcChannel.PasswordInfo, async () => relay.getPasswordInfo())
  ipcMain.handle(IpcChannel.PasswordSet, async (_event, password: string) =>
    relay.setPassword(password)
  )
  ipcMain.handle(IpcChannel.IdentityReset, async () => relay.resetIdentity())

  ipcMain.handle(IpcChannel.SessionCreate, async (_event, options) => {
    const result = await relay.create(
      options.leafId,
      options.cols,
      options.rows,
      options.shell,
      options.target
    )
    return result.ok
      ? { ok: true, sessionId: result.sessionId }
      : { ok: false, error: result.error }
  })

  ipcMain.on(IpcChannel.SessionWrite, (_event, payload: { leafId: string; data: string }) => {
    relay.write(payload.leafId, payload.data)
  })

  ipcMain.on(
    IpcChannel.SessionResize,
    (_event, payload: { leafId: string; cols: number; rows: number }) => {
      relay.resize(payload.leafId, payload.cols, payload.rows)
    }
  )

  ipcMain.handle(IpcChannel.SessionClose, (_event, leafId: string) => {
    relay.close(leafId)
  })

  // 改名：只发意图，标题由 relay 统一推回来（自己这一端也一样），
  // 这样"我改的"和"对面改的"落在同一个值上。
  ipcMain.on(IpcChannel.SessionRename, (_event, payload: { leafId: string; title: string }) => {
    relay.rename(payload.leafId, payload.title)
  })

  // 设置面板要读写代理与 Agent 配置，但密钥明文不能进渲染进程：
  // 这里统一把 apiKey 抹成空串，界面只看 hasKey（agent:info）。
  ipcMain.handle(IpcChannel.SettingsGet, () => {
    const current = loadSettings()
    return { ...current, agent: { ...current.agent, apiKey: '' } }
  })
  ipcMain.handle(IpcChannel.SettingsSet, (_event, patch) => saveSettings(patch ?? {}))

  // 侧栏「脑」：状态 / 灵魂 / 删记忆 / 总结 / 提示词。
  // 全部只读终端 + 只写 brain.json，不往 PTY 写任何字节。
  ipcMain.handle(IpcChannel.BrainGet, (_event, terminalKey: string) =>
    brainGet(String(terminalKey || ''))
  )
  ipcMain.handle(IpcChannel.BrainSoul, (_event, terminalKey: string, soul: string) =>
    brainSaveSoul(String(terminalKey || ''), String(soul ?? ''))
  )
  ipcMain.handle(IpcChannel.BrainEntryDelete, (_event, terminalKey: string, id: string) =>
    brainDeleteEntry(String(terminalKey || ''), String(id || ''))
  )
  ipcMain.handle(
    IpcChannel.BrainEntryUpdate,
    (_event, terminalKey: string, id: string, title: string, body: string) =>
      brainEntryUpdate(String(terminalKey || ''), String(id || ''), title, body)
  )
  ipcMain.handle(IpcChannel.BrainAsk, (_event, req: BrainAskRequest) =>
    brainAsk(req, (channel, payload) => {
      send(channel === 'chunk' ? IpcChannel.BrainChunk : IpcChannel.BrainDone, payload)
    })
  )
  ipcMain.handle(IpcChannel.BrainCancel, (_event, requestId: string) => {
    brainCancel(String(requestId || ''))
  })
  ipcMain.handle(IpcChannel.BrainSummarize, (_event, req: BrainSummarizeRequest) =>
    brainSummarize(req)
  )
  ipcMain.handle(IpcChannel.BrainDraft, (_event, req: BrainDraftRequest) =>
    brainDraft(req, (channel, payload) => {
      // brain.ts 用短名，这里映射到渲染层订阅的完整通道。
      send(channel === 'chunk' ? IpcChannel.BrainChunk : IpcChannel.BrainDone, payload)
    })
  )
  ipcMain.handle(IpcChannel.BrainChatSave, (_event, terminalKey: string, chat: BrainChatItem[]) =>
    brainSaveChat(String(terminalKey || ''), Array.isArray(chat) ? chat : [])
  )
  ipcMain.handle(IpcChannel.VoiceTranscribe, (_event, req: VoiceTranscribeRequest) =>
    voiceTranscribe(req)
  )

  // 侧栏 Agent：配置（密钥只回布尔）、对话、取消、历史。
  ipcMain.handle(IpcChannel.AgentInfo, (): AgentInfo => {
    const agent = loadSettings().agent
    return {
      baseUrl: agent.baseUrl,
      model: agent.model,
      hasKey: Boolean(agent.apiKey),
      systemPrompt: agent.systemPrompt,
      contextLines: agent.contextLines,
      width: agent.width,
      collapsed: agent.collapsed
    }
  })
  ipcMain.handle(IpcChannel.AgentChat, async (_event, options: AgentChatOptions) =>
    startChat(options, (channel, payload) => {
      // agent.ts 内部用短名 'chunk'/'done'；渲染层订阅的是完整通道名。
      // 这里必须映射，否则事件发到无人监听的通道，界面永远转圈。
      const ipcChannel = channel === 'chunk' ? IpcChannel.AgentChunk : IpcChannel.AgentDone
      send(ipcChannel, payload)
    })
  )
  ipcMain.handle(IpcChannel.AgentCancel, (_event, requestId: string) => {
    cancelChat(requestId)
  })
  ipcMain.handle(
    IpcChannel.AgentHistory,
    (_event, action: AgentHistoryAction, sessionKey: string, messages?: AgentMessage[]) =>
      agentHistory(action, sessionKey, messages)
  )

  // ---- 任务式执行：主进程跑循环，终端读写与确认由渲染层应答。
  // 每个请求带 id，主进程 once 等结果；超时按「拒绝」处理，绝不默认放行。
  const ask = <T,>(channel: string, payload: unknown, timeoutMs = 15000): Promise<T> =>
    new Promise<T>((resolve) => {
      const reqId = `r-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const done = (value: T): void => {
        ipcMain.removeListener(`${channel}:result`, onResult)
        clearTimeout(timer)
        resolve(value)
      }
      const onResult = (_e: unknown, rid: string, value: T): void => {
        if (rid === reqId) done(value)
      }
      const timer = setTimeout(() => done(undefined as unknown as T), timeoutMs)
      ipcMain.once(`${channel}:result`, onResult)
      send(channel, { ...(payload as object), id: reqId })
    })

  ipcMain.handle(IpcChannel.AgentTaskStart, async (_event, options: AgentTaskOptions) => {
    try {
      const taskId = await startTask(options, {
        capture: async (lines) =>
          (await ask<string>(IpcChannel.AgentCaptureReq, { leafId: options.leafId, lines }, 5000)) ?? '',
        write: async (data) =>
          (await ask<{ ok: boolean; error?: string }>(IpcChannel.AgentWriteReq, { leafId: options.leafId, data }, 5000)) ??
          { ok: false, error: '渲染层没有响应写终端请求' },
        confirm: async (req) =>
          Boolean(
            await ask<boolean>(IpcChannel.AgentConfirmReq, { ...req, owned: options.owned }, 10 * 60 * 1000)
          ),
        emit: (event) => send(IpcChannel.AgentTaskEvent, event)
      })
      return { taskId }
    } catch (err) {
      return { taskId: '', error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(IpcChannel.AgentTaskStop, (_event, taskId: string) => {
    if (taskId) stopTask(taskId)
    else stopAllTasks()
  })

  // 渲染层的应答：直接转给 ask() 的监听器。
  ipcMain.on(IpcChannel.AgentCaptureRep, (_e, rid: string, text: string) => {
    ipcMain.emit(`${IpcChannel.AgentCaptureReq}:result`, _e, rid, text)
  })
  ipcMain.on(IpcChannel.AgentWriteRep, (_e, rid: string, payload: { ok: boolean; error?: string }) => {
    ipcMain.emit(`${IpcChannel.AgentWriteReq}:result`, _e, rid, payload)
  })
  ipcMain.on(IpcChannel.AgentConfirmRep, (_e, rid: string, approved: boolean) => {
    ipcMain.emit(`${IpcChannel.AgentConfirmReq}:result`, _e, rid, approved)
  })

  ipcMain.handle(IpcChannel.SessionSnapshot, () => relay.snapshot())

  ipcMain.on(IpcChannel.SessionReady, (_event, leafId: string) => relay.markReady(leafId))
  ipcMain.on(IpcChannel.SessionUnready, (_event, leafId: string) => relay.markUnready(leafId))

  ipcMain.handle(IpcChannel.ReadOnlyGet, () => relay.isReadOnly())

  ipcMain.handle(IpcChannel.ReadOnlySet, (_event, value: boolean) => {
    const next = Boolean(value)
    relay.setReadOnly(next)
    saveReadOnly(next)
    send(IpcChannel.ReadOnlyChanged, next)
    return next
  })
}

app.whenReady().then(() => {
  // 开发时跑的是 electron 本体，Dock 里会是 Electron 的默认图标；打包后 .app 用 build/icon.icns，
  // 而 build/ 并不在打包清单里（files 只有 out/**），这里再去 setIcon 会抛错——它排在
  // createWindow 之前，一抛整个启动流程就断了，装好的 App 连窗口都不出。
  if (!app.isPackaged && process.platform === 'darwin' && app.dock) {
    const iconPath = join(__dirname, '../../build/icon.png')
    try {
      if (existsSync(iconPath)) app.dock.setIcon(iconPath)
    } catch {
      // 图标只是装饰，失败不该拦住启动。
    }
  }
  registerIpc()
  buildMenu()
  // 首次运行：从本机私有配置补一次空字段，之后完全以设置面板为准。
  // 必须早于 createWindow：渲染层一挂载就会读 agentInfo。
  seedAgentSettings()
  createWindow()

  // 有保存过的配置就静默尝试一次，失败也留在连接页。
  const saved = loadConfig()
  // 应用即宿主：装完这一个包，本机就能被别的客户端连进来开终端。
  syncHost()
  // 只读开关在连之前就要生效，否则第一屏的键盘输入会漏出去。
  relay.setReadOnly(Boolean(saved.readOnly))
  if (saved.url && saved.token) {
    relay.connect({ url: saved.url, token: saved.token }).catch(() => undefined)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// 关窗 ≠ 退出（macOS 惯例，也是 docs/24 的口径：窗口可关，shell 不死）。
//
// 以前这里无条件 app.quit()，理由是「关窗不退会留一张点不开的僵尸卡片」——
// 但实测反了：宿主 sidecar 是主进程的子进程，app.quit() 会把它一起带走，
// 所有 PTY 跟着死，用户下次打开终端全没了。点不开的卡片是因为窗口没了，
// 不是客户端不在线；点 Dock 图标把窗口叫回来就又能进。
//
// 真退出（⌘Q / 菜单退出）走 before-quit，那边会跟 relay 有序告别。
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 退出前先跟 relay 有序告别：CTL_LEAVE 让配对的另一端也知道，再关 ctl，
// 避免进程被直接收掉、relay 只能等 TCP 超时。
let quitting = false
app.on('before-quit', (event) => {
  if (quitting) return
  quitting = true
  event.preventDefault()
  // 在途的模型请求一律断掉，别让 SSE 挂在退出流程里。
  cancelAll()
  // 先让宿主跟 relay 告别（HOST_EXIT），否则另一端要干等一分钟才知道本机没了。
  stopAgentHost('应用退出')
  void relay.disconnect().finally(() => {
    // disconnect() 里已经等过 80ms；这里再留一点余量给 relay 广播下线。
    setTimeout(() => app.exit(0), 120)
  })
})
