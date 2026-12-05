/**
 * 侧栏 Agent 主进程逻辑测试。
 *
 * 全部用临时 userData + 假 fetch：不打真实模型、不写真实配置、不依赖 Electron。
 * 跑法：pnpm -C apps/desktop test:agent
 */

'use strict'

const test = require('node:test')
const { after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const OUT = path.join(__dirname, '..', '.tmp', 'agent-test')
const SETTINGS_JS = path.join(OUT, 'main', 'settings.js')
const AGENT_JS = path.join(OUT, 'main', 'agent.js')
const ORIGINAL_CWD = process.cwd()

after(() => process.chdir(ORIGINAL_CWD))

const BASE_CONFIG = [
  '# rpty agent local config',
  '- baseUrl: https://api.test/v1',
  '- apiKey: sk-test-key',
  '- model: test-model',
  ''
].join('\n')

function fresh({ configText = '', settingsPatch = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rpty-agent-test-'))
  const userData = path.join(root, 'userData')
  fs.mkdirSync(userData, { recursive: true })
  process.env.RPTY_USER_DATA = userData
  // findLocalConfig 会从 cwd 往上找 .workbuddy；测试必须待在临时目录，
  // 否则会读到开发者本机的真实密钥配置，导致「未配置」用例失真。
  process.chdir(root)

  if (configText) {
    const configPath = path.join(root, 'agent-config.local.md')
    fs.writeFileSync(configPath, configText, 'utf8')
    process.env.RPTY_AGENT_CONFIG = configPath
  } else {
    delete process.env.RPTY_AGENT_CONFIG
  }

  // agent.ts 有模块级 servicesCache；每个用例用全新模块，避免用例互相污染。
  for (const file of [SETTINGS_JS, AGENT_JS]) {
    delete require.cache[require.resolve(file)]
  }
  const settings = require(SETTINGS_JS)
  const agent = require(AGENT_JS)
  if (settingsPatch) settings.saveSettings(settingsPatch)

  return { root, userData, settings, agent }
}

function useFetch(t, impl) {
  const original = global.fetch
  global.fetch = impl
  t.after(() => {
    global.fetch = original
  })
}

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  let index = 0
  return {
    ok: true,
    status: 200,
    text: async () => '',
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined }
            const value = encoder.encode(chunks[index])
            index += 1
            return { done: false, value }
          }
        }
      }
    }
  }
}

function jsonResponse(json, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
    text: async () => JSON.stringify(json)
  }
}

function errorResponse(status, text = '') {
  return {
    ok: false,
    status,
    json: async () => ({}),
    text: async () => text
  }
}

function runChat(agent, opts) {
  const events = []
  let resolveDone
  let rejectDone
  let timer
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
    timer = setTimeout(() => rejectDone(new Error('done 事件超时')), 5000)
  })

  return agent
    .startChat(opts, (channel, payload) => {
      events.push({ channel, payload })
      if (channel === 'done') {
        clearTimeout(timer)
        resolveDone(payload)
      }
    })
    .then((started) => donePromise.then((done) => ({ started, events, done })))
}

