/**
 * 侧栏 Agent 需求级回归测试。
 *
 * 与 agent.test.cjs 的区别：那份测「已经写出来的函数」，这份按
 * openspec/changes/add-sidebar-agent/proposal.md 的每一条承诺逐条验收，
 * 包括边界、失败路径和并发；渲染层不启动 Electron，用源码静态断言 + 抽出纯函数执行。
 *
 * 每个用例名前的 Rxx 对应需求条目，失败即代表「文档写了、代码没做到」。
 * 跑法：pnpm -C apps/desktop test:regression
 */

'use strict'

const test = require('node:test')
const { after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tmp', 'agent-test')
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

// ---------------------------------------------------------------- 测试脚手架

function fresh({ configText = '', settingsPatch = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rpty-agent-reg-'))
  const userData = path.join(root, 'userData')
  fs.mkdirSync(userData, { recursive: true })
  process.env.RPTY_USER_DATA = userData
  process.chdir(root)

  if (configText) {
    const configPath = path.join(root, 'agent-config.local.md')
    fs.writeFileSync(configPath, configText, 'utf8')
    process.env.RPTY_AGENT_CONFIG = configPath
  } else {
    delete process.env.RPTY_AGENT_CONFIG
  }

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

function sseText(text) {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
}

/** 发起一轮聊天并等到 done。 */
function runChat(agent, opts, timeout = 5000) {
  const events = []
  let resolveDone
  let rejectDone
  const timer = setTimeout(() => rejectDone(new Error('done 事件超时')), timeout)
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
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

function readSource(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

/** 从 TSX 里抽出纯函数执行：parseSegments 没有依赖，只去掉类型注解。 */
// ================================================================ R1 配置闸门

test('R1 未配置时直接拒绝，不发任何网络请求', async (t) => {
  const { agent } = fresh()
  useFetch(t, async () => {
    throw new Error('未配置不应发起请求')
  })
  const result = await agent.startChat(
    { sessionKey: 'mine|r1', leafId: 'leaf', prompt: 'hi', includeContext: false },
    () => undefined
  )
  assert.equal(result.requestId, '')
  assert.match(result.error, /baseUrl|apiKey|model/)
})

test('R1 三项缺任意一项都拒绝：缺 baseUrl / 缺 key / 缺 model', async (t) => {
  const cases = [
    { baseUrl: '', apiKey: 'k', model: 'm' },
    { baseUrl: 'https://api.test/v1', apiKey: '', model: 'm' },
    { baseUrl: 'https://api.test/v1', apiKey: 'k', model: '' }
  ]
  useFetch(t, async () => {
    throw new Error('缺字段不应发起请求')
  })
  for (const cfg of cases) {
    const { agent } = fresh({ settingsPatch: { agent: cfg } })
    const result = await agent.startChat(
      { sessionKey: 'mine|r1b', leafId: 'leaf', prompt: 'hi', includeContext: false },
      () => undefined
    )
    assert.equal(result.requestId, '', JSON.stringify(cfg))
    assert.ok(result.error, JSON.stringify(cfg))
  }
})

test('R1 设置未填时回落到本地私有配置', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  const calls = []
  useFetch(t, async (url) => {
    calls.push(String(url))
    return sseResponse([sseText('ok')])
  })
  const { done } = await runChat(agent, {
    sessionKey: 'mine|r1c',
    leafId: 'leaf',
    prompt: 'hi',
    includeContext: false
  })
  assert.equal(done.ok, true)
  assert.equal(calls.length, 1)
})

// ================================================================ R2 请求形态

test('R2 baseUrl 归一化：尾斜杠 / 已含路径 / 前后空格', async (t) => {
  const variants = [
    ['https://a.test/v1', 'https://a.test/v1/chat/completions'],
    ['https://a.test/v1/', 'https://a.test/v1/chat/completions'],
    ['  https://a.test/v1//  ', 'https://a.test/v1/chat/completions'],
    ['https://a.test/v1/chat/completions', 'https://a.test/v1/chat/completions']
  ]
  for (const [input, expected] of variants) {
    const { agent } = fresh({
      settingsPatch: { agent: { baseUrl: input, apiKey: 'k', model: 'm' } }
    })
    let url = ''
    const original = global.fetch
    global.fetch = async (u) => {
      url = String(u)
      return sseResponse([sseText('x')])
    }
    try {
      await runChat(agent, { sessionKey: 'mine|r2', leafId: 'leaf', prompt: 'hi', includeContext: false })
    } finally {
      global.fetch = original
    }
    assert.equal(url, expected, input)
  }
})

test('R2 请求头与请求体：Bearer / JSON / stream:true / model', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  let init = null
  useFetch(t, async (_url, options) => {
    init = options
    return sseResponse([sseText('ok')])
  })
  await runChat(agent, { sessionKey: 'mine|r2b', leafId: 'leaf', prompt: 'hi', includeContext: false })

  assert.equal(init.method, 'POST')
  assert.equal(init.headers.Authorization, 'Bearer sk-test-key')
  assert.equal(init.headers['Content-Type'], 'application/json')
  const body = JSON.parse(init.body)
  assert.equal(body.stream, true)
  assert.equal(body.model, 'test-model')
  assert.ok(Array.isArray(body.messages))
})

// ================================================================ R3 上下文

test('R3 上下文只进当前 user 消息，落盘只存用户原话', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  let body = null
  useFetch(t, async (_url, init) => {
    body = JSON.parse(init.body)
    return sseResponse([sseText('答')])
  })
  const key = 'mine|r3'
  agent.agentHistory('save', key, [
    { role: 'user', content: '旧问题', ts: 1 },
    { role: 'assistant', content: '旧回答', ts: 2 }
  ])
  await runChat(agent, {
    sessionKey: key,
    leafId: 'leaf',
    prompt: '现在怎么办',
    includeContext: true,
    contextLines: 300,
    context: '$ npm run build\nERROR: module not found'
  })

  const last = body.messages[body.messages.length - 1]
  assert.equal(last.role, 'user')
  assert.match(last.content, /只读材料/)
  assert.match(last.content, /module not found/)
  assert.match(last.content, /现在怎么办/)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[1].content, '旧问题')
  assert.equal(body.messages[2].content, '旧回答')

  const stored = agent.agentHistory('load', key)
  const storedUser = stored.filter((m) => m.role === 'user').pop()
  assert.equal(storedUser.content, '现在怎么办', '上下文不能写进历史')
  assert.doesNotMatch(storedUser.content, /module not found/)
})

test('R3 关闭上下文后是纯聊天，不带只读材料前缀', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  let body = null
  useFetch(t, async (_url, init) => {
    body = JSON.parse(init.body)
    return sseResponse([sseText('ok')])
  })
  await runChat(agent, {
    sessionKey: 'mine|r3b',
    leafId: 'leaf',
    prompt: '你好',
    includeContext: false,
    context: '$ 不该出现'
  })
  const last = body.messages[body.messages.length - 1]
  assert.equal(last.content, '你好')
  assert.doesNotMatch(JSON.stringify(body.messages), /只读材料/)
})

