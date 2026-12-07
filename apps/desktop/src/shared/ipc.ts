/**
 * 主进程 <-> 渲染进程的 IPC 契约。
 *
 * 与阶段 1 的单会话契约不同，这里所有方法都带 leafId —— 一个在渲染层
 * 生成的稳定 UUID，重排标签、断线重连都不会变。agent 那边认的是
 * sessionId，两者在主进程里做映射。
 */

import type { SessionState } from './protocol'

export const IpcChannel = {
  /** 渲染 -> 主：连接 relay */
  RelayConnect: 'relay:connect',
  /** 渲染 -> 主：断开 */
  RelayDisconnect: 'relay:disconnect',
  /** 渲染 -> 主：用已保存的地址与 token 重连（断开之后回来） */
  RelayReconnect: 'relay:reconnect',
  /** 渲染 -> 主：连接状态查询 */
  RelayStatus: 'relay:status',
  /** 渲染 -> 主：读取已保存的地址与「是否有 token」 */
  ConfigInfo: 'config:info',
  /** 渲染 -> 主：进入 / 离开自己的桌面（null = 回设备列表，不为任何会话开数据通道） */
  NodeActivate: 'node:activate',

  /** 渲染 -> 主：房间。输密码直接配对 / 主动离开 */
  RoomJoin: 'room:join',
  RoomLeave: 'room:leave',
  /** 渲染 -> 主：进入 / 离开「配对桌面」（不进通话也能看配对终端） */
  PairOpen: 'pair:open',
  PairClose: 'pair:close',
  /** 渲染 -> 主：解除配对（终端各回创建者桌面） */
  PairUnpair: 'pair:unpair',
  /** 渲染 -> 主：按本地清单恢复上次那些终端 */
  PairRestore: 'pair:restore',
  /** 渲染 -> 主：读本机记着的上次配对（离开即解除，下次一键恢复） */
  PairMemory: 'pair:memory',
  /** 渲染 -> 主：用记着的配对信息一键重连（对同一个客户端） */
  PairMemoryRejoin: 'pair:memory-rejoin',
  /** 渲染 -> 主：查 / 改自己的通话密码 */
  PasswordInfo: 'auth:password-info',
  PasswordSet: 'auth:set-password',
  /** 渲染 -> 主：换一个全新的客户端身份（等同卸载重装：新 id、旧配对记忆清空） */
  IdentityReset: 'auth:reset-identity',

  /** 渲染 -> 主：开一个会话 */
  SessionCreate: 'session:create',
  SessionWrite: 'session:write',
  SessionResize: 'session:resize',
  SessionClose: 'session:close',
  /** 渲染 -> 主：给一条终端改名（名字由 relay 保管，两端同步） */
  SessionRename: 'session:rename',
  /** 渲染 -> 主：拉当前所有会话（窗口加载晚于 relay 连接时，adopt 事件已经过去了） */
  SessionSnapshot: 'session:snapshot',
  /** 渲染 -> 主：这个面板的 xterm 已经挂好了，可以开始灌字节 */
  SessionReady: 'session:ready',
  /** 画面卸掉了：之后的数据先攒着，别推给一个不存在的 xterm */
  SessionUnready: 'session:unready',

  /** 只读模式：渲染 -> 主 查询/切换，主 -> 渲染 广播 */
  ReadOnlyGet: 'readonly:get',
  ReadOnlySet: 'readonly:set',
  ReadOnlyChanged: 'readonly:changed',

  /** 主 -> 渲染：推送 */
  /** 主 -> 渲染：发现被控端上已有会话（别的客户端开的），自动挂上去镜像 */
  SessionAdopted: 'session:adopted',
  /** 主 -> 渲染：会话归属变了（relay 认出了主人，或另一个窗口开了/关了它） */
  SessionOwned: 'session:owned',
  /** 主 -> 渲染：整个节点的终端都没了（宿主退出 / 离线超时），把标签一起摘掉 */
  SessionRemoved: 'session:removed',
  /** 主 -> 渲染：PTY 尺寸变了（创建端改了窗口），镜像端要跟着锁到新尺寸 */
  SessionResized: 'session:resized',
  /** 主 -> 渲染：relay 给这个会话定号了（编号改了标签的「终端 N」） */
  SessionIndexed: 'session:indexed',
  /** 主 -> 渲染：这条终端被改名了（自己改的、或房间里对方改的） */
  SessionRenamed: 'session:renamed',
  /** 主 -> 渲染：数据通道重新订阅前先清屏，避免重放的快照叠在旧画面上 */
  SessionReset: 'session:reset',
  SessionData: 'session:data',
  SessionStateChanged: 'session:state',
  SessionExit: 'session:exit',
  RelayStatusChanged: 'relay:status-changed',
  /** 主 -> 渲染：房间关了（对方离开 / 宽限超时） */
  RelayRoomClosed: 'relay:room-closed',
  /** 主 -> 渲染：配对被解除（自己或对方点的） */
  RelayPairClosed: 'relay:pair-closed',
  RelayError: 'relay:error',
  /** 主 -> 渲染：菜单命令 */
  MenuCommand: 'menu:command',
  /** 主 -> 渲染：一句提示（应用内 Toast，不弹模态框） */
  AppNotice: 'app:notice',

  /** 渲染 -> 主：读 / 改应用设置（代理等） */
  SettingsGet: 'settings:get',
  SettingsSet: 'settings:set',

  /** 侧栏 Agent：读配置（密钥只回 hasKey 布尔） */
  AgentInfo: 'agent:info',
  /** 侧栏 Agent：一轮请求一条 requestId，结果用事件推，不阻塞渲染层 */
  AgentChat: 'agent:chat',
  AgentCancel: 'agent:cancel',
  AgentHistory: 'agent:history',
  /** 主 -> 渲染：流式增量 / 结束 */
  AgentChunk: 'agent:chunk',
  AgentDone: 'agent:done',

  /** 任务式执行：渲染 -> 主 启动/停止，主 -> 渲染 推状态 */
  AgentTaskStart: 'agent:task-start',
  AgentTaskStop: 'agent:task-stop',
  AgentTaskEvent: 'agent:task-event',
  /** 主 -> 渲染：取终端快照 / 写终端 / 弹确认；渲染层回 :result */
  AgentCaptureReq: 'agent:capture-req',
  AgentCaptureRep: 'agent:capture-rep',
  AgentWriteReq: 'agent:write-req',
  AgentWriteRep: 'agent:write-rep',
  AgentConfirmReq: 'agent:confirm-req',
  AgentConfirmRep: 'agent:confirm-rep',

  /** 侧栏「脑」：读状态 / 存灵魂 / 删记忆条目 / 总结终端 / 写提示词 */
  BrainGet: 'brain:get',
  BrainSoul: 'brain:soul',
  BrainEntryDelete: 'brain:entry-delete',
  BrainSummarize: 'brain:summarize',
  /** 写提示词要一两分钟：改成流式，边写边显示，不然界面只能干等 */
  BrainDraft: 'brain:draft',
  /** 讨论：发一句话，流式回话（不出卡片） */
  BrainAsk: 'brain:ask',
  /** 中途停掉 ask 或 draft */
  BrainCancel: 'brain:cancel',
  /** 记忆条目就地改 */
  BrainEntryUpdate: 'brain:entry-update',
  BrainChunk: 'brain:chunk',
  BrainDone: 'brain:done',
  /** 对话整份存回（一屏几十条，不做增量） */
  BrainChatSave: 'brain:chat-save',
  /** 语音输入：WAV 交给主进程转写（key 不出主进程） */
  VoiceTranscribe: 'voice:transcribe'
} as const

