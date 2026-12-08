#!/usr/bin/env node
// 从服务端把某台机器 / 某个客户端「软踢」下线。
//
// 用途：对端在别人家网络里、SSH 又够不着，但它坏了（比如同 node id 起了两份 agent
// 在互相顶掉），需要一个外力让它先安静下来。
//
//   node server/kick.mjs --url wss://rpty.zhaojian.xin --token xxx --node zhaojiandeMacBook-Pro-e824 --minutes 600
//   node server/kick.mjs --url ... --client 40b116de-... --minutes 0     # 解禁
//
// 语义：关掉它现有连接 + 在 N 分钟里拒绝它重连（minutes<=0 是解禁）。
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(path.join(here, '../apps/desktop/node_modules/'))
const WebSocket = require('ws')

const argv = process.argv.slice(2)
const arg = (name, fallback = '') => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

const url = arg('url', 'wss://rpty.zhaojian.xin').replace(/\/$/, '')
const token = arg('token', process.env.RPTY_TOKEN || '')
const client = arg('client', '')
const node = arg('node', '')
const minutes = Number(arg('minutes', '30'))

if (!token) {
  console.error('缺少 --token（或环境变量 RPTY_TOKEN）')
  process.exit(2)
}
if (!client && !node) {
  console.error('至少给一个 --client 或 --node')
  process.exit(2)
}

// 借一个一次性的控制端身份：kick 完就断，不在在线列表里留痕迹。
const ws = new WebSocket(`${url}/ctl?token=${encodeURIComponent(token)}&client=kick-cli-${Date.now()}&name=kick-cli`)

const bye = (code) => {
  try {
    ws.close()
  } catch {
    /* 已经关了 */
  }
  setTimeout(() => process.exit(code), 200)
}

ws.on('message', (raw) => {
  let msg
  try {
    msg = JSON.parse(String(raw))
  } catch {
    return
  }
  if (msg.type === 'ERROR') {
    console.error('relay 报错:', msg.code, msg.message)
    return bye(1)
  }
  if (msg.type === 'KICKED') {
    console.log(
      `已生效：${(msg.targets || []).join(', ')}，${msg.minutes <= 0 ? '解禁' : `禁入 ${msg.minutes} 分钟`}`
    )
    return bye(0)
  }
})

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'CTL_KICK', client, node, minutes }))
})

ws.on('error', (err) => {
  console.error('连接失败:', err.message)
  bye(1)
})