// ================================================================ R4 SSE

test('R4 SSE 跨 chunk 半行拼接、CRLF 行尾、忽略空行', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  useFetch(t, async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"con',
      'tent":"AB"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"C"}}]}\r\n',
      '\r\n',
      'data: [DONE]\r\n\r\n'
    ])
  )
  const { events, done } = await runChat(agent, {
    sessionKey: 'mine|r4',
    leafId: 'leaf',
    prompt: 'hi',
    includeContext: false
  })
  assert.equal(done.ok, true)
  assert.equal(events.filter((e) => e.channel === 'chunk').map((e) => e.payload.delta).join(''), 'ABC')
})

test('R4 流结束前最后一行没有换行也不能吞字', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  useFetch(t, async () => sseResponse(['data: {"choices":[{"delta":{"content":"X"}}]}']))
  const { events, done } = await runChat(agent, {
    sessionKey: 'mine|r4b',
    leafId: 'leaf',
    prompt: 'hi',
    includeContext: false
  })
  assert.equal(done.ok, true)
  assert.equal(events.filter((e) => e.channel === 'chunk').map((e) => e.payload.delta).join(''), 'X')
})

test('R4 [DONE] 之后的数据必须丢弃', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  useFetch(t, async () => sseResponse([sseText('A'), 'data: [DONE]\n\n', sseText('B')]))
  const { events } = await runChat(agent, {
    sessionKey: 'mine|r4c',
    leafId: 'leaf',
    prompt: 'hi',
    includeContext: false
  })
  assert.equal(events.filter((e) => e.channel === 'chunk').map((e) => e.payload.delta).join(''), 'A')
})