export type MenuCommand =
  | 'new-tab'
  | 'close-tab'
  | 'next-tab'
  | 'prev-tab'
  | 'goto-tab'
  | 'toggle-sidebar'
  | 'toggle-agent'
  | 'toggle-readonly'
  | 'devices'
  | 'disconnect'
  | 'reconnect'

export interface ConfigInfo {
  url: string
  hasToken: boolean
}

export interface RelayConfig {
  url: string
  token: string
}

export type ConnectionPhase = 'idle' | 'connecting' | 'online' | 'offline' | 'error'

/** 一台可被开终端的机器（跑着宿主进程）。 */
export interface NodeInfo {
  /** 节点标识，创建会话时作为 target */
  node: string
  /** 展示名，通常是主机名 */
  name: string
  platform?: string
  online: boolean
  /** 这台机器上现有的会话数 */
  sessions: number
}

/** 在线客户端：用户看到的就是这个列表，断开 WSS 就从列表里消失。 */

export interface ClientInfo {
  /** 客户端 id：固定，不重装不变 */
  client: string
  /** 客户端名字：`<主机短名>-<4 位码>` */
  name: string
  /** 它认领的宿主 node id（本机 agent）；没认领就是空 */
  host: string
  /** 宿主显示名，认领不上时为空 */
  host_name?: string
  host_online?: boolean
  /** 宿主的系统：darwin / linux / win32 */
  platform?: string
  /** 宿主上现有会话数 */
  sessions?: number
  /** 正在私密通话中：列表上点不动，但不写对方是谁 */
  busy?: boolean
  /** 在通话中，但一方掉线正在等重连（宽限期） */
  reconnecting?: boolean
  /** 这个客户端已经上报过密码：false = 老客户端，点也进不去 */
  password?: boolean
  /** 它还在用默认密码 admin123：卡片上要标出来（不泄露密码本身） */
  password_default?: boolean
  /** 它已经和某个人配着对（谁不告诉第三方，小黑屋不挂牌子） */
  paired?: boolean
}