async function waitFor(fn, timeout = 3000) {
  const start = Date.now()
  for (;;) {
    const value = fn()
    if (value) return value
    if (Date.now() - start > timeout) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('settings: agent 局部 patch、apiKey 空串不覆盖、数值裁剪、文件 0600', () => {
  const { settings, userData } = fresh()

  const first = settings.saveSettings({
    agent: {
      baseUrl: 'https://a.test/v1',
      apiKey: 'sk-a',
      model: 'm',
      contextLines: 9999,
      width: 1
    }
  })
  assert.equal(first.agent.contextLines, 800)
  assert.equal(first.agent.width, 280)
  assert.equal(first.proxy.enabled, false)

  const second = settings.saveSettings({
    proxy: { enabled: true },
    agent: { baseUrl: 'https://b.test/v1', apiKey: '' }
  })
  assert.equal(second.agent.apiKey, 'sk-a', 'apiKey 空串表示不修改')
  assert.equal(second.agent.baseUrl, 'https://b.test/v1')
  assert.equal(second.agent.model, 'm')
  assert.equal(second.proxy.enabled, true)
  assert.equal(second.proxy.url, 'http://127.0.0.1:7897')

  assert.deepEqual(settings.loadSettings(), second)
  assert.equal(fs.statSync(path.join(userData, 'settings.json')).mode & 0o777, 0o600)
})

test('seed: 本地私有配置只补空字段，不覆盖用户已有设置', () => {
  const { settings, agent } = fresh({ configText: BASE_CONFIG })
  settings.saveSettings({ agent: { baseUrl: 'https://mine.test/v1', apiKey: '', model: '' } })

  agent.seedAgentSettings()
  let saved = settings.loadSettings()
  assert.equal(saved.agent.baseUrl, 'https://mine.test/v1')
  assert.equal(saved.agent.apiKey, 'sk-test-key')
  assert.equal(saved.agent.model, 'test-model')

  settings.saveSettings({ agent: { apiKey: 'sk-mine' } })
  agent.seedAgentSettings()
  saved = settings.loadSettings()
  assert.equal(saved.agent.apiKey, 'sk-mine')
})

test('history: 分会话隔离、持久化、清空、坏文件恢复、0600', () => {
  const { agent, userData } = fresh()
  const key = 'mine|s1'

  assert.deepEqual(agent.agentHistory('load', key), [])
  agent.agentHistory('save', key, [{ role: 'user', content: 'hello', ts: 1 }])
  assert.deepEqual(agent.agentHistory('load', key), [{ role: 'user', content: 'hello', ts: 1 }])
  assert.deepEqual(agent.agentHistory('load', 'pair:p1|s1'), [])

  const file = path.join(userData, 'agent-sessions.json')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)

  agent.agentHistory('clear', key)
  assert.deepEqual(agent.agentHistory('load', key), [])

  fs.writeFileSync(file, 'not-json', 'utf8')
  assert.deepEqual(agent.agentHistory('load', key), [], '坏文件要降级成空历史，不能让侧栏崩掉')
})

test('history: save 硬上限防止本地文件无限膨胀', () => {
  const { agent } = fresh()
  const messages = Array.from({ length: 1200 }, (_, i) => ({
    role: 'user',
    content: `m${i}`,
    ts: i
  }))
  const saved = agent.agentHistory('save', 'mine|cap', messages)
  assert.equal(saved.length, 1000)
  assert.equal(saved[0].content, 'm200')
  assert.equal(saved[999].content, 'm1199')
})

test('startChat: 未配置时直接返回错误，不发起网络请求', async (t) => {
  const { agent } = fresh()
  useFetch(t, async () => {
    throw new Error('不应发起请求')
  })

  const result = await agent.startChat(
    { sessionKey: 'k', leafId: 'leaf', prompt: 'hello', includeContext: false },
    () => undefined
  )
  assert.equal(result.requestId, '')
  assert.match(result.error, /baseUrl/)
})

test('startChat: SSE 分片、上下文注入、URL 规范化、历史落盘', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  const calls = []
  useFetch(t, async (url, init) => {
    calls.push({ url: String(url), init })
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"PO"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"NG"}}]}\n\n',
      'data: [DONE]\n\n'
    ])
  })

  const { started, events, done } = await runChat(agent, {
    sessionKey: 'mine|s1',
    leafId: 'leaf',
    prompt: 'hello',
    includeContext: true,
    contextLines: 50,
    context: '$ ls\nagent-panel.tsx'
  })

  assert.ok(started.requestId)
  assert.equal(done.ok, true)
  assert.equal(
    events.filter((e) => e.channel === 'chunk').map((e) => e.payload.delta).join(''),
    'PONG'
  )
  assert.equal(events.filter((e) => e.channel === 'done').length, 1)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.test/v1/chat/completions')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.stream, true)
  assert.equal(body.model, 'test-model')
  const userMessage = body.messages[body.messages.length - 1].content
  assert.match(userMessage, /只读材料/)
  assert.match(userMessage, /\$ ls/)
  assert.match(userMessage, /hello/)

  assert.deepEqual(
    agent.agentHistory('load', 'mine|s1').map((m) => m.content).slice(-2),
    ['hello', 'PONG']
  )
})

test('startChat: 忽略半截 JSON 分片，只拼合法增量', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  useFetch(t, async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"A"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":\n\n',
      'data: not-json\n\n',
      'data: {"choices":[{"delta":{"content":"B"}}]}\n\n',
      'data: [DONE]\n\n'
    ])
  )

  const { events, done } = await runChat(agent, {
    sessionKey: 'mine|partial',
    leafId: 'leaf',
    prompt: 'hi',
    includeContext: false
  })
  assert.equal(done.ok, true)
  assert.equal(events.filter((e) => e.channel === 'chunk').map((e) => e.payload.delta).join(''), 'AB')
})

test('startChat: HTTP 错误码映射到可操作提示', async () => {
  const cases = [
    [401, /密钥无效/],
    [404, /地址不对/],
    [429, /限流/],
    [500, /暂时不可用/]
  ]
  for (const [status, expected] of cases) {
    const { agent } = fresh({ configText: BASE_CONFIG })
    const original = global.fetch
    global.fetch = async () => errorResponse(status, '')
    try {
      const { done } = await runChat(agent, {
        sessionKey: `mine|err${status}`,
        leafId: 'leaf',
        prompt: 'hi',
        includeContext: false
      })
      assert.equal(done.ok, false)
      assert.equal(done.code, 'error')
      assert.match(done.message, expected)
    } finally {
      global.fetch = original
    }
  }
})