test('R4 每轮 requestId 唯一，done 只发一次', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  useFetch(t, async () => sseResponse([sseText('ok')]))
  const a = await runChat(agent, { sessionKey: 'mine|r4d', leafId: 'l', prompt: 'a', includeContext: false })
  const b = await runChat(agent, { sessionKey: 'mine|r4d', leafId: 'l', prompt: 'b', includeContext: false })
  assert.notEqual(a.started.requestId, b.started.requestId)
  assert.equal(a.events.filter((e) => e.channel === 'done').length, 1)
  assert.equal(b.events.filter((e) => e.channel === 'done').length, 1)
})

// ================================================================ R5 错误与取消

test('R5 403 / 500 / 网络错误都给出可读文案', async (t) => {
  const cases = [
    [403, /密钥无效/],
    [500, /暂时不可用/]
  ]
  for (const [status, expected] of cases) {
    const { agent } = fresh({ configText: BASE_CONFIG })
    const original = global.fetch
    global.fetch = async () => errorResponse(status, '')
    try {
      const { done } = await runChat(agent, {
        sessionKey: `mine|r5-${status}`,
        leafId: 'leaf',
        prompt: 'hi',
        includeContext: false
      })
      assert.equal(done.ok, false)
      assert.match(done.message, expected)
    } finally {
      global.fetch = original
    }
  }

  const { agent } = fresh({ configText: BASE_CONFIG })
  const original = global.fetch
  global.fetch = async () => {
    throw new Error('ECONNREFUSED 127.0.0.1:443')
  }
  try {
    const { done } = await runChat(agent, {
      sessionKey: 'mine|r5-net',
      leafId: 'leaf',
      prompt: 'hi',
      includeContext: false
    })
    assert.equal(done.ok, false)
    assert.match(done.message, /ECONNREFUSED/, '网络错误不能被吞成通用文案')
  } finally {
    global.fetch = original
  }
})

test('R5 取消只影响目标请求，另一条在途继续', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  const streams = []
  useFetch(t, async (_url, init) => {
    streams.push(init.signal)
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read() {
              return new Promise((resolve, reject) => {
                const timer = setTimeout(() => resolve({ done: true, value: undefined }), 400)
                init.signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer)
                    reject(new Error('aborted'))
                  },
                  { once: true }
                )
              })
            }
          }
        }
      }
    }
  })

  const eventsA = []
  const eventsB = []
  const a = await agent.startChat(
    { sessionKey: 'mine|r5a', leafId: 'l', prompt: 'a', includeContext: false },
    (channel, payload) => eventsA.push({ channel, payload })
  )
  const b = await agent.startChat(
    { sessionKey: 'mine|r5b', leafId: 'l', prompt: 'b', includeContext: false },
    (channel, payload) => eventsB.push({ channel, payload })
  )
  await waitFor(() => streams.length === 2)
  agent.cancelChat(a.requestId)

  const doneA = await waitFor(() => eventsA.find((e) => e.channel === 'done'))
  assert.equal(doneA.payload.code, 'cancelled')
  assert.equal(doneA.payload.requestId, a.requestId)

  const doneB = await waitFor(() => eventsB.find((e) => e.channel === 'done'))
  assert.equal(doneB.payload.ok, true, '取消 A 不能把 B 一起掐掉')
})

test('R5 需求要求 60s 无结束即超时', () => {
  const src = readSource('src/main/agent.ts')
  const start = src.indexOf('export async function startChat')
  assert.ok(start >= 0)
  const block = src.slice(start)
  assert.match(
    block,
    /(60\s*\*\s*1000|60_000|60000|setTimeout)/,
    'startChat 没有 60s 超时：模型挂住会一直转圈，只能靠用户手动停止'
  )
})

// ================================================================ R6 历史

test('R6 历史按会话隔离，重启（重新加载模块）后仍在', async (t) => {
  const { agent } = fresh({ configText: BASE_CONFIG })
  useFetch(t, async () => sseResponse([sseText('memory')]))
  await runChat(agent, {
    sessionKey: 'mine|restart',
    leafId: 'l',
    prompt: '记住我',
    includeContext: false
  })

  delete require.cache[require.resolve(AGENT_JS)]
  delete require.cache[require.resolve(SETTINGS_JS)]
  const reloaded = require(AGENT_JS)
  const history = reloaded.agentHistory('load', 'mine|restart')
  assert.deepEqual(history.map((m) => m.content), ['记住我', 'memory'])
  assert.deepEqual(reloaded.agentHistory('load', 'pair:p1|restart'), [])
})

