/**
 * 录音 → 16k 单声道 WAV。
 *
 * 只做一件事：把麦克风的声音变成服务端认的 WAV，不落盘、不上传、不碰 UI。
 * 交互（长按空格、按钮、60 秒上限）在 agent-brain.tsx 里，这里只管采和编码。
 *
 * 为什么用 ScriptProcessor：AudioWorklet 要单独的 worklet 文件、打包后路径会变，
 * 对一个几秒钟的录音来说不值得。ScriptProcessor 已标废弃但全平台可用。
 */

/** 服务端要 16k；设备可能是 44.1k / 48k，自己重采样。 */
const TARGET_RATE = 16000
/** 波形条数：够看出起伏就行，太多没人看。 */
const WAVE_BARS = 28

export interface RecorderTick {
  /** 当前音量 0..1（RMS，做过增益） */
  level: number
  /** 最近一小段的波形，0..1 */
  wave: number[]
}

export class VoiceRecorder {
  private stream: MediaStream | null = null
  private ctx: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private proc: ScriptProcessorNode | null = null
  private chunks: Float32Array[] = []
  private wave: number[] = new Array(WAVE_BARS).fill(0)
  private rate = 48000
  private stopped = false
  /** 整段录音里出现过的最小/最大样本值，用来判断"到底有没有声音"。 */
  private peak = 0

  /** 麦克风授权失败会 throw，调用方负责提示。 */
  /** 实际打开的采集参数，排查"录到静音"用。 */
  private infoText = ''

  async start(onTick: (tick: RecorderTick) => void): Promise<void> {
    this.reset()
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    this.stream = stream
    try {
      const track = stream.getAudioTracks()[0]
      const s = track?.getSettings?.() ?? {}
      this.infoText = `${track?.label || '未知设备'} / ${s.sampleRate ?? '?'}Hz / ${s.channelCount ?? '?'}ch`
    } catch {
      this.infoText = '设备信息读不到'
    }
    const ctx = new AudioContext()
    this.ctx = ctx
    this.rate = ctx.sampleRate
    const source = ctx.createMediaStreamSource(stream)
    this.source = source
    // 4096 ≈ 85ms 一帧（48k），够灵敏也不至于把主线程打满
    const proc = ctx.createScriptProcessor(4096, 1, 1)
    this.proc = proc

    proc.onaudioprocess = (event) => {
      if (this.stopped) return
      const input = event.inputBuffer.getChannelData(0)
      // 必须复制：inputBuffer 的底层数组会被复用
      this.chunks.push(new Float32Array(input))

      let sum = 0
      let peak = 0
      for (let i = 0; i < input.length; i += 1) {
        const v = input[i]
        sum += v * v
        const a = Math.abs(v)
        if (a > peak) peak = a
      }
      const rms = Math.sqrt(sum / input.length)
      if (peak > this.peak) this.peak = peak
      // RMS 本来就小，乘个系数让它看起来有反应，再夹到 0..1
      const level = Math.min(1, Math.max(0, rms * 6))
      this.wave = [...this.wave.slice(1), Math.min(1, peak * 1.6)]
      onTick({ level, wave: this.wave })
    }

    source.connect(proc)
    // 不接到 destination 某些浏览器不出数据，接一个静音增益节点最稳
    const mute = ctx.createGain()
    mute.gain.value = 0
    proc.connect(mute)
    mute.connect(ctx.destination)
  }

  /** 结束录音并返回 WAV；没录到东西返回空 ArrayBuffer。 */
  finish(): ArrayBuffer {
    const rate = this.rate
    const chunks = this.chunks
    this.lastPeak = this.peak
    this.reset()
    let total = 0
    for (const c of chunks) total += c.length
    if (total === 0) return new ArrayBuffer(0)

    const merged = new Float32Array(total)
    let offset = 0
    for (const c of chunks) {
      merged.set(c, offset)
      offset += c.length
    }
    const pcm = resample(merged, rate, TARGET_RATE)
    return encodeWav(pcm, TARGET_RATE)
  }

  /** 上一次 finish() 的峰值（0..1）；几乎为 0 说明麦克风没出声音。 */
  lastPeak = 0

  /** 当前录音的采样率，排查设备降级用。 */
  sampleRate(): number {
    return this.rate
  }

  /** 设备描述，排查"录到静音"时直接显示给用户。 */
  deviceInfo(): string {
    return this.infoText
  }

  /** 取消：直接丢弃，不返回任何东西。 */
  cancel(): void {
    this.reset()
  }

  private reset(): void {
    this.stopped = true
    try {
      this.proc?.disconnect()
      this.source?.disconnect()
    } catch {
      // 节点已经断了
    }
    if (this.proc) this.proc.onaudioprocess = null
    this.proc = null
    this.source = null
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop()
    }
    this.stream = null
    if (this.ctx && this.ctx.state !== 'closed') void this.ctx.close().catch(() => undefined)
    this.ctx = null
    this.chunks = []
    this.wave = new Array(WAVE_BARS).fill(0)
    this.peak = 0
    this.stopped = false
  }
}

/** 线性插值重采样：语音识别对这点精度损失不敏感，省掉一整个依赖。 */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to || input.length === 0) return input
  const ratio = from / to
  const length = Math.max(1, Math.round(input.length / ratio))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    const pos = i * ratio
    const left = Math.floor(pos)
    const right = Math.min(input.length - 1, left + 1)
    const weight = pos - left
    out[i] = input[left] * (1 - weight) + input[right] * weight
  }
  return out
}

/** 44 字节头 + 16bit PCM。 */
function encodeWav(samples: Float32Array, rate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const writeText = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
  }

  writeText(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true) // PCM 头长度
  view.setUint16(20, 1, true) // 1 = PCM
  view.setUint16(22, 1, true) // 单声道
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true) // 每秒字节数
  view.setUint16(32, 2, true) // 每帧字节数
  view.setUint16(34, 16, true) // 位深
  writeText(36, 'data')
  view.setUint32(40, samples.length * 2, true)

  let offset = 44
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return buffer
}

/**
 * 识别结果过一遍替换词典。
 *
 * 长词优先、大小写不敏感、只替换完整匹配（英文按单词边界，中文没有边界就直接包含）。
 * 目的是把「noAPI」修成「new-api」，而不是把一句话改写成另一句话。
 */
export function applyDictionary(text: string, dict: Array<{ from: string; to: string }>): string {
  if (!text || dict.length === 0) return text
  const sorted = [...dict]
    .filter((d) => d.from.trim())
    .sort((a, b) => b.from.trim().length - a.from.trim().length)
  let out = text
  for (const item of sorted) {
    const from = item.from.trim()
    const to = item.to
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // 英文/数字前后不能紧挨字母，避免把 inside 里的 in 换掉
    const head = /^[A-Za-z0-9]/.test(from) ? '(?<![A-Za-z0-9])' : ''
    const tail = /[A-Za-z0-9]$/.test(from) ? '(?![A-Za-z0-9])' : ''
    try {
      out = out.replace(new RegExp(`${head}${escaped}${tail}`, 'gi'), to)
    } catch {
      // 正则写坏了就跳过这一条，别影响整句
    }
  }
  return out
}