test('startChat: cancelChat 中止流并回 cancelled', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  useFetch(t, async (_url, init) => {
    const signal = init.signal
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read() {
              return new Promise((_resolve, reject) => {
                if (signal.aborted) {
                  reject(new Error('aborted'))
                  return
                }
                signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
              })
            }
          }
        }
      }
    }
  })

  const events = []
  let resolveDone
  let rejectDone
  const timer = setTimeout(() => rejectDone(new Error('cancelled 事件超时')), 5000)
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  const started = await agent.startChat(
    { sessionKey: 'mine|cancel', leafId: 'leaf', prompt: 'hi', includeContext: false },
    (channel, payload) => {
      events.push({ channel, payload })
      if (channel === 'done') {
        clearTimeout(timer)
        resolveDone(payload)
      }
    }
  )

  assert.ok(started.requestId)
  agent.cancelChat(started.requestId)
  const done = await donePromise
  assert.equal(done.ok, false)
  assert.equal(done.code, 'cancelled')
  assert.equal(done.message, '已停止')
})

test('compact: 超过阈值后保留最近 60 条并持久化摘要', async (t) => {
  const { agent, userData } = fresh({ configText: BASE_CONFIG })
  const key = 'mine|compact'
  agent.agentHistory(
    'save',
    key,
    Array.from({ length: 220 }, (_, i) => ({ role: 'user', content: `m${i}`, ts: i }))
  )

  useFetch(t, async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.stream === false && JSON.stringify(body.messages).includes('压缩成')) {
      return jsonResponse({ choices: [{ message: { content: '摘要结论' } }] })
    }
    return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'])
  })

  const { done } = await runChat(agent, {
    sessionKey: key,
    leafId: 'leaf',
    prompt: 'continue',
    includeContext: false
  })
  assert.equal(done.ok, true)

  const historyFile = path.join(userData, 'agent-sessions.json')
  const stored = await waitFor(() => {
    const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
    return parsed.sessions[key].summary === '摘要结论' ? parsed.sessions[key] : null
  })
  assert.equal(stored.messages.length, 60)
  assert.equal(stored.messages[stored.messages.length - 1].content, 'ok')
})

test('OpenViking: 检索记忆注入 system，用户说记住时只写提炼结果', async (t) => {
  const config = `${BASE_CONFIG}- host: https://openviking.zhaojian.xin\n- 令牌: ZGVmYXVsdA.fake.key\n`
  const { agent } = fresh({ configText: config })
  let chatBody = null
  let writeBody = null

  useFetch(t, async (url, init) => {
    const target = String(url)
    if (target.includes('/api/v1/search/search')) {
      return jsonResponse({ result: { resources: [{ score: 0.9, content: '偏好：短答' }] } })
    }
    if (target.includes('/api/v1/content/write')) {
      writeBody = JSON.parse(init.body)
      return jsonResponse({})
    }
    const body = JSON.parse(init.body)
    if (body.stream === false) {
      return jsonResponse({ choices: [{ message: { content: '记忆摘要' } }] })
    }
    chatBody = body
    return sseResponse(['data: {"choices":[{"delta":{"content":"好的"}}]}\n\n'])
  })

  const { done } = await runChat(agent, {
    sessionKey: 'mine|viking',
    leafId: 'leaf',
    prompt: '记住：我喜欢短答',
    includeContext: false
  })
  assert.equal(done.ok, true)
  assert.match(chatBody.messages[0].content, /偏好：短答/)

  await waitFor(() => writeBody)
  assert.equal(writeBody.mode, 'replace')
  assert.equal(writeBody.processing_mode, 'vectors_only')
  assert.equal(writeBody.content, '记忆摘要')
  assert.doesNotMatch(writeBody.content, /好的/)
})

test('Langfuse: input/output 有结构摘要，但不上报 prompt / completion 原文', async (t) => {
  const config = `${BASE_CONFIG}- host: https://lf.test\n- publicKey: pk_test\n- secretKey: sk_lf_test\n`
  const { agent } = fresh({ configText: config })
  let ingestBody = null
  const uniquePrompt = 'UNIQUE_PROMPT_SHOULD_NOT_BE_SENT_TO_LANGFUSE'

  useFetch(t, async (url, init) => {
    const target = String(url)
    if (target.includes('/api/public/ingestion')) {
      ingestBody = JSON.parse(init.body)
      return jsonResponse({ status: 'ok' }, 207)
    }
    return sseResponse(['data: {"choices":[{"delta":{"content":"SECRET_COMPLETION"}}]}\n\n'])
  })

  const { done } = await runChat(agent, {
    sessionKey: 'mine|langfuse',
    leafId: 'leaf',
    prompt: uniquePrompt,
    includeContext: false
  })
  assert.equal(done.ok, true)

  await waitFor(() => ingestBody)
  const serialized = JSON.stringify(ingestBody)
  const trace = ingestBody.batch[0].body
  assert.match(serialized, /rpty\.sidebar\.chat/)
  assert.equal(trace.input.sessionKey, 'mine|langfuse')
  assert.equal(trace.input.model, 'test-model')
  assert.equal(trace.output.status, 'ok')
  assert.ok(trace.output.durationMs >= 0)
  assert.doesNotMatch(serialized, /UNIQUE_PROMPT/)
  assert.doesNotMatch(serialized, /SECRET_COMPLETION/)
})