/** 一对一房间里的对方。只有「名字 + 宿主」，没有更多 —— 房间里的事不外泄。 */
export interface RoomPeer {
  client: string
  name: string
  /** 对方的宿主 node id：房间里新建终端可以落在它上面 */
  host?: string
}

/** 一对一私密房间。有它就是 S3，没有就是 S2。 */
export interface RoomView {
  id: string
  peer: RoomPeer
  /** open = 两个人都在；half = 对方掉线，宽限期内在等它回来 */
  phase: 'open' | 'half'
  /** half 时的剩余秒数（粗粒度，界面只用来显示「重连中」） */
  grace?: number
  /** 是不是我发起的邀请 */
  initiator: boolean
  /** 这段关系的配对 id：房间散了终端还在它上面 */
  pairId?: string
}

/**
 * 一段持久配对。
 *
 * 和房间的区别：房间是"现在在通话"，配对是"这两个人是搭子"。房间可以反复开合，
 * 配对一直存在；配对期间开的终端挂在它上面，关房不销毁，两边桌面长期可见。
 */
export interface PairView {
  id: string
  peer: RoomPeer
  /** 对方现在是否在线：离线时配对桌面照样能进（看得到自己这边的终端） */
  peerOnline?: boolean
}

/** 自己的通话密码。明文只在客户端本地，界面要能看见/修改它。 */
export interface PasswordInfo {
  password: string
  /** 还是出厂默认的 admin123：要在界面上显性提示 */
  isDefault: boolean
  /** 本机客户端身份：装一次就固定，除非重置身份（等同卸载重装） */
  clientId: string
  clientName: string
}

/** 配对结果：密码错、对方忙、对方离线都在这里回给弹窗，不写全局错误条。 */
export interface JoinResult {
  ok: boolean
  code?: string
  message?: string
}

/** 本机记着的上次配对：离开即解除配对，这份记忆只为了下次一键恢复。 */
export interface PairMemory {
  client: string
  name: string
  host: string
  pair: string
  /** 上次用手输的对方密码；对方改过密码时一键恢复会失败并要求重输 */
  password: string
  at: number
}

export interface RelayStatus {
  phase: ConnectionPhase
  agentOnline: boolean
  /** 被控端上报的主机名，连上后才有 */
  hostname?: string
  /** 当前在线的所有节点（多机场景） */
  nodes?: NodeInfo[]
  /** 这个客户端自己的名字：首次运行生成，不删数据目录就不变 */
  clientName?: string
  /** 自己的客户端 id：用来在客户端列表里认出「我」 */
  clientId?: string
  /** relay 内存里的在线客户端列表 */
  clients?: ClientInfo[]
  /** 当前所在的房间；null = 停在列表（S2） */
  room?: RoomView | null
  /** 我和谁的持久配对（没有就 null）：配对桌面靠它分桶，对方离线也在 */
  pair?: PairView | null
  /** 现在是不是停在「配对桌面」（不进通话也能看配对终端） */
  pairOpen?: boolean
  /** 按本地清单还能恢复几条上次的终端（0 = 没有可恢复的） */
  restorable?: number
  /** 自己还在用默认密码 admin123 */
  passwordIsDefault?: boolean
  message?: string
}

/**
 * 终端代理：只作用于**新开的终端**（PTY 的环境变量）。
 *
 * 典型用法：本机 Clash 监听 7897，开终端里 git clone github 走代理。
 * 别的机器上的终端要填本机的局域网地址（Clash 需允许局域网连接）。
 */