test('R6 clear 只清当前会话', async (t) => {
  const { agent } = fresh()
  agent.agentHistory('save', 'mine|a', [{ role: 'user', content: 'A', ts: 1 }])
  agent.agentHistory('save', 'pair:p|b', [{ role: 'user', content: 'B', ts: 1 }])
  agent.agentHistory('clear', 'mine|a')
  assert.deepEqual(agent.agentHistory('load', 'mine|a'), [])
  assert.deepEqual(agent.agentHistory('load', 'pair:p|b').map((m) => m.content), ['B'])
})

test('R6 空会话不落盘', async () => {
  const { agent, userData } = fresh()
  const file = path.join(userData, 'agent-sessions.json')
  agent.agentHistory('load', 'mine|empty-load')
  assert.equal(fs.existsSync(file), false, 'load 一个不存在的会话不该写文件')

  agent.agentHistory('save', 'mine|empty-save', [])
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(parsed.sessions['mine|empty-save'], undefined, '空会话不该留条目')
})

test('R6 文件总量上限 2MB：多会话累计超限要收缩', () => {
  const { agent, userData } = fresh()
  const big = 'x'.repeat(600 * 1024)
  for (let i = 0; i < 4; i += 1) {
    agent.agentHistory('save', `mine|big${i}`, [{ role: 'user', content: big, ts: i }])
  }
  const file = path.join(userData, 'agent-sessions.json')
  assert.ok(
    fs.statSync(file).size <= 2 * 1024 * 1024,
    `agent-sessions.json 已到 ${(fs.statSync(file).size / 1024 / 1024).toFixed(1)}MB，超过需求里的文件 2MB 上限`
  )
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.ok(stored.sessions['mine|big3'], '最新的会话必须保留')
  assert.equal(stored.sessions['mine|big0'], undefined, '超限时先丢最老会话')
})

test('R6 并发两个标签聊天，历史不能互相覆盖', async (t) => {
  const { agent, userData } = fresh({ configText: BASE_CONFIG })
  const gates = []
  useFetch(t, (_url, init) => {
    const body = JSON.parse(init.body)
    const prompt = body.messages[body.messages.length - 1].content
    return new Promise((resolve) => {
      gates.push({
        prompt,
        release: () => resolve(sseResponse([sseText(`回复:${prompt}`)]))
      })
    })
  })

  const a = runChat(agent, {
    sessionKey: 'mine|tab-a',
    leafId: 'a',
    prompt: 'AAAA',
    includeContext: false
  })
  await waitFor(() => gates.length === 1)
  const b = runChat(agent, {
    sessionKey: 'mine|tab-b',
    leafId: 'b',
    prompt: 'BBBB',
    includeContext: false
  })
  await waitFor(() => gates.length === 2)

  gates[0].release()
  await a
  gates[1].release()
  await b

  const history = JSON.parse(fs.readFileSync(path.join(userData, 'agent-sessions.json'), 'utf8'))
  assert.ok(history.sessions['mine|tab-a'], 'A 标签的历史被 B 标签整体覆盖了')
  assert.ok(history.sessions['mine|tab-b'])
})

// ================================================================ R7 压缩

test('R7 超 200 条压成摘要 + 保留最近 60 条，摘要注入下一轮 system', async (t) => {
  const { agent, userData } = fresh({ configText: BASE_CONFIG })
  const key = 'mine|compact2'
  agent.agentHistory(
    'save',
    key,
    Array.from({ length: 220 }, (_, i) => ({ role: 'user', content: `m${i}`, ts: i }))
  )
  let secondBody = null
  let call = 0
  useFetch(t, async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.stream === false) return jsonResponse({ choices: [{ message: { content: '压缩摘要OK' } }] })
    call += 1
    if (call === 2) secondBody = body
    return sseResponse([sseText('ok')])
  })

  await runChat(agent, { sessionKey: key, leafId: 'l', prompt: '继续1', includeContext: false })
  const historyFile = path.join(userData, 'agent-sessions.json')
  await waitFor(() => {
    const stored = JSON.parse(fs.readFileSync(historyFile, 'utf8')).sessions[key]
    return stored.summary === '压缩摘要OK' && stored.messages.length === 60
  })
  await runChat(agent, { sessionKey: key, leafId: 'l', prompt: '继续2', includeContext: false })

  assert.ok(secondBody.messages[0].content.includes('压缩摘要OK'), '摘要没有注入 system')
  const afterCompact = agent.agentHistory('load', key)
  assert.ok(afterCompact.length <= 62, `压缩后仍有 ${afterCompact.length} 条`)
})

