/**
 * macOS 包签名：只做一件事，但必须做对。
 *
 * 为什么不用 electron-builder 自带的签名：
 *   - 它给 codesign 传的是 `--timestamp`（联网向 Apple 要时间戳），在国内网络
 *     下会一直等，我们这台机器上曾卡到 10 分钟超时、进程被杀在半路，
 *     留下一个「主程序签了、Frameworks 里的 dylib 没签」的残包 —— 双击直接
 *     dyld 报 libffmpeg.dylib 没签名，弹「rpty 出现问题无法打开」。
 *   - 这里用 @electron/osx-sign（跟 electron-builder 同一个签名库），按正确
 *     的由内向外顺序签，且 `timestamp: false`。
 *
 * 用法：node scripts/sign-mac.mjs release/mac/rpty.app [identity]
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const app = resolve(process.argv[2] || 'release/mac/rpty.app')
const identity = process.argv[3] || process.env.CSC_NAME || 'Apple Development: Jian Zhao (93J95FB35Y)'

if (!existsSync(app)) {
  console.error(`找不到 app：${app}`)
  process.exit(1)
}

const { signAsync } = await import('@electron/osx-sign')

/**
 * 注意：osx-sign 的「每个文件」参数只能从 optionsForFile 里给。
 * 直接写在顶层（timestamp / entitlements）会被忽略 —— 第一次就是这么踩的：
 * codesign 收到的是默认的 `--timestamp`（联网找 Apple 要时间戳），一个文件
 * 卡一秒，几百个二进制签十分钟，还容易被当成卡死。
 */
await signAsync({
  app,
  identity,
  'gatekeeper-assess': false,
  optionsForFile: () => ({
    // 没这份 entitlements，hardened runtime 会禁掉 V8 的 JIT，Electron 起不来。
    entitlements: resolve('build/entitlements.mac.plist'),
    hardenedRuntime: true,
    // 关键：不联网取时间戳。`false` 是不够的 —— osx-sign 会把 falsy 当成
    // "没设置"，照样补一个 --timestamp（联网）。这里必须给字符串 'none'，
    // 它才会拼成 codesign 认识的 `--timestamp=none`。
    timestamp: 'none'
  })
})

console.log(`已签名：${app}`)