export interface ProxySettings {
  enabled: boolean
  /** 形如 http://127.0.0.1:7897 或 socks5://127.0.0.1:7897 */
  url: string
  /** 不走代理的地址，逗号分隔 */
  noProxy: string
}

/** 侧栏 Agent 设置。密钥只存主进程的 0600 设置文件，渲染层只拿 hasKey。 */
export interface AgentSettings {
  /** OpenAI 兼容地址，填到版本号为止，例如 https://newapi.zhaojian.xin/v1 */
  baseUrl: string
  apiKey: string
  model: string
  /** 附加 system 提示，可空 */
  systemPrompt: string
  /** 读当前终端最后多少行，0 = 关 */
  contextLines: number
  /** v1「对话」入口是否显示（写/记忆已是主界面，默认关） */
  showLegacyChat: boolean
  /** 侧栏宽度 / 折叠 */
  width: number
  collapsed: boolean
}

/** 渲染层能看到的 Agent 配置：不含密钥明文。 */
export interface AgentInfo {
  baseUrl: string
  model: string
  hasKey: boolean
  systemPrompt: string
  contextLines: number
  width: number
  collapsed: boolean
}

/** 语音输入：模型 + 识别结果替换词典。 */
export interface VoiceDictionaryItem {
  from: string
  to: string
}

export interface VoiceSettings {
  /** 转写模型，默认免费的 SenseVoice，可切 Qwen3-ASR */
  model: string
  /** 识别结果替换：专有名词老被听错，落字前先过一遍 */
  dictionary: VoiceDictionaryItem[]
}

export interface AppSettings {
  proxy: ProxySettings
  agent: AgentSettings
  voice: VoiceSettings
}

/** 一次转写请求：WAV 在渲染层录好，主进程只负责发。 */
export interface VoiceTranscribeRequest {
  /** 16k 单声道 PCM WAV 的原始字节 */
  wav: ArrayBuffer
  /** 覆盖设置里的模型（切换测试用） */
  model?: string
}

export interface VoiceTranscribeResult {
  text?: string
  error?: string
  model?: string
  ms?: number
}

export interface AgentChatOptions {
  /** 落盘会话键：<scope>|<sessionId> */
  sessionKey: string
  /** 当前标签的句柄，仅用于日志/回填提示 */
  leafId: string
  prompt: string
  /** 把当前终端 tail 作为只读材料附上 */
  includeContext: boolean
  /** 覆盖设置里的 contextLines；0 = 不带 */
  contextLines?: number
  /**
   * 当前终端 tail 的纯文本。主进程读不到 xterm，只能由渲染层取好带过来；
   * includeContext 为 false 时主进程会忽略它。
   */
  context?: string
}

export interface AgentChunkPayload {
  requestId: string
  delta: string
}

export interface AgentDonePayload {
  requestId: string
  ok: boolean
  code?: string
  message?: string
}

export interface AgentMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  ts: number
}

// ---------------------------------------------------------------- 侧栏「脑」

/**
 * 一条记忆：结论 + 关键原文。
 *
 * 为什么不是自由文本：原文（命令、报错、路径）是复现的依据，
 * 而结论是"我下次该记得什么"。两样分开存，合并/删除时才不会互相连坐。
 */
export interface BrainEntry {
  id: string
  at: number
  /** 一句话结论 */
  title: string
  /** 关键原文：命令、报错尾部、改动文件 */
  body: string
}

/**
 * 一个终端的大脑状态。按 sessionKey 分，各管各的，不跨终端继承。
 *
 * `cwd` / `machine` 是"这个终端现在在哪"，属于当前态，每轮从渲染层刷进来；
 * `entries` 才是历史，只增不减（超量自动合并）。
 */
/** 一句对话。kind 决定侧栏怎么画它：prompt 带复制按钮，summary 带条目样式。 */
export interface BrainChatItem {
  id: string
  kind: 'user' | 'reply' | 'prompt' | 'summary'
  text: string
  at: number
  /** kind=prompt 时是第几版（v1、v2…） */
  v?: number
}

export interface BrainState {
  /** 这个终端的灵魂设定：机器、IP、密码、路径、规矩。各终端各一份。 */
  soul: string
  label: string
  cwd: string
  machine: string
  entries: BrainEntry[]
  /** 这个终端的对话（一对一，关掉客户端再开还在） */
  chat: BrainChatItem[]
  updatedAt: number
}

