/**
 * 本地手工组装 app.asar —— 绕开 electron-builder 在当前环境卡在 packaging 的问题。
 * 产物布局与 electron-builder 的 files 规则一致：out/** + package.json + 生产依赖。
 * node-pty 走 unpack（与 package.json 的 asarUnpack 一致），复用其原生二进制。
 *
 * 体积上有两条硬规则（2026-12-08 加）：
 *  1. 只装「编译产物里真的 require 到的」依赖。react / react-dom / @xterm 是渲染层的，
 *     electron-vite 已经把它们打进 out/renderer，再拷一份进 asar 就是纯重复。
 *  2. 不打源映射、类型声明、文档、测试目录。它们对运行没有任何用，却占了 asar 里的大头。
 */
import { createRequire } from 'node:module'
import {
  existsSync,
  rmSync,
  readFileSync,
  readdirSync,
  renameSync,
  mkdirSync,
  statSync,
  copyFileSync,
  realpathSync
} from 'node:fs'
import { join, dirname, extname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const asar = require('/Users/zhaojian/code/rpty/node_modules/.pnpm/@electron+asar@3.4.1/node_modules/@electron/asar')

const APP = dirname(dirname(fileURLToPath(import.meta.url)))
const STAGE = join(APP, '.asar-stage')
const OUT_ASAR = join(APP, 'release', 'mac', 'app.asar')

/** 这些文件类型运行时用不到，一律不打。 */
const SKIP_EXT = new Set(['.map', '.ts', '.mts', '.cts', '.md', '.markdown', '.flow'])
const SKIP_DIR = new Set([
  'test',
  'tests',
  '__tests__',
  '__mocks__',
  'docs',
  'example',
  'examples',
  '.github'
])

function keepFile(name) {
  if (SKIP_EXT.has(extname(name).toLowerCase())) return false
  if (/\.d\.[mc]?ts$/i.test(name)) return false
  if (/^(readme|changelog|license|licence|history)(\..*)?$/i.test(name)) return false
  return true
}

function copyDir(src, dst, stats = { files: 0, bytes: 0 }) {
  mkdirSync(dst, { recursive: true })
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name)
    const d = join(dst, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name.toLowerCase())) continue
      copyDir(s, d, stats)
      continue
    }
    if (!keepFile(e.name)) continue
    copyFileSync(s, d)
    stats.files += 1
    stats.bytes += statSync(d).size
  }
  return stats
}

/** 扫编译产物里真正被 require/import 的裸模块名。 */
function runtimeDeps(...dirs) {
  const found = new Set()
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        walk(p)
        continue
      }
      if (!p.endsWith('.js') && !p.endsWith('.cjs')) continue
      const code = readFileSync(p, 'utf8')
      for (const m of code.matchAll(/(?:require\(\s*|from\s*)['"]([^.'"][^'"]*)['"]/g)) {
        const spec = m[1]
        if (spec.startsWith('node:')) continue
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
        if (name && name !== 'electron') found.add(name)
      }
    }
  }
  for (const dir of dirs) walk(dir)
  return found
}

// 1. staging
if (existsSync(STAGE)) renameSync(STAGE, `${STAGE}.old.${Date.now()}`)
mkdirSync(STAGE, { recursive: true })

const outStats = copyDir(join(APP, 'out'), join(STAGE, 'out'))
copyFileSync(join(APP, 'package.json'), join(STAGE, 'package.json'))

// 2. 只装真正在跑的依赖（pnpm 符号链接 -> 真实文件）
const pkg = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8'))
const declared = Object.keys(pkg.dependencies || {})
const needed = runtimeDeps(join(APP, 'out', 'main'), join(APP, 'out', 'preload'))
const skipped = []
for (const dep of declared) {
  if (!needed.has(dep)) {
    skipped.push(dep)
    continue
  }
  const resolved = realpathSync(join(APP, 'node_modules', dep))
  const dest = join(STAGE, 'node_modules', dep)
  mkdirSync(dirname(dest), { recursive: true })
  const stats = copyDir(resolved, dest)
  console.log(`  dep: ${dep} (${stats.files} 个文件, ${(stats.bytes / 1024 / 1024).toFixed(1)}MB)`)
}
if (skipped.length) {
  console.log('  跳过（只被渲染层用，已打进 out/renderer）:', skipped.join(', '))
}
console.log('  out:', `${(outStats.bytes / 1024 / 1024).toFixed(1)}MB`)

// 2.5 node-pty 只留「官方预编译」
// 它自带的 prebuilds/<平台>-<架构>/ 是按架构分好的，而 build/Release 是**本机编译**那一份。
// utils.loadNativeModule 的查找顺序是 build/Release → build/Debug → prebuilds/<平台>-<架构>，
// 所以只要 build/ 在，Apple 芯片的机器就会先撞上 x64 的 pty.node（加载失败，或者更糟：
// 通过 Rosetta 勉强起来但 PTY 行为诡异）。删掉 build/ 与源码，让每一台机器各取所需，
// 同一份包同时支持 Intel 和 Apple 芯片。
const PTY = join(STAGE, 'node_modules', 'node-pty')
if (existsSync(PTY)) {
  for (const junk of ['build', 'deps', 'src', 'third_party', 'scripts', 'binding.gyp']) {
    rmSync(join(PTY, junk), { recursive: true, force: true })
  }
  const pre = join(PTY, 'prebuilds')
  if (existsSync(pre)) {
    // 只留 mac 的两种架构（这个项目不出 Windows 包）。
    for (const e of readdirSync(pre)) {
      if (!e.startsWith('darwin-')) rmSync(join(pre, e), { recursive: true, force: true })
    }
    console.log('  node-pty 预编译:', readdirSync(pre).join(', '))
  }
}

// 3. 打 asar，node-pty 走 unpack
mkdirSync(dirname(OUT_ASAR), { recursive: true })
if (existsSync(OUT_ASAR)) renameSync(OUT_ASAR, `${OUT_ASAR}.old.${Date.now()}`)
// unpack 目录必须清掉重建：asar 只往里加文件、从不删，上一次编译留下的
// node-pty/build 会一直跟着走，等于白瘦身（还会把 x64 的 pty.node 塞给 Apple 芯片机器）。
rmSync(join(APP, 'release', 'mac', 'app.asar.unpacked'), { recursive: true, force: true })
await asar.createPackageWithOptions(STAGE, OUT_ASAR, {
  unpackDir: '**/node_modules/node-pty/**',
  unpack: 'node_modules/node-pty/**'
})
console.log('asar 完成:', OUT_ASAR)
console.log('大小:', (statSync(OUT_ASAR).size / 1024 / 1024).toFixed(1), 'MB', `（${basename(OUT_ASAR)}）`)