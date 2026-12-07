/**
 * preload：只把白名单方法挂到 window.rpty，不暴露 ipcRenderer 本身。
 */

import { contextBridge, ipcRenderer } from 'electron'
import type {
  AgentCaptureRequest,
  AgentChatOptions,
  AgentChunkPayload,
  AgentConfirmRequest,
  AgentDonePayload,
  AgentHistoryAction,
  AgentInfo,
  AgentMessage,
  AgentTaskEvent,
  AgentTaskOptions,
  AgentWriteRequest,
  AppSettings,
  BrainDraftRequest,
  BrainAskRequest,
  BrainChatItem,
  BrainChunkPayload,
  BrainDonePayload,
  BrainEntry,
  BrainState,
  BrainSummarizeRequest,
  BrainSummarizeResult,
  ConfigInfo,
  MenuCommand,
  RelayConfig,
  RelayStatus,
  RptyBridge,
  SessionCreateOptions,
  SessionCreateResult,
  VoiceTranscribeRequest,
  VoiceTranscribeResult
} from '../shared/ipc'
import { IpcChannel } from '../shared/ipc'

function subscribe<T>(channel: string): (handler: (payload: T) => void) => () => void {
  return (handler) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: T): void => handler(payload)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  }
}

const bridge: RptyBridge = {
  connect: (config: RelayConfig) => ipcRenderer.invoke(IpcChannel.RelayConnect, config),
  disconnect: () => ipcRenderer.invoke(IpcChannel.RelayDisconnect),
  reconnect: () => ipcRenderer.invoke(IpcChannel.RelayReconnect),
  getStatus: () => ipcRenderer.invoke(IpcChannel.RelayStatus),
  activateNode: (node: string | null) =>
    ipcRenderer.invoke(IpcChannel.NodeActivate, { node }),
  joinRoom: (clientId: string, password: string) =>
    ipcRenderer.invoke(IpcChannel.RoomJoin, { clientId, password }),
  leaveRoom: () => ipcRenderer.invoke(IpcChannel.RoomLeave),
  openPair: () => ipcRenderer.invoke(IpcChannel.PairOpen),
  closePair: () => ipcRenderer.invoke(IpcChannel.PairClose),
  unpair: () => ipcRenderer.invoke(IpcChannel.PairUnpair),
  restorePair: () => ipcRenderer.invoke(IpcChannel.PairRestore),
  pairMemory: () => ipcRenderer.invoke(IpcChannel.PairMemory),
  rejoinPairMemory: () => ipcRenderer.invoke(IpcChannel.PairMemoryRejoin),
  getPasswordInfo: () => ipcRenderer.invoke(IpcChannel.PasswordInfo),
  setPassword: (password: string) => ipcRenderer.invoke(IpcChannel.PasswordSet, password),
  resetIdentity: () => ipcRenderer.invoke(IpcChannel.IdentityReset),
  getConfigInfo: (): Promise<ConfigInfo> => ipcRenderer.invoke(IpcChannel.ConfigInfo),

  create: (options: SessionCreateOptions): Promise<SessionCreateResult> =>
    ipcRenderer.invoke(IpcChannel.SessionCreate, options),
  write: (leafId: string, data: string) =>
    ipcRenderer.send(IpcChannel.SessionWrite, { leafId, data }),
  resize: (leafId: string, cols: number, rows: number) =>
    ipcRenderer.send(IpcChannel.SessionResize, { leafId, cols, rows }),
  close: (leafId: string) => ipcRenderer.invoke(IpcChannel.SessionClose, leafId),
  rename: (leafId: string, title: string) =>
    ipcRenderer.send(IpcChannel.SessionRename, { leafId, title }),
  snapshotSessions: () => ipcRenderer.invoke(IpcChannel.SessionSnapshot),
  ready: (leafId: string) => ipcRenderer.send(IpcChannel.SessionReady, leafId),
  unready: (leafId: string) => ipcRenderer.send(IpcChannel.SessionUnready, leafId),

  getReadOnly: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.ReadOnlyGet),
  setReadOnly: (readOnly: boolean): Promise<boolean> =>
    ipcRenderer.invoke(IpcChannel.ReadOnlySet, readOnly),
  onReadOnly: subscribe<boolean>(IpcChannel.ReadOnlyChanged),

  onData: subscribe(IpcChannel.SessionData),
  onState: subscribe(IpcChannel.SessionStateChanged),
  onExit: subscribe(IpcChannel.SessionExit),
  onAdopted: subscribe(IpcChannel.SessionAdopted),
  onOwned: subscribe(IpcChannel.SessionOwned),
  onRemoved: subscribe(IpcChannel.SessionRemoved),
  onResized: subscribe(IpcChannel.SessionResized),
  onIndexed: subscribe(IpcChannel.SessionIndexed),
  onRenamed: subscribe(IpcChannel.SessionRenamed),
  onReset: subscribe(IpcChannel.SessionReset),
  onRoomClosed: subscribe(IpcChannel.RelayRoomClosed),
  onPairClosed: subscribe(IpcChannel.RelayPairClosed),
  onStatus: subscribe<RelayStatus>(IpcChannel.RelayStatusChanged),
  onError: subscribe(IpcChannel.RelayError),
  // 主进程说一句就走（比如"已新建客户端"），渲染层拿 Toast 显示，不弹模态框。
  onNotice: subscribe<string>(IpcChannel.AppNotice),
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke(IpcChannel.SettingsGet),
  brainGet: (terminalKey: string): Promise<BrainState> =>
    ipcRenderer.invoke(IpcChannel.BrainGet, terminalKey),
  brainSaveSoul: (terminalKey: string, soul: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IpcChannel.BrainSoul, terminalKey, soul),
  brainDeleteEntry: (terminalKey: string, id: string): Promise<BrainEntry[]> =>
    ipcRenderer.invoke(IpcChannel.BrainEntryDelete, terminalKey, id),
  brainSummarize: (req: BrainSummarizeRequest): Promise<BrainSummarizeResult> =>
    ipcRenderer.invoke(IpcChannel.BrainSummarize, req),
  brainDraft: (req: BrainDraftRequest): Promise<{ requestId: string; error?: string }> =>
    ipcRenderer.invoke(IpcChannel.BrainDraft, req),
  brainAsk: (req: BrainAskRequest): Promise<{ requestId: string; error?: string }> =>
    ipcRenderer.invoke(IpcChannel.BrainAsk, req),
  brainCancel: (requestId: string): Promise<void> =>
    ipcRenderer.invoke(IpcChannel.BrainCancel, requestId),
  brainEntryUpdate: (
    terminalKey: string,
    id: string,
    title: string,
    body: string
  ): Promise<BrainEntry[]> =>
    ipcRenderer.invoke(IpcChannel.BrainEntryUpdate, terminalKey, id, title, body),
  onBrainChunk: subscribe<BrainChunkPayload>(IpcChannel.BrainChunk),
  onBrainDone: subscribe<BrainDonePayload>(IpcChannel.BrainDone),
  brainChatSave: (terminalKey: string, chat: BrainChatItem[]): Promise<BrainChatItem[]> =>
    ipcRenderer.invoke(IpcChannel.BrainChatSave, terminalKey, chat),

  voiceTranscribe: (req: VoiceTranscribeRequest): Promise<VoiceTranscribeResult> =>
    ipcRenderer.invoke(IpcChannel.VoiceTranscribe, req),


  updateSettings: (patch: Partial<AppSettings>): Promise<AppSettings> =>
    ipcRenderer.invoke(IpcChannel.SettingsSet, patch),

  agentInfo: (): Promise<AgentInfo> => ipcRenderer.invoke(IpcChannel.AgentInfo),
  agentChat: (options: AgentChatOptions): Promise<{ requestId: string; error?: string }> =>
    ipcRenderer.invoke(IpcChannel.AgentChat, options),
  agentCancel: (requestId: string): Promise<void> =>
    ipcRenderer.invoke(IpcChannel.AgentCancel, requestId),
  agentHistory: (
    action: AgentHistoryAction,
    sessionKey: string,
    messages?: AgentMessage[]
  ): Promise<AgentMessage[]> =>
    ipcRenderer.invoke(IpcChannel.AgentHistory, action, sessionKey, messages),
  onAgentChunk: subscribe<AgentChunkPayload>(IpcChannel.AgentChunk),
  onAgentDone: subscribe<AgentDonePayload>(IpcChannel.AgentDone),

  agentTaskStart: (options: AgentTaskOptions): Promise<{ taskId: string; error?: string }> =>
    ipcRenderer.invoke(IpcChannel.AgentTaskStart, options),
  agentTaskStop: (taskId: string): Promise<void> =>
    ipcRenderer.invoke(IpcChannel.AgentTaskStop, taskId),
  onAgentTaskEvent: subscribe<AgentTaskEvent>(IpcChannel.AgentTaskEvent),
  onAgentCapture: subscribe<AgentCaptureRequest>(IpcChannel.AgentCaptureReq),
  replyAgentCapture: (id: string, text: string): void =>
    ipcRenderer.send(IpcChannel.AgentCaptureRep, id, text),
  onAgentWrite: subscribe<AgentWriteRequest>(IpcChannel.AgentWriteReq),
  replyAgentWrite: (id: string, ok: boolean, error?: string): void =>
    ipcRenderer.send(IpcChannel.AgentWriteRep, id, { ok, error }),
  onAgentConfirm: subscribe<AgentConfirmRequest>(IpcChannel.AgentConfirmReq),
  replyAgentConfirm: (id: string, approved: boolean): void =>
    ipcRenderer.send(IpcChannel.AgentConfirmRep, id, approved),

  onMenu: (handler: (command: MenuCommand, arg?: number) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { command: MenuCommand; arg?: number }
    ): void => handler(payload.command, payload.arg)
    ipcRenderer.on(IpcChannel.MenuCommand, listener)
    return () => ipcRenderer.removeListener(IpcChannel.MenuCommand, listener)
  }
}

contextBridge.exposeInMainWorld('rpty', bridge)