export interface BrainSummarizeRequest {
  terminalKey: string
  label: string
  cwd: string
  machine: string
  /** 终端回滚缓冲里的纯文本（含历史，渲染层取好带过来） */
  screen: string
  /** 用户额外叮嘱，比如"只记接口相关的" */
  instruction?: string
}

export interface BrainSummarizeResult {
  ok: boolean
  error?: string
  /** 给人看的总结（显示在对话里） */
  summary?: string
  /** 本次新增的条目 */
  added?: BrainEntry[]
  /** 写完之后该终端的全部条目 */
  entries?: BrainEntry[]
}

export interface BrainDraftRequest {
  terminalKey: string
  /** 用户的一句话灵感 */
  idea: string
  cwd: string
  machine: string
  label: string
  /** 屏幕最近若干行，让提示词能对上现在的进度；可空 */
  screen?: string
}

export interface BrainDraftResult {
  ok: boolean
  error?: string
  /** 可以直接粘进终端 CLI 的提示词正文 */
  text?: string
}

export interface BrainChunkPayload {
  requestId: string
  /** ask = 讨论回话，draft = 提示词，两条流走同一对通道 */
  kind: 'ask' | 'draft'
  delta: string
}

export interface BrainDonePayload {
  requestId: string
  kind: 'ask' | 'draft'
  ok: boolean
  error?: string
  /** 全文（渲染层以它为准落盘，避免增量拼接丢字） */
  text?: string
}

/** 讨论请求：发一句话，主进程带上灵魂/记忆/最近几轮讨论和一屏终端后再问模型。 */
export interface BrainAskRequest {
  terminalKey: string
  text: string
  label: string
  cwd: string
  machine: string
  /** 终端最近一屏（渲染层读） */
  screen?: string
}

// ---------------------------------------------------------------- 任务式执行

export type AgentTaskStatus =
  | 'running'
  | 'awaiting-confirm'
  | 'awaiting-user'
  | 'done'
  | 'aborted'
  | 'failed'

export type AgentStepKind = 'command' | 'read' | 'note'

export interface AgentStep {
  id: string
  kind: AgentStepKind
  /** 命令原文（read 步骤为空） */
  command?: string
  /** 策略判定的一句话理由 */
  reason?: string
  risk?: 'read' | 'write' | 'danger'
  /** true = 命中白名单直接跑，false = 人工确认过 */
  auto?: boolean
  /** 命令结束后补上的结果摘要（尾部若干行） */
  output?: string
  /** 退出码（拿到才有） */
  exitCode?: number | null
  startedAt: number
  endedAt?: number
}

export interface AgentTask {
  id: string
  sessionKey: string
  leafId: string
  goal: string
  status: AgentTaskStatus
  steps: AgentStep[]
  /** 状态旁的补充说明：为什么中止 / 卡在哪 */
  note?: string
  /** 累计 token（网关返回 usage 才有） */
  tokens: number
  /** 估算费用（元），没有定价时为 null */
  cost: number | null
  startedAt: number
  endedAt?: number
}

export interface AgentTaskEvent {
  taskId: string
  task?: AgentTask
  /** 纯文本回答（无工具调用时） */
  text?: string
  error?: string
}

export interface AgentTaskOptions {
  sessionKey: string
  leafId: string
  goal: string
  /** 只读会话：任何写操作都拒绝 */
  readOnly: boolean
  /** true = 终端跑在本机；false = 对方共享 */
  owned: boolean
  /** 带多少行上下文 */
  contextLines: number
}

/** 主进程向渲染层取一次终端快照。 */
export interface AgentCaptureRequest {
  id: string
  leafId: string
  lines: number
}

export interface AgentWriteRequest {
  id: string
  leafId: string
  data: string
}

export interface AgentConfirmRequest {
  id: string
  taskId: string
  command: string
  reason: string
  risk: 'read' | 'write' | 'danger'
  /** 对方共享终端会额外提示 */
  owned: boolean
}

export type AgentHistoryAction = 'load' | 'save' | 'clear'

export interface SessionCreateOptions {
  leafId: string
  cols: number
  rows: number
  shell?: string
  /** 在哪个节点上开。省略时由 relay 决定（只有一个节点在线就用它） */
  target?: string
}

export interface SessionCreateResult {
  ok: boolean
  sessionId?: string
  pid?: number
  title?: string
  error?: string
}

