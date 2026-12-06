/**
 * 侧栏「脑」的契约：只读终端、按终端分、不碰服务端。
 *
 * 这一层专门钉住容易回退的几条：
 * - 侧栏不许出现 window.rpty.write（它就是不能替人打字了）；
 * - 队列 / 主机本的文件必须真的删掉，别留幽灵入口；
 * - brain.json 必须落在应用数据目录、权限 0600；
 * - 对话与记忆都按 sessionKey 分，key 从 relay sessionId 来。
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

test('B1 侧栏不写终端：脑面板与主进程 brain 都不得调用 write', () => {
  const panel = readSource('src/renderer/src/components/agent-brain.tsx')
  assert.ok(!panel.includes('rpty.write'), '脑面板不许往终端写字节')
  assert.ok(!panel.includes('agentTaskStart'), '脑面板不许发起任务式执行')
  assert.ok(panel.includes('readTerminalTail'), '读屏幕只走只读 tail')
})

test('B2 旧队列与主机本已移除，不留幽灵入口', () => {
  for (const rel of [
    'src/renderer/src/components/agent-queue.tsx',
    'src/renderer/src/components/agent-hosts.tsx',
    'src/renderer/src/lib/queue-engine.ts',
    'src/renderer/src/lib/screen.ts'
  ]) {
    assert.ok(!fs.existsSync(path.join(ROOT, rel)), `${rel} 应该已被删掉`)
  }
  const ipc = readSource('src/shared/ipc.ts')
  assert.ok(!ipc.includes('queue:hosts'), '主机本通道应删掉')
  assert.ok(!ipc.includes('QueueSettings'), '队列设置应删掉')
})

test('B3 brain 通道完整', () => {
  const { IpcChannel } = require(path.join(OUT, 'shared', 'ipc.js'))
  assert.equal(IpcChannel.BrainGet, 'brain:get')
  assert.equal(IpcChannel.BrainSoul, 'brain:soul')
  assert.equal(IpcChannel.BrainEntryDelete, 'brain:entry-delete')
  assert.equal(IpcChannel.BrainSummarize, 'brain:summarize')
  assert.equal(IpcChannel.BrainDraft, 'brain:draft')
  assert.equal(IpcChannel.BrainChatSave, 'brain:chat-save')
})

test('B4 记忆落应用数据目录，权限 0600', () => {
  const brain = readSource('src/main/brain.ts')
  assert.ok(brain.includes("const FILE = 'brain.json'"))
  assert.ok(brain.includes('userDataDir()'), '必须落在应用数据目录')
  assert.ok(brain.includes('0o600'), '记忆里有路径与命令，权限要收紧')
  assert.ok(brain.includes('MAX_ENTRIES'), '超量要自动合并，不能无限长')
})

test('B5 主进程注册 brain handler，且不 import hosts', () => {
  const main = readSource('src/main/index.ts')
  for (const ch of ['BrainGet', 'BrainSoul', 'BrainEntryDelete', 'BrainSummarize', 'BrainDraft']) {
    assert.ok(main.includes(`IpcChannel.${ch}`), `${ch} 要在主进程注册`)
  }
  assert.ok(!main.includes('loadHosts'), '主机本读写应删掉')
})

test('B6 每个终端一段对话：key 绑 relay sessionId', () => {
  const app = readSource('src/renderer/src/App.tsx')
  assert.ok(app.includes('agentSessionKey'))
  assert.ok(app.includes('sessionKey={`${agentScope}|${activeSession.sessionId}`}') ||
    app.includes('`${agentScope}|${activeSession.sessionId}`'))
})
