/**
 * 语音输入的纯逻辑：替换词典。
 *
 * 录音与 WAV 编码要真麦克风和浏览器环境，那部分靠实机验收；
 * 这里只钉住「哪一段该换、哪一段不能动」，因为它是唯一会静默改坏文字的地方。
 */

const assert = require('node:assert/strict')
const test = require('node:test')

const { applyDictionary } = require('../.tmp/agent-test/renderer/src/voice.js')

test('命中就替换，大小写不敏感', () => {
  const dict = [{ from: 'noAPI', to: 'new-api' }]
  assert.equal(applyDictionary('走 noAPI 转发', dict), '走 new-api 转发')
  assert.equal(applyDictionary('走 NOAPI 转发', dict), '走 new-api 转发')
})

test('不碰英文单词内部', () => {
  const dict = [{ from: 'in', to: 'out' }]
  // inside 里的 in 不该被换
  assert.equal(applyDictionary('inside in', dict), 'inside out')
})

test('中文直接包含匹配', () => {
  const dict = [{ from: '测篮', to: 'rpty' }]
  assert.equal(applyDictionary('的测篮agent', dict), '的rptyagent')
})

test('长词优先，避免被短词先截断', () => {
  const dict = [
    { from: '新', to: 'X' },
    { from: '新API', to: 'new-api' }
  ]
  assert.equal(applyDictionary('新API', dict), 'new-api')
})

test('空词典与空文本原样返回', () => {
  assert.equal(applyDictionary('原文', []), '原文')
  assert.equal(applyDictionary('', [{ from: 'a', to: 'b' }]), '')
})

test('正则元字符不会被当成语法', () => {
  const dict = [{ from: 'a+b', to: 'ab' }]
  assert.equal(applyDictionary('算式 a+b 结束', dict), '算式 ab 结束')
})

test('空 from 被忽略（否则会匹配任意位置）', () => {
  const dict = [{ from: '   ', to: 'X' }]
  assert.equal(applyDictionary('abc', dict), 'abc')
})