export interface SessionDataPayload {
  leafId: string
  /** 终端原始字节。用 Uint8Array 而非 string，避免多字节字符被截断。 */
  data: Uint8Array
}

export interface SessionStatePayload {
  leafId: string
  state: SessionState
  message?: string
}

export interface SessionAdoptedPayload {
  leafId: string
  sessionId: string
  cols: number
  rows: number
  /** true = 这个 PTY 是本窗口建的；false = 别的窗口建的，这里只是镜像 */
  owned: boolean
  /** 全局序号（relay 分配），所有客户端靠它对齐 */
  index: number
  /** 这个会话属于哪个节点 */
  node?: string
  /** 这个会话属于哪个客户端（client id）：每个客户端各看各的桌面 */
  owner?: string
  /** 用户起的名字（空 = 没改过） */
  title?: string
  /** 配对 id：非空 = 拥有它的人现在配着对（配对桌面靠它分桶） */
  pair?: string
}

export interface SessionRenamedPayload {
  leafId: string
  title: string
}

export interface SessionIndexedPayload {
  leafId: string
  index: number
}

export interface SessionResizedPayload {
  leafId: string
  cols: number
  rows: number
}

export interface SessionExitPayload {
  leafId: string
  exitCode?: number
}

export interface RelayErrorPayload {
  code: string
  message: string
}

/** 通过 contextBridge 暴露到 window.rpty 的能力集合。 */
export interface RptyBridge {
  connect(config: RelayConfig): Promise<RelayStatus>
  disconnect(): Promise<void>
  /** 断开之后回来：用保存的地址与 token 重连，不需要重新输入 */
  reconnect(): Promise<RelayStatus>
  getStatus(): Promise<RelayStatus>
  getConfigInfo(): Promise<ConfigInfo>
  /** 进自己的桌面（node），或传 null 回到设备列表 */
  activateNode(node: string | null): Promise<void>

  /** 输密码直接配对：对了立刻建房，没有「对方同意」这一步 */
  joinRoom(clientId: string, password: string): Promise<JoinResult>
  /** 主动离开房间：两个人一起回列表（配对与配对终端都还在） */
  leaveRoom(): Promise<void>
  /** 进 / 出「配对桌面」：不进通话也能看到这段配对下的终端 */
  openPair(): Promise<boolean>
  closePair(): Promise<void>
  /** 解除配对：终端各回创建者的私有桌面 */
  unpair(): Promise<JoinResult>
  /** 按本地清单恢复上次这段配对开着的终端（新 shell，标题/编号沿用） */
  restorePair(): Promise<JoinResult>
  /** 上次配对过谁（本机记忆，含密码，文件 600）：没配过返回 null */
  pairMemory(): Promise<PairMemory | null>
  /** 用记着的配对信息一键重连：只有对方在线且密码没改才成功 */
  rejoinPairMemory(): Promise<JoinResult>
  /** 读 / 改自己的通话密码（别人连进来要过的门） */
  getPasswordInfo(): Promise<PasswordInfo>
  setPassword(password: string): Promise<JoinResult>
  /** 换一个新客户端身份：旧 id/名字/归属记忆全丢，relay 上等于一台新机器 */
  resetIdentity(): Promise<JoinResult>

  create(options: SessionCreateOptions): Promise<SessionCreateResult>
  write(leafId: string, data: string): void
  resize(leafId: string, cols: number, rows: number): void
  close(leafId: string): Promise<void>
  /** 改标签名：relay 是权威，成功后两端同步（回执走 onRenamed） */
  rename(leafId: string, title: string): void
  snapshotSessions(): Promise<SessionAdoptedPayload[]>
  ready(leafId: string): void
  unready(leafId: string): void

  /** 只读：连上了、画面在刷，但键盘/粘贴/尺寸都不发给被控端 */
  getReadOnly(): Promise<boolean>
  setReadOnly(readOnly: boolean): Promise<boolean>
  onReadOnly(handler: (readOnly: boolean) => void): () => void