test('R7 摘要失败时不能静默丢掉老消息', async (t) => {
  const { agent, userData } = fresh({ configText: BASE_CONFIG })
  const key = 'mine|compact-fail'
  agent.agentHistory(
    'save',
    key,
    Array.from({ length: 220 }, (_, i) => ({ role: 'user', content: `m${i}`, ts: i }))
  )
  useFetch(t, async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.stream === false) throw new Error('摘要服务挂了')
    return sseResponse([sseText('ok')])
  })

  await runChat(agent, { sessionKey: key, leafId: 'l', prompt: '继续', includeContext: false })
  const stored = JSON.parse(fs.readFileSync(path.join(userData, 'agent-sessions.json'), 'utf8'))
    .sessions[key]
  assert.equal(stored.summary, undefined)
  assert.ok(
    stored.messages.some((m) => m.content === 'm0'),
    '摘要失败后老消息被直接裁掉，历史永久丢失（需求要求「摘要 + 保留」而非丢最老）'
  )
})

// ================================================================ R8 记忆与上报

test('R8 OpenViking 低分记忆不注入，高分才注入', async (t) => {
  const config = `${BASE_CONFIG}- host: https://openviking.zhaojian.xin\n- 令牌: ZGVmYXVsdA.fake.key\n`
  for (const [score, hit] of [
    [0.2, '低分记忆'],
    [0.9, '高分记忆']
  ]) {
    const { agent } = fresh({ configText: config })
    let chatBody = null
    useFetch(t, async (url, init) => {
      if (String(url).includes('/api/v1/search/search')) {
        return jsonResponse({ result: { resources: [{ score, content: hit }] } })
      }
      chatBody = JSON.parse(init.body)
      return sseResponse([sseText('ok')])
    })
    await runChat(agent, {
      sessionKey: `mine|viking-${score}`,
      leafId: 'l',
      prompt: 'hello',
      includeContext: false
    })
    const system = chatBody.messages[0].content
    if (score >= 0.5) assert.match(system, new RegExp(hit))
    else assert.doesNotMatch(system, new RegExp(hit))
  }
})

test('R8 Langfuse 请求失败也上报 status=error，且不含原文', async (t) => {
  const config = `${BASE_CONFIG}- host: https://lf.test\n- publicKey: pk\n- secretKey: sklf\n`
  const { agent } = fresh({ configText: config })
  let ingest = null
  const prompt = 'RAW_PROMPT_MUST_NOT_LEAK'
  useFetch(t, async (url, init) => {
    if (String(url).includes('/api/public/ingestion')) {
      ingest = JSON.parse(init.body)
      return jsonResponse({ status: 'ok' }, 207)
    }
    return errorResponse(500, '')
  })
  await runChat(agent, { sessionKey: 'mine|lf', leafId: 'l', prompt, includeContext: false })
  await waitFor(() => ingest)
  const serialized = JSON.stringify(ingest)
  assert.equal(ingest.batch[0].body.output.status, 'error')
  assert.doesNotMatch(serialized, /RAW_PROMPT_MUST_NOT_LEAK/)
})

// ================================================================ R9 设置与密钥

test('R9 settings.json 带 version:1、0600，apiKey 空串不覆盖', () => {
  const { settings, userData } = fresh()
  settings.saveSettings({ agent: { baseUrl: 'https://a/v1', apiKey: 'sk-a', model: 'm' } })
  settings.saveSettings({ agent: { apiKey: '' } })
  const raw = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.agent.apiKey, 'sk-a')
  assert.equal(fs.statSync(path.join(userData, 'settings.json')).mode & 0o777, 0o600)
})

