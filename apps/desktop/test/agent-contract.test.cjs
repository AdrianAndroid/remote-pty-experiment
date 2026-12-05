/**
 * 侧栏 Agent 的跨层契约测试。
 *
 * 这里不启动 Electron，而是直接钉住那些「编译能过、运行时永远等」的约定：
 * - shared 通道名不能重复；
 * - main 必须把内部 chunk/done 映射到渲染层订阅的通道；
 * - preload 必须暴露完整 bridge；
 * - AgentInfo 不能把 apiKey 回给渲染层；
 * - 回填必须复用 window.rpty.write；
 * - 聊天历史的 key 必须跟 relay sessionId 绑定。
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tmp', 'agent-test')

function readSource(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

test('IPC 通道常量完整且唯一', () => {
  const { IpcChannel } = require(path.join(OUT, 'shared', 'ipc.js'))
  const values = Object.values(IpcChannel)
  assert.equal(new Set(values).size, values.length, '通道名不能重复')

  assert.equal(IpcChannel.AgentInfo, 'agent:info')
  assert.equal(IpcChannel.AgentChat, 'agent:chat')
  assert.equal(IpcChannel.AgentCancel, 'agent:cancel')
  assert.equal(IpcChannel.AgentHistory, 'agent:history')
  assert.equal(IpcChannel.AgentChunk, 'agent:chunk')
  assert.equal(IpcChannel.AgentDone, 'agent:done')
})

test('主进程注册全部 Agent handler，并映射流式事件通道', () => {
  const main = readSource('src/main/index.ts')

  assert.match(main, /ipcMain\.handle\(IpcChannel\.AgentInfo/)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.AgentChat/)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.AgentCancel/)
  assert.match(main, /ipcMain\.handle\(\s*IpcChannel\.AgentHistory/)
  assert.match(
    main,
    /channel === 'chunk' \? IpcChannel\.AgentChunk : IpcChannel\.AgentDone/,
    '内部短名必须映射到渲染层订阅的 agent:chunk / agent:done'
  )
  assert.match(main, /seedAgentSettings\(\)/)
  assert.match(main, /cancelAll\(\)/)
})

test('preload 暴露完整 Agent bridge', () => {
  const preload = readSource('src/preload/index.ts')
  for (const method of ['agentInfo', 'agentChat', 'agentCancel', 'agentHistory', 'onAgentChunk', 'onAgentDone']) {
    assert.match(preload, new RegExp(`${method}:`), `preload 缺少 ${method}`)
  }
  assert.match(preload, /subscribe<AgentChunkPayload>\(IpcChannel\.AgentChunk\)/)
  assert.match(preload, /subscribe<AgentDonePayload>\(IpcChannel\.AgentDone\)/)
})

test('AgentInfo 不泄漏 apiKey 明文', () => {
  const main = readSource('src/main/index.ts')
  const start = main.indexOf('ipcMain.handle(IpcChannel.AgentInfo')
  const end = main.indexOf('ipcMain.handle(IpcChannel.AgentChat')
  assert.ok(start >= 0 && end > start)
  const block = main.slice(start, end)
  assert.match(block, /hasKey: Boolean\(agent\.apiKey\)/)
  assert.doesNotMatch(block, /apiKey:\s*agent\.apiKey/, '渲染层只能拿 hasKey')
})

test('执行层只走既有写入链路，且三个回执都接上', () => {
  const panel = readSource('src/renderer/src/components/agent-panel.tsx')

  assert.match(panel, /window\.rpty\.write\(req\.leafId/, '写终端必须复用既有 session:write 链路')
  assert.doesNotMatch(panel, /ipcRenderer/, '渲染层不应该直接碰 IPC')
  // 主进程读不到 xterm：取快照 / 写终端 / 确认必须都能应答，否则循环会卡在等回执。
  assert.match(panel, /onAgentCapture/)
  assert.match(panel, /replyAgentCapture\(req\.id/)
  assert.match(panel, /onAgentWrite/)
  assert.match(panel, /replyAgentWrite\(req\.id, true\)/)
  assert.match(panel, /onAgentConfirm/)
  assert.match(panel, /replyAgentConfirm\(confirmReq\.id, approved\)/)
  // 停止 = 先 Ctrl-C 打断命令，再让循环收手。
  assert.match(panel, /window\.rpty\.write\(leafId, '\\x03'\)/)
})
test('Agent 会话 key 绑定 relay sessionId 与可见域', () => {
  const app = readSource('src/renderer/src/App.tsx')
  assert.match(app, /function pairScopeKey/)
  assert.match(app, /return `pair:\$\{pairId\}`/)
  assert.match(app, /const agentSessionKey = activeSession\?\.sessionId/)
  assert.match(app, /\$\{agentScope\}\|\$\{activeSession\.sessionId\}/)
  assert.match(app, /<AgentPanel[\s\S]*sessionKey=\{agentSessionKey\}/)
})
