/**
 * node-pty 的 spawn-helper 在 tarball / pnpm 装出来的副本里常常丢了可执行位，
 * 结果 `pty.spawn()` 报 `posix_spawnp failed.` —— 报错跟权限毫无关系，很难查。
 *
 * 装完顺手补上，打包时 electron-builder 按当前权限复制，装到别人机器上也是对的。
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = join(process.cwd(), 'node_modules', 'node-pty')
if (!existsSync(root)) process.exit(0)

const targets = [join(root, 'build', 'Release', 'spawn-helper')]
const prebuilds = join(root, 'prebuilds')
if (existsSync(prebuilds)) {
  for (const dir of readdirSync(prebuilds)) {
    targets.push(join(prebuilds, dir, 'spawn-helper'))
  }
}

for (const file of targets) {
  if (!existsSync(file)) continue
  try {
    if ((statSync(file).mode & 0o111) === 0) {
      chmodSync(file, 0o755)
      console.log(`[fix-native] chmod +x ${file}`)
    }
  } catch (err) {
    console.warn(`[fix-native] 处理 ${file} 失败：${err.message}`)
  }
}

// macOS 上还会因为 quarantine 属性被拦；本机安装的包没有这个属性，忽略。
if (process.platform === 'darwin') {
  try {
    execFileSync('xattr', ['-c', root], { stdio: 'ignore' })
  } catch {
    // 没这个属性就算了
  }
}