test('R9 渲染层拿不到 apiKey 明文：settings:get 必须脱敏', () => {
  const main = readSource('src/main/index.ts')
  const start = main.indexOf('ipcMain.handle(IpcChannel.SettingsGet')
  const end = main.indexOf('ipcMain.handle(IpcChannel.SettingsSet')
  assert.ok(start >= 0 && end > start)
  const block = main.slice(start, end)
  assert.doesNotMatch(
    block,
    /loadSettings\(\)\s*\)/,
    'settings:get 直接回传 loadSettings()，apiKey 明文会进入渲染进程（与 agent:info 的 hasKey 约定冲突）'
  )
  assert.match(block, /apiKey:\s*''/, '返回前必须把 apiKey 抹成空串')
})

// ================================================================ R10 命令执行

test('R10 执行走 window.rpty.write：命令 + \r 一次性写下去，只读时回执拒绝', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /window\.rpty\.write\(req\.leafId, req\.data\)/)
  assert.match(panel, /replyAgentWrite\(req\.id, false, '只读模式禁止写入'\)/)
  assert.match(panel, /replyAgentWrite\(req\.id, true\)/)
  // 循环侧负责补回车，渲染层只负责把字节送进终端。
  const task = readSource('src/main/agent-task.ts')
  assert.match(task, /await deps\.write\(`\$\{command\}\\r`\)/)
})

test('R10 危险/写命令必须经过确认层，拒绝后不再重试', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /onAgentConfirm/)
  assert.match(panel, /允许执行/)
  assert.match(panel, /replyAgentConfirm\(confirmReq\.id, approved\)/)
  const task = readSource('src/main/agent-task.ts')
  assert.match(task, /用户拒绝了这条命令。不要重试同一条/)
})

test('R10 对方共享终端每步确认，并且提示会显示在对方窗口', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /对方终端，执行会显示在对方的窗口里/)
  assert.match(panel, /对方机器/)
  const policy = readSource('src/shared/command-policy.ts')
  assert.match(policy, /if \(opts\.readOnly && verdict\.risk !== 'read'\)/, '只读会话必须直接 reject')
  assert.match(policy, /verdict\.risk === 'read' && !verdict\.confirm && opts\.owned/, '对方终端不给直跑')
})

// ================================================================ R11 交互

test('R11 输入框 Enter 发送、Shift+Enter 换行；无 key 禁用发送', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /e\.key === 'Enter' && !e\.shiftKey/)
  assert.match(panel, /e\.preventDefault\(\)\s*send\(\)/)
  assert.match(panel, /disabled=\{!input\.trim\(\) \|\| !info\?\.hasKey\}/)
})

test('R11 上下文由主进程按需取，行数取设置里的 contextLines', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /onAgentCapture/)
  assert.match(panel, /readTerminalTail\(req\.leafId, req\.lines \|\| 200\)/)
  assert.match(panel, /contextLines: info\?\.contextLines \?\? 300/)
})

test('R11 折叠：⌘J、菜单项、宽度与折叠态写回设置', () => {
  const app = readSource('src/renderer/src/App.tsx')
  const main = readSource('src/main/index.ts')
  const panel = readSource('src/renderer/src/components/agent-panel.tsx')
  assert.match(app, /event\.key === 'j' \|\| event\.key === 'J'/)
  assert.match(app, /case 'toggle-agent'/)
  assert.match(main, /accelerator: 'CmdOrCtrl\+J'/)
  assert.match(panel, /agent: \{ width: nextWidth, collapsed: nextCollapsed \}/)
})

test('R11 拖拽结束后必须保存「最新宽度」，不能保存按下时的旧宽度', () => {
  const panel = readSource('src/renderer/src/components/agent-panel.tsx')
  const start = panel.indexOf('const startResize')
  const end = panel.indexOf('if (collapsed)', start)
  const block = panel.slice(start, end)
  assert.match(block, /persistView\(\s*(next|latest|current)\w*/)
})

test('R11 侧栏只在工作区渲染，列表/连接页不出现', () => {
  const app = readSource('src/renderer/src/App.tsx')
  assert.match(app, /\{agentSessionKey && activeSession && \(\s*<AgentPanel/)
})

test('R11 切标签会清空任务卡与在途状态，并重载该会话历史', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /setActiveId\(''\)/)
  assert.match(panel, /setTasks\(\[\]\)/)
  assert.match(panel, /agentHistory\('load', sessionKey\)/)
})

// ================================================================ R12 任务卡

test('R12 任务卡渲染每一步：风险标签、命令、可折叠输出、执行中转圈', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /className="agent__step"/)
  assert.match(panel, /riskLabel\(s\)/)
  assert.match(panel, /<code className="agent__step-cmd">/)
  assert.match(panel, /<details className="agent__step-out">/)
  assert.match(panel, /data-run=\{!s\.endedAt\}/)
})

