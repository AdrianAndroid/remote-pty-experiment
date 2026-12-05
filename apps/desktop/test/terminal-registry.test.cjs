/**
 * 终端上下文读取层：纯逻辑，不需要 Electron / xterm 运行环境。
 * 用最小 Terminal 假对象钉住「只读 tail、不过界、不误删新实例」。
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const registry = require(path.join(__dirname, '..', '.tmp', 'agent-test', 'renderer', 'src', 'lib', 'terminal-registry.js'))

function fakeTerminal(lines) {
  return {
    buffer: {
      active: {
        length: lines.length,
        getLine: (i) => ({
          translateToString: () => lines[i] ?? ''
        })
      }
    }
  }
}

test('readTerminalTail 读最后 N 行，并去掉行尾空白', () => {
  const term = fakeTerminal(['first', 'second  ', 'third   '])
  registry.registerTerminal('leaf-1', term)

  assert.equal(registry.readTerminalTail('leaf-1', 2), 'second\nthird')
  assert.equal(registry.readTerminalTail('leaf-1', 99), 'first\nsecond\nthird')
  assert.equal(registry.readTerminalTail('missing', 10), '')
})

test('readTerminalTail 按字节上限从最老的行开始砍，保留最新行', () => {
  const term = fakeTerminal(['x'.repeat(200), 'y'.repeat(200), 'LAST'])
  registry.registerTerminal('leaf-2', term)

  const tail = registry.readTerminalTail('leaf-2', 800, 50)
  assert.ok(Buffer.byteLength(tail, 'utf8') <= 50)
  assert.ok(tail.endsWith('LAST'))
})

test('unregisterTerminal 只注销传入的旧实例，避免旧组件卸载抹掉新实例', () => {
  const oldTerm = fakeTerminal(['old'])
  const newTerm = fakeTerminal(['current'])

  registry.registerTerminal('leaf-3', newTerm)
  registry.unregisterTerminal('leaf-3', oldTerm)
  assert.equal(registry.readTerminalTail('leaf-3', 1), 'current')

  registry.unregisterTerminal('leaf-3', newTerm)
  assert.equal(registry.readTerminalTail('leaf-3', 1), '')
})
