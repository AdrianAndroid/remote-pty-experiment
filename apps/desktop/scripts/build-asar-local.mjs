/**
 * 本地手工组装 app.asar —— 绕开 electron-builder 在当前环境卡在 packaging 的问题。
 * 产物布局与 electron-builder 的 files 规则一致：out/** + package.json + 生产依赖。
 * node-pty 走 unpack（与 package.json 的 asarUnpack 一致），复用其原生二进制。
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync, renameSync, mkdirSync, readdirSync, statSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const asar = require('/Users/zhaojian/code/rpty/node_modules/.pnpm/@electron+asar@3.4.1/node_modules/@electron/asar')

const APP = dirname(dirname(fileURLToPath(import.meta.url)))
const STAGE = join(APP, '.asar-stage')
const OUT_ASAR = join(APP, 'release', 'mac', 'app.asar')

function copyDir(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name)
    const d = join(dst, e.name)
    if (e.isDirectory()) copyDir(s, d)
    else copyFileSync(s, d)
  }
}

// 1. staging
if (existsSync(STAGE)) renameSync(STAGE, `${STAGE}.old.${Date.now()}`)
mkdirSync(STAGE, { recursive: true })

copyDir(join(APP, 'out'), join(STAGE, 'out'))
copyFileSync(join(APP, 'package.json'), join(STAGE, 'package.json'))

// 2. 生产依赖（pnpm 符号链接 -> 真实文件）
const pkg = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8'))
const deps = Object.keys(pkg.dependencies || {})
for (const dep of deps) {
  const target = join(APP, 'node_modules', dep)
  const resolved = realpath(target)
  const dest = join(STAGE, 'node_modules', dep)
  mkdirSync(dirname(dest), { recursive: true })
  copyDir(resolved, dest)
  console.log('  dep:', dep)
}

function realpath(p) {
  // Node 的 realpathSync 经沙箱 shim 也能用；这里显式 require 原生
  return require('node:fs').realpathSync(p)
}

// 3. 打 asar，node-pty 走 unpack
mkdirSync(dirname(OUT_ASAR), { recursive: true })
if (existsSync(OUT_ASAR)) renameSync(OUT_ASAR, `${OUT_ASAR}.old.${Date.now()}`)
await asar.createPackageWithOptions(STAGE, OUT_ASAR, {
  unpackDir: '**/node_modules/node-pty/**',
  unpack: 'node_modules/node-pty/**'
})
console.log('asar 完成:', OUT_ASAR)
console.log('大小:', (statSync(OUT_ASAR).size / 1024 / 1024).toFixed(1), 'MB')