test('R12 任务状态用中文徽标，失败/中止写明原因', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /running: '执行中'/)
  assert.match(panel, /'awaiting-confirm': '等你确认'/)
  assert.match(panel, /aborted: '已停止'/)
  assert.match(panel, /t\.note && t\.status !== 'done'/)
})

test('R12 停止按钮先 Ctrl-C 再停循环，删掉的是旧建议卡的二次确认', () => {
  const panel = readSource('src/renderer/src/components/agent-chat.tsx')
  assert.match(panel, /if \(running\) window\.rpty\.write\(leafId, '\\x03'\)/)
  assert.match(panel, /agentTaskStop\(id\)/)
  assert.doesNotMatch(panel, /确定执行这条命令？/, '任务卡由 Agent 执行，不再靠人点建议卡')
})

// ================================================================ R13 终端 tail

test('R13 tail：0/负数行至少 1 行，超 800 行按 800 截断，空终端返回空串', () => {
  const registry = require(path.join(OUT, 'renderer', 'src', 'lib', 'terminal-registry.js'))
  const lines = Array.from({ length: 1000 }, (_, i) => `line${i}`)
  registry.registerTerminal('leaf-clamp', {
    buffer: {
      active: {
        length: lines.length,
        getLine: (i) => ({ translateToString: () => lines[i] ?? '' })
      }
    }
  })
  assert.equal(registry.readTerminalTail('leaf-clamp', 0), 'line999')
  assert.equal(registry.readTerminalTail('leaf-clamp', -5), 'line999')
  const many = registry.readTerminalTail('leaf-clamp', 9999).split('\n')
  assert.equal(many.length, 800)
  assert.equal(many[0], 'line200')
  assert.equal(registry.readTerminalTail('nobody', 10), '')
})

test('R13 tail 默认 32KB 硬上限，且保留最新内容', () => {
  const registry = require(path.join(OUT, 'renderer', 'src', 'lib', 'terminal-registry.js'))
  const lines = Array.from({ length: 200 }, (_, i) => `${i}:${'y'.repeat(500)}`)
  registry.registerTerminal('leaf-bytes', {
    buffer: {
      active: {
        length: lines.length,
        getLine: (i) => ({ translateToString: () => lines[i] ?? '' })
      }
    }
  })
  const tail = registry.readTerminalTail('leaf-bytes', 200)
  assert.ok(Buffer.byteLength(tail, 'utf8') <= 32 * 1024)
  assert.match(tail.split('\n').pop(), /^199:/)
})

// ================================================================ R14 红线

test('R14 relay 与宿主 sidecar 零 diff，聊天不新增服务端通道', () => {
  const { execFileSync } = require('node:child_process')
  const repo = path.join(ROOT, '..', '..')
  const diff = execFileSync(
    'git',
    ['diff', '--name-only', '--', 'server/relay.py', 'tests/test_relay.py', 'apps/desktop/src/agent'],
    { cwd: repo, encoding: 'utf8' }
  ).trim()
  if (diff) {
    // 允许「协议升级」这类显式改动，但必须先在 openspec/changes/ 下立过变更单，
    // 不能让协议文件被顺手改掉却没人说得清为什么。
    const status = execFileSync('git', ['status', '--porcelain', 'openspec/changes'], {
      cwd: repo,
      encoding: 'utf8'
    })
    assert.ok(
      /openspec\/changes\/\S+/.test(status),
      `红线文件被改动，但没有对应的 openspec 变更单：${diff}`
    )
  }

  const relayClient = readSource('src/main/relay-client.ts')
  assert.doesNotMatch(relayClient, /agent:(chat|cancel|history|chunk|done|info)/, 'Agent 通道不能出现在 relay 客户端')

  const server = fs.readFileSync(path.join(repo, 'server', 'relay.py'), 'utf8')
  assert.doesNotMatch(server, /agent:(chat|cancel|history|chunk|done)/, '服务端出现了 Agent 通道')
})