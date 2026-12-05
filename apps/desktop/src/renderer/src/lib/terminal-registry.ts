/**
 * 当前标签的 xterm 实例注册表。
 *
 * Agent 侧栏要读「屏幕上现在是什么」，权威只能是渲染层的 xterm ——
 * 主进程只有字节流，没有画面。这里只提供只读 tail，不提供写入口：
 * 回填命令仍走既有的 window.rpty.write，复用成熟链路，服务端零改动。
 */

import type { Terminal } from '@xterm/xterm'

const registry = new Map<string, Terminal>()

export function registerTerminal(leafId: string, term: Terminal): void {
  registry.set(leafId, term)
}

export function unregisterTerminal(leafId: string, term?: Terminal): void {
  // 传了实例就只对得上才删，避免旧实例的卸载把新实例抹掉。
  if (term && registry.get(leafId) !== term) return
  registry.delete(leafId)
}

/** 拿实例本身：屏幕快照要用 buffer 的光标与反色信息，只有 tail 不够。 */
export function getTerminal(leafId: string): Terminal | undefined {
  return registry.get(leafId)
}

/** 读当前终端最后 lines 行纯文本（含空格排版，不带颜色/图片）。 */
export function readTerminalTail(leafId: string, lines: number, maxBytes = 32 * 1024): string {
  const term = registry.get(leafId)
  if (!term) return ''
  const n = Math.max(1, Math.min(800, Math.floor(lines)))
  const buf = term.buffer.active
  const out: string[] = []
  const start = Math.max(0, buf.length - n)
  for (let i = start; i < buf.length; i += 1) {
    const line = buf.getLine(i)
    if (!line) continue
    out.push(line.translateToString(true).replace(/\s+$/, ''))
  }
  // 从最老那行往前砍，保证「最后 N 行」里最新的一定在。
  const encoder = new TextEncoder()
  let text = out.join('\n')
  while (encoder.encode(text).length > maxBytes && out.length > 1) {
    out.shift()
    text = out.join('\n')
  }
  return text.trim()
}

