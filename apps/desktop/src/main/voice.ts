/**
 * 语音输入：把渲染层录好的 WAV 送到 new-api 转成文字。
 *
 * 为什么放主进程：
 * 1. API key 只在主进程（渲染层只拿到「有没有 key」）；
 * 2. 录音本身在渲染层（要页面里的 getUserMedia），但音频只走一次 IPC，不落盘。
 *
 * 端点固定是 OpenAI 兼容的 /audio/transcriptions，模型默认硅基流动的
 * FunAudioLLM/SenseVoiceSmall（免费），设置里可切 Qwen/Qwen3-ASR-1.7B。
 */

import type { VoiceTranscribeRequest, VoiceTranscribeResult } from '../shared/ipc'
import { loadSettings } from './settings'

/** 转写接口给 30 秒就很宽了：几秒的音频正常 1-2 秒返回。 */
const TIMEOUT_MS = 30000

function endpointOf(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  // 设置里填到 /v1 为止，这里只补后面的路径
  return `${base}/audio/transcriptions`
}

function humanError(status: number, body: string): string {
  if (status === 401 || status === 403) return '转写接口鉴权失败，检查设置里的 apiKey'
  if (status === 404 || /model_not_found/i.test(body)) {
    return '这个模型在网关上没配渠道，先去 new-api 后台加一条语音渠道'
  }
  if (status === 413) return '录音太长了，控制在 60 秒以内'
  if (status === 429) return '转写被限流了，等几秒再说'
  if (status >= 500) return `转写服务暂时不可用（${status}）`
  const text = body.trim().slice(0, 160)
  return text || `转写接口返回 ${status}`
}

export async function voiceTranscribe(req: VoiceTranscribeRequest): Promise<VoiceTranscribeResult> {
  const settings = loadSettings()
  const baseUrl = settings.agent.baseUrl
  const key = settings.agent.apiKey
  if (!baseUrl || !key) return { error: '先在设置里填 baseUrl 和 apiKey' }

  const bytes = req.wav instanceof ArrayBuffer ? req.wav : new ArrayBuffer(0)
  if (bytes.byteLength < 1024) return { error: '没录到声音，按住空格多说一会儿' }

  const model = (req.model || '').trim() || settings.voice.model
  const started = Date.now()

  const form = new FormData()
  // WAV 是自包含头部的格式，服务端不需要额外参数
  form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'voice.wav')
  form.append('model', model)

  try {
    const res = await fetch(endpointOf(baseUrl), {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
    const raw = await res.text().catch(() => '')
    if (!res.ok) {
      return { error: humanError(res.status, raw), model, ms: Date.now() - started }
    }
    let text = ''
    try {
      const json = JSON.parse(raw) as { text?: string }
      text = (json.text || '').trim()
    } catch {
      return { error: '转写接口返回了不识别的内容', model, ms: Date.now() - started }
    }
    // 按约定：没识别出内容就丢弃这段音频，不重试、不留档
    if (!text) return { error: '没听清，再说一次', model, ms: Date.now() - started }
    return { text, model, ms: Date.now() - started }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    const timeout = /abort|timeout/i.test(msg)
    return {
      error: timeout ? '转写超时了，检查网络或网关' : `转写失败：${msg}`,
      model,
      ms: Date.now() - started
    }
  }
}