# 任务

## 1. 主进程：转写接口

- [x] 1.1 `shared/ipc.ts` 增 `BrainTranscribe: 'brain:transcribe'` 与 `brainTranscribe(req)` 签名（`wav: ArrayBuffer`、`model?`）
- [x] 1.2 `main/brain.ts` 增 `brainTranscribe`：multipart 组包，字段 `file`（`audio.wav`）+ `model`
- [x] 1.3 端点取 `settings.agent.baseUrl` 换成 `/audio/transcriptions`，key 复用 `settings.agent.apiKey`
- [x] 1.4 错误分型：401/404 `model_not_found`/超时/网络，各给一句人话
- [x] 1.5 成功回 `{ text, model, ms }`；空文本回 `{ error: '没听清，再说一次' }`
- [x] 1.6 预处理不做：服务端只认 WAV，格式在渲染层保证

## 2. 设置：模型与词典

- [x] 2.1 `Settings.voice`: `{ model: string; dictionary: Array<{ from: string; to: string }> }`
- [x] 2.2 默认 `model = 'FunAudioLLM/SenseVoiceSmall'`，默认词典含 `noAPI→new-api`、`测篮→rpty`、`新API→new-api`
- [x] 2.3 设置面板新增「语音输入」区：模型下拉（SenseVoice / Qwen3-ASR）+ 词典行内编辑（增删改）
- [x] 2.4 词典匹配：按 `from` 长度降序、大小写不敏感、只替换整词边界处的命中

## 3. 渲染层：录音

- [x] 3.1 `voice.ts` 小模块：`start()` / `stop()` / `cancel()`，内部 `getUserMedia({ audio: true })`
- [x] 3.2 `AudioContext` 采样率随设备，`ScriptProcessor` 或 `AudioWorklet` 收集 PCM，线性重采样到 16k
- [x] 3.3 拼 44 字节 WAV 头，输出 `ArrayBuffer`
- [x] 3.4 60 秒定时器自动 `stop()`
- [x] 3.5 实时音量（RMS）与波形数据（每帧 128 点）回传给 UI
- [x] 3.6 录音期间组件卸载 / 侧栏收起 → 自动 `cancel()`，释放音轨

## 4. 渲染层：交互

- [x] 4.1 输入框 `onKeyDown`：`isComposing` 直接放行；`code === 'Space'` 时 `preventDefault()` 并起计时
- [x] 4.2 `keyup` 判定：<300ms 补一个空格；≥300ms 结束录音并转写
- [x] 4.3 只在本输入框聚焦时生效，终端 `textarea` 的 keydown 不挂同一个 handler
- [x] 4.4 麦克风按钮：点击开始、再点结束（与长按共用一套状态机）
- [x] 4.5 录音中 `Esc` 取消，不转写
- [x] 4.6 状态：`idle / listening / transcribing`，转写中忽略新的录音请求
- [x] 4.7 转写结果插入 `textarea` 当前选区，`setSelectionRange` 后焦点不丢

## 5. 界面

- [x] 5.1 输入框上方录音条：文案 + 音量条 + canvas 波形
- [x] 5.2 发送按钮在 `listening` 时变红并显示「正在听…」
- [x] 5.3 转写中显示「识别中…」，可点「停止」放弃等待
- [x] 5.4 失败提示复用现有 toast，不进对话流

## 6. 验收

> 6.2 卡了一轮的根因：`build/entitlements.mac.plist` 缺 `com.apple.security.device.audio-input`，hardened runtime 下 `getUserMedia` 拿到全零静音轨（不报错、不弹框）。补上权标后录音电平 mean -16.9 dB / max 0.0 dB，识别正常。今后改签名不要在 identity 上动，指定要求只由 bundle id + 证书决定。

- [x] 6.1 `pnpm typecheck`、`pnpm test`、`pnpm test:regression` 全绿
- [x] 6.2 真机：对着麦克风说「帮我看一下 docker 容器有没有起来」，文字落进输入框且不自动发送
- [ ] 6.3 中文输入法打拼音，空格不触发录音（代码已放行 isComposing，待人工验）
- [ ] 6.4 终端里按空格不触发录音（handler 只挂在侧栏输入框，待人工验）
- [ ] 6.5 设置里切到 Qwen3-ASR 再录一次，能正常返回（渠道里还没加这个模型名）
- [ ] 6.6 词典加一条 `xxx→yyy`，说 `xxx` 落成 `yyy`
- [ ] 6.7 断网/关 new-api 渠道，提示可读，不卡死
- [x] 6.8 构建安装到 `/Applications/rpty.app` 并保留窗口供实机验收