  onData(handler: (payload: SessionDataPayload) => void): () => void
  onState(handler: (payload: SessionStatePayload) => void): () => void
  onExit(handler: (payload: SessionExitPayload) => void): () => void
  onAdopted(handler: (payload: SessionAdoptedPayload) => void): () => void
  onOwned(handler: (payload: { leafId: string; owned: boolean }) => void): () => void
  onRemoved(handler: (payload: { leafId: string }) => void): () => void
  onResized(handler: (payload: SessionResizedPayload) => void): () => void
  /** relay 给会话定号 / 改号：标签标题要跟它走，两个窗口才显示同一个编号 */
  onIndexed(handler: (payload: SessionIndexedPayload) => void): () => void
  /** 终端被改名（自己或对方）：两端标题一起变 */
  onRenamed(handler: (payload: SessionRenamedPayload) => void): () => void
  /** 数据通道要重新订阅了：先清掉旧画面，再让重放的快照从干净状态画起 */
  onReset(handler: (payload: { leafId: string }) => void): () => void
  onStatus(handler: (payload: RelayStatus) => void): () => void
  /** 房间关了：回列表并说明是对方离开还是超时 */
  onRoomClosed(
    handler: (payload: { reason: string; peerName: string; byMe?: boolean }) => void
  ): () => void
  /** 配对被解除（自己或对方点的）：配对桌面要关掉，终端各回各家 */
  onPairClosed(handler: (payload: { pair: string; byMe: boolean }) => void): () => void
  onError(handler: (payload: RelayErrorPayload) => void): () => void
  /** 主进程的一句提示：渲染层用 Toast 显示，不打断操作 */
  onNotice(handler: (text: string) => void): () => void
  onMenu(handler: (command: MenuCommand, arg?: number) => void): () => void

  /** 应用设置：代理等。改完对之后新开的终端生效。agent 可按字段局部更新。 */
  getSettings(): Promise<AppSettings>
  updateSettings(patch: {
    proxy?: Partial<ProxySettings>
    agent?: Partial<AgentSettings>
    voice?: Partial<VoiceSettings>
  }): Promise<AppSettings>

  /** 侧栏 Agent：配置（不含密钥明文）、对话、取消、历史 */
  agentInfo(): Promise<AgentInfo>
  agentChat(options: AgentChatOptions): Promise<{ requestId: string; error?: string }>
  agentCancel(requestId: string): Promise<void>
  agentHistory(
    action: AgentHistoryAction,
    sessionKey: string,
    messages?: AgentMessage[]
  ): Promise<AgentMessage[]>
  onAgentChunk(handler: (payload: AgentChunkPayload) => void): () => void
  onAgentDone(handler: (payload: AgentDonePayload) => void): () => void

  /** 侧栏「脑」：状态 / 灵魂 / 删记忆 / 总结 / 写提示词 */
  brainGet(terminalKey: string): Promise<BrainState>
  brainSaveSoul(terminalKey: string, soul: string): Promise<{ ok: boolean; error?: string }>
  brainDeleteEntry(terminalKey: string, id: string): Promise<BrainEntry[]>
  brainSummarize(req: BrainSummarizeRequest): Promise<BrainSummarizeResult>
  brainDraft(req: BrainDraftRequest): Promise<{ requestId: string; error?: string }>
  onBrainChunk(handler: (payload: BrainChunkPayload) => void): () => void
  onBrainDone(handler: (payload: BrainDonePayload) => void): () => void
  brainChatSave(terminalKey: string, chat: BrainChatItem[]): Promise<BrainChatItem[]>
  brainAsk(req: BrainAskRequest): Promise<{ requestId: string; error?: string }>
  brainCancel(requestId: string): Promise<void>
  brainEntryUpdate(
    terminalKey: string,
    id: string,
    title: string,
    body: string
  ): Promise<BrainEntry[]>

  /** 语音输入：录好的 WAV 交给主进程，key 不出主进程 */
  voiceTranscribe(req: VoiceTranscribeRequest): Promise<VoiceTranscribeResult>

  /** 任务式执行：工具闭环（读终端 → 写终端 → 等结果） */
  agentTaskStart(options: AgentTaskOptions): Promise<{ taskId: string; error?: string }>
  agentTaskStop(taskId: string): Promise<void>
  onAgentTaskEvent(handler: (payload: AgentTaskEvent) => void): () => void

  /** 主进程发来的三类请求，渲染层在这三处把关 */
  onAgentCapture(handler: (req: AgentCaptureRequest) => void): () => void
  replyAgentCapture(id: string, text: string, cols?: number): void
  onAgentWrite(handler: (req: AgentWriteRequest) => void): () => void
  replyAgentWrite(id: string, ok: boolean, error?: string): void
  onAgentConfirm(handler: (req: AgentConfirmRequest) => void): () => void
  replyAgentConfirm(id: string, approved: boolean): void
}
