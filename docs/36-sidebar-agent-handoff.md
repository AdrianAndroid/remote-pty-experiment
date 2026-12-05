# 侧栏 Agent 交接文档

> 更新时间：2026-12-05 19:45 GMT+8  
> 适用分支：`ext_zhaojian03/side-agents`  
> HEAD：`0e70e45 docs(openspec): 立 add-sidebar-agent 变更单——右侧 Agent 侧栏，纯客户端`  
> 当前结论：侧栏 Agent 第一版已实现、已覆盖安装、已启动；自动化测试已补齐并全绿；**代码尚未提交、尚未推送**。

---

## 1. 一句话状态

rpty 桌面客户端新增了右侧 Agent 侧栏：一个终端 Tab = 终端 + 专属聊天。Agent 在本机读取当前 xterm 字符缓冲作为上下文，通过 OpenAI 兼容 API 流式回答，模型给出的 bash 代码块可以一键回填到当前终端输入行。模型请求、密钥、历史、上下文读取全部留在本地客户端；命令回填复用既有 `window.rpty.write()` → `session:write` → relay → 宿主 sidecar 链路；服务端和宿主 sidecar 零改动。

---

## 2. 当前仓库与安装状态

### 2.1 Git 状态

- 当前分支：`ext_zhaojian03/side-agents`
- HEAD 与 `origin/ext_zhaojian03/side-agents` 同在 `0e70e45`
- `main` / `origin/main` 在 `cf2adda`
- 所有实现、测试、文档改动都还在**工作区**，没有 commit、没有 push
- 工作区不是干净的：有 12 个已跟踪文件被修改，另有若干新增文件和构建残留

### 2.2 已跟踪文件改动

```text
apps/desktop/package.json
apps/desktop/src/main/index.ts
apps/desktop/src/main/settings.ts
apps/desktop/src/preload/index.ts
apps/desktop/src/renderer/src/App.tsx
apps/desktop/src/renderer/src/components/terminal-pane.tsx
apps/desktop/src/renderer/src/styles.css
apps/desktop/src/shared/ipc.ts
docs/35-architecture.md
openspec/changes/add-sidebar-agent/proposal.md
openspec/changes/add-sidebar-agent/tasks.md
package.json
```

重要：`package.json`（仓库根）当前被改成了接近 `apps/desktop/package.json` 的客户端清单，丢掉了原来的 `packageManager`、`engines` 和根级 `scripts`。**提交前必须复核**：要么恢复原根清单，要么确认这是有意调整并同步更新相关脚本。

### 2.3 新增文件

```text
apps/desktop/src/main/agent.ts
apps/desktop/src/renderer/src/components/agent-panel.tsx
apps/desktop/src/renderer/src/lib/terminal-registry.ts
apps/desktop/test/agent-contract.test.cjs
apps/desktop/test/agent.test.cjs
apps/desktop/test/terminal-registry.test.cjs
apps/desktop/scripts/build-asar-local.mjs
```

### 2.4 未跟踪目录 / 文件

```text
.workbuddy/
apps/desktop/.asar-stage/
apps/desktop/.asar-stage.old.1796466718061/
apps/desktop/.asar-stage.old.1796466970763/
apps/desktop/.asar-stage.old.1796470868774/
index.js
```

注意：

- `.workbuddy/` 包含项目记忆和本地私有配置，其中 `agent-api-config.local.md` 含三方服务密钥，**绝对不要提交到 Git**。
- `.asar-stage*` 和 `index.js` 是手工打包 / 早期测试留下的残留，提交前应清理或加入忽略规则。
- `apps/desktop/release/mac/app.asar` 与 `app.asar.unpacked` 是打包产物，按现有流程不一定入库，提交前也要确认忽略规则。

### 2.5 安装版状态

- 安装路径：`/Applications/rpty.app`
- 最新覆盖安装备份：`/Applications/rpty.app.backup.20261205-194336`
- 最新安装时间：2026-12-05 19:43 左右
- Apple Development 签名：`codesign --verify --deep --strict` 通过
- 已用 `open -a /Applications/rpty.app` 打开
- 进程检查：主进程 + 宿主 sidecar 两个进程均在运行
- `spctl` 可能仍显示 rejected：使用开发证书、未公证，本机双击可运行，这是预期现象

### 2.6 本机数据文件

```text
~/Library/Application Support/rpty-desktop/settings.json                 0600
~/Library/Application Support/rpty-desktop/agent-sessions.json          0600
~/Library/Application Support/rpty-desktop/agent-config.local.md        0600
```

- `settings.json`：应用设置，含 `agent.baseUrl/model/apiKey/systemPrompt/contextLines/width/collapsed`
- `agent-sessions.json`：本机 Agent 对话历史，按 `<可见域>|<sessionId>` 分桶
- `agent-config.local.md`：开发 / 安装时用于 seed 的私有配置模板，包含三方服务地址与凭据；换机器安装时需要单独放一份到 userData

---

## 3. 需求与硬边界

### 3.1 用户明确的产品决策

- 一个终端 Tab = 终端 + 专属 Agent 聊天，切 Tab 整套切换，不串台
- Agent 是有记忆的本机智能助手，负责回答、生成命令、模拟打字、读结果、形成闭环
- 上下文来自本机 xterm 的**字符缓冲**，不截屏、不读图片、不读剪贴板
- 命令回填是「模拟打字」，用户最后点一次；默认「插入」不带回车，「插入并回车」需要二次确认
- 允许在对方共享终端上代打字（MyFlicker 场景），但只读模式仍然禁用回填
- 密钥、对话历史、上下文读取都留在本地客户端
- 聊天记录按 relay 的 `sessionId` 持久化，与终端使用同一个 ID
- 上下文压缩不能用粗暴丢最老，要用大模型摘要 + 保留最近消息

### 3.2 不可突破的红线

- `server/relay.py`、`/ctl`、`/d` 数据面、`tests/test_relay.py`、宿主 sidecar `apps/desktop/src/agent/` **一行不改**
- 聊天 / 密钥 / 历史**不经过 relay**
- 命令回填**复用既有写入链路，服务端零改动**；不要说成整个功能都不经过服务器
- 不新增通用文件读写工具，不做自主多轮执行，不自动敲回车
- 不把对话同步到另一端；不跨标签共享上下文；不云端托管 key

验收口径：

```bash
git diff -- server/relay.py tests/test_relay.py apps/desktop/src/agent
# 输出必须为空

python -m unittest discover -s tests
# 59 项全过
```

---

## 4. 架构与数据流

### 4.1 进程分层

```text
┌──────────────────────┐        ┌──────────────────────────┐
│ Renderer（React）     │        │ Main（Electron 主进程）   │
│ - AgentPanel UI       │  IPC   │ - agent.ts               │
│ - xterm 字符读取      │ <----> │ - settings.ts            │
│ - window.rpty.write   │        │ - SSE / AbortController  │
└──────────┬───────────┘        │ - history / 压缩 / 上报   │
           │                    └─────────┬──────────────────┘
           │                              │ HTTPS
           │ 既有写入链路                  ├─> new-api（OpenAI 兼容）
           v                              ├─> Langfuse（结构 trace）
┌──────────────────────┐                  └─> OpenViking（提炼记忆）
│ relay / 宿主 sidecar  │
│ - session:write       │
│ - PTY                 │
└──────────────────────┘
```

### 4.2 聊天请求链路

1. 渲染层 `AgentPanel` 从 `terminal-registry.ts` 读取当前 `leafId` 的 xterm tail（最多 300 行默认、32KB 硬上限）。
2. 调用 `window.rpty.agentChat({ sessionKey, leafId, prompt, includeContext, context, contextLines })`。
3. preload 通过 `agent:chat` invoke 到主进程。
4. 主进程 `startChat()`：
   - 读取 `settings.agent` 和本地 seed 配置；
   - 归一化 `baseUrl` 到 `/chat/completions`；
   - 组装 `system + 历史 + 当前 user prompt + 终端上下文`；
   - 用 `fetch` + `AbortController` 调 OpenAI 兼容 API；
   - 逐行解析 SSE `data:` 分片，`[DONE]` 结束；
   - 把每个 delta 通过 `agent:chunk` 推给渲染层；
   - 结束后落盘历史，通过 `agent:done` 推结束事件。
5. 主进程把事件短名映射到完整通道：
   - `chunk` → `IpcChannel.AgentChunk`（`agent:chunk`）
   - `done` → `IpcChannel.AgentDone`（`agent:done`）

这个映射是关键坑：曾经主进程 emit 短名、渲染层订阅完整名，导致 Langfuse / 模型侧有记录但界面一直转圈。

### 4.3 命令回填链路

```text
AgentPanel 建议卡
  → window.rpty.write(leafId, cmd)         // 模拟键盘输入
  → ipcRenderer.send('session:write', ...) // 既有链路
  → relay.write()
  → dataWs
  → 宿主 sidecar
  → PTY
```

- 默认「插入」只发送命令文本，不带 `\r`
- 「插入并回车」发送 `cmd + '\r'`，但必须先点二次确认
- `readOnly` 时按钮禁用并显示原因
- `owned=false`（对方共享终端）允许代打字，但界面提示「这条终端跑在对方机器上」
- 主进程既有只读拦截继续生效；Agent 侧栏没有新增写入通道

### 4.4 外部服务分工

| 服务 | 用途 | 数据边界 |
| --- | --- | --- |
| new-api | OpenAI 兼容模型调用，SSE 流式回答 | key 与请求在主进程；渲染层只见 `hasKey` |
| Langfuse | 编排 trace：`rpty.sidebar.chat` | 只放结构摘要 input/output，不含 prompt / completion 原文 |
| OpenViking | 长期记忆检索与写入 | 只写提炼后的摘要，不写原始对话 |

当前使用的 new-api base URL 形如 `https://newapi.zhaojian.xin/v1`，model 为 `ark-code-latest`。**具体 key 不记录在本文档，也不应进入 Git。**

Langfuse 的 `Input null / Output undefined` 问题已修：trace-create body 现在带结构化的 `input`（`source/sessionKey/model`）和 `output`（`status/durationMs/chars/usage`）。不需要 OpenAI SDK；直接 ingestion API 就能填这些字段。旧 trace 不会回填，只有新请求产生的 trace 会显示非空 Preview。

---

## 5. 已实现功能清单

### 5.1 UI 与交互

- 右侧可折叠、可拖拽宽度的 Agent 侧栏（280–520px，默认 340px）
- 标题行显示模型名，提供「清空」「折叠」按钮
- 消息流含用户 / 助手气泡、流式光标、轻量 markdown（行内 code、粗体）
- 完整闭合的 bash/sh/zsh/shell 代码块渲染为建议卡；流式中间态保持文本，不闪卡
- 建议卡按钮：「插入」「插入并回车」；后者二次确认
- 输入框：Enter 发送、Shift+Enter 换行；请求中变「停止」
- 「带上下文」开关，默认开
- 错误条、空态提示、只读提示、对方共享终端提示
- `⌘⇧A` 折叠 / 展开；宽度与折叠态写回 settings

### 5.2 上下文与模型

- 当前 xterm tail：`translateToString(true)`，去尾部空白，32KB 硬上限
- 终端上下文作为 user message 前置只读材料，不当作指令
- OpenAI 兼容 `/chat/completions`，`stream: true`
- SSE 分片解析，非法 JSON 忽略，`[DONE]` 收尾
- 401/403/404/429/5xx 中文错误映射
- `cancelChat(requestId)` 中止单条请求
- 退出应用时 `cancelAll()` 取消所有在途请求

### 5.3 历史与记忆

- `agent-sessions.json` 0600，按 `<可见域>|<sessionId>` 分桶
- `mine` / `pair:<id>` 两种可见域，切标签切会话，清空只清当前会话
- 超过 200 条或 2MB 时触发压缩：老消息交给模型摘要，保留最近 60 条原文
- 坏 JSON 降级为空历史，不让侧栏崩溃
- 用户说「记住 / 记一下 / remember」时，把回答交给模型提炼后写入 OpenViking
- 会话开始时从 OpenViking 检索相关记忆，命中分数 >= 0.5 的内容注入 system

---

## 6. IPC 契约

新增 6 条通道：

```text
agent:info      render → main  invoke    读取配置（不含 apiKey 明文，只回 hasKey）
agent:chat      render → main  invoke    发起一轮请求，立刻返回 requestId
agent:cancel    render → main  invoke    按 requestId 取消
agent:history   render → main  invoke    load / save / clear
agent:chunk     main  → render 事件       { requestId, delta }
agent:done      main  → render 事件       { requestId, ok, code?, message? }
```

类型定义在 `apps/desktop/src/shared/ipc.ts`：

- `AgentChatOptions`
- `AgentChunkPayload`
- `AgentDonePayload`
- `AgentMessage`
- `AgentHistoryAction`
- `AgentInfo`
- `AgentSettings`
- `AppSettings.agent`

`preload/index.ts` 暴露：

```text
agentInfo / agentChat / agentCancel / agentHistory
onAgentChunk / onAgentDone
```

渲染层拿不到 `apiKey` 明文；设置面板回传空字符串表示「不修改」。

---

## 7. 自动化测试

### 7.1 测试文件

```text
apps/desktop/test/profile.test.mjs             原有 profile 测试
apps/desktop/test/agent-contract.test.cjs      IPC / preload / 会话 key / 回填链路静态契约
apps/desktop/test/terminal-registry.test.cjs   xterm tail 纯逻辑
apps/desktop/test/agent.test.cjs               主进程 agent.ts 完整行为
```

`apps/desktop/package.json` 增加：

```text
test       = test:profile && test:agent
test:agent = 编译指定 TS 到 .tmp/agent-test，再跑 node --test
```

### 7.2 测试原则

- 不打真实模型、Langfuse、OpenViking，全部用假 `fetch`
- 每个用例用临时 `userData` 和临时 cwd，避免读到开发者本机真实密钥配置
- 服务端、协议、宿主 sidecar 不参与
- 静态契约测试专门防止「编译能过、运行时永远等」的跨层通道错误

### 7.3 覆盖矩阵

| 层 | 覆盖内容 |
| --- | --- |
| 契约 | 6 通道唯一；main handler 注册；chunk/done 映射；preload bridge；AgentInfo 不泄密；sessionKey 绑定；回填走 `window.rpty.write` |
| 配置 | agent 局部 patch；apiKey 空串不覆盖；代理字段保留；数值裁剪；0600；seed 不覆盖用户设置 |
| 历史 | load/save/clear；会话隔离；坏文件恢复；0600；单会话硬上限 |
| SSE | URL 归一化；`stream: true`；分片拼接；非法 JSON 忽略；`[DONE]`；上下文注入；历史落盘 |
| 错误 | 401/403/404/429/5xx 映射；`cancelChat` → `cancelled` |
| 压缩 | 220 条 → 保留 60 条 + 摘要写回 |
| 外部服务 | OpenViking 检索注入；「记住」只写提炼结果；Langfuse input/output 非空且不含原文 |
| 终端上下文 | 最后 N 行；32KB 上限；旧实例卸载不误删新实例 |
| 竞态 | 首块早于 requestId 到达时不被 `.then` 清空 |

### 7.4 最近一次全量验证结果

```text
pnpm -C apps/desktop test
  profile.test OK
  Agent tests: 21 passed, 0 failed

pnpm -C apps/desktop typecheck
  通过

pnpm -C apps/desktop build
  通过

python -m unittest discover -s tests
  Ran 59 tests
  OK

git diff -- server/relay.py tests/test_relay.py apps/desktop/src/agent
  输出为空
```

---

## 8. 已发现并修复的问题

| 问题 | 根因 | 修复 |
| --- | --- | --- |
| 界面一直等待，Langfuse / 模型侧有记录 | 主进程 emit `chunk` / `done`，渲染层订阅 `agent:chunk` / `agent:done` | `main/index.ts` 显式映射通道；加静态契约测试 |
| 首块偶尔丢失，界面转圈但没字 | `agentChat().then()` 里再次 `setPending('')`，吞掉早到的 SSE 首块 | 发请求前清空；成功路径不再清空；加回归测试 |
| 上下文压缩是死代码 | 追加消息时先 `slice(-200)`，永远不触发压缩 | 不在追加时截断，交给 `compactIfNeeded()` |
| 打包后 seed 找不到本地配置 | cwd 不再是仓库，`findLocalConfig()` 找不到 `.workbuddy` | 把私有配置复制到 userData；测试用临时 cwd 隔离 |
| Langfuse Preview 显示 `null / undefined` | trace-create body 只有 metadata，没有 `input` / `output` | 增加结构化 input/output 摘要，不放 prompt / completion 原文 |
| electron-builder 卡在 packaging | 当前环境 node_modules 中 Electron 是 stub，builder 等解包 / 下载 | 新增 `scripts/build-asar-local.mjs`，复用已安装 app 框架，只替换 asar |

---

## 9. 打包、签名、安装记录

### 9.1 为什么手工打 asar

`pnpm -C apps/desktop pack:mac` 在当前环境会卡住。可用流程是：

```bash
pnpm -C apps/desktop build
env -u NODE_OPTIONS node apps/desktop/scripts/build-asar-local.mjs
```

脚本会生成：

```text
apps/desktop/release/mac/app.asar
apps/desktop/release/mac/app.asar.unpacked
```

然后复用当前安装包的 Electron 框架：

1. 复制 `/Applications/rpty.app` 到临时 `.app` 目录
2. 替换 `Contents/Resources/app.asar`
3. 替换 `Contents/Resources/app.asar.unpacked`
4. 用 `apps/desktop/scripts/sign-mac.mjs` 签名
5. `codesign --verify --deep --strict` 验证
6. 备份旧 `/Applications/rpty.app`
7. 新 app 移到 `/Applications/rpty.app`
8. `open -a /Applications/rpty.app`

### 9.2 本次安装

- 最新 asar：18.1 MB
- 签名身份：Apple Development: Jian Zhao
- `codesign --verify --deep --strict`：通过
- 备份：`/Applications/rpty.app.backup.20261205-194336`
- 已覆盖安装并打开
- 主进程和宿主 sidecar 均在运行

---

## 10. 已知限制与待决问题

### 10.1 还未人工确认

- 两台机器各自装包、各自填 key，确认 B 端看不到 A 的对话
- 现有终端链路回归：键盘输入、配对、只读、重连、画面刷新是否与改动前一致
- 最新安装版发一条新消息，确认 Langfuse 新 trace 的 Input / Output 非空
- 建议卡「插入」与「插入并回车」在真实终端里的体验

### 10.2 配对语义待确认

用户明确说过：

> 解除配对关系是永存的，退出后解除当前关系但关系保存；下次再配对拿历史。

当前实现使用 relay 返回的 `pairId` 作为历史 key 的一部分：

```text
pair:<pairId>|<sessionId>
```

但服务端主动 unpair 会让 pair id 作废，下一次重新配对可能拿不到旧 `pairId`，因此旧聊天历史不会自动接回。要满足「退出解除但关系永久保存，下次再配对拿历史」的语义，需要重新定义历史 scope（例如用对方 client id / 双端身份的稳定组合），并且要确认是否允许在不改服务端的前提下做到。**这项还没有实现，也没有在当前测试中覆盖。**

### 10.3 第一版明确不做

- Function calling / 通用工具调用
- 多轮自主 agent 循环
- 自动敲回车
- 跨标签 / 跨机器共享上下文
- 对话同步到另一端
- 云端托管 key

### 10.4 工程债

- 根目录 `package.json` 改动需要复核，可能误覆盖了原根脚本
- `.workbuddy/`、`.asar-stage*` 和 `index.js` 需要在提交前处理
- `openspec/changes/add-sidebar-agent/` 尚未归档到 archive
- 测试目前是客户端本地测试，尚未接入 CI
- Langfuse 的 `usage` 只作为元数据上报，不做 token 计费统计

---

## 11. 接手后建议顺序

1. **先复核工作区**
   - `git status --short`
   - 检查根 `package.json` 是否应恢复
   - 清理或忽略 `.asar-stage*` / `index.js`
   - 确认 `.workbuddy/agent-api-config.local.md` 不会进 Git

2. **跑一遍回归**
   - `pnpm -C apps/desktop test`
   - `pnpm -C apps/desktop typecheck`
   - `pnpm -C apps/desktop build`
   - `python -m unittest discover -s tests`

3. **做三项人工 smoke**
   - 发 `hello`，确认流式出字
   - 让模型给一条 bash 命令，点「插入」确认停在输入行
   - 新发一条消息，确认 Langfuse 新 trace 有 Input / Output

4. **决定配对历史语义**
   - 按当前 `pairId` key 接受限制，或
   - 设计稳定 peer scope，并在不改服务端的前提下重做历史分桶

5. **提交与推送**
   - 分清楚产品代码、测试、文档、打包脚本
   - 不要把密钥文件或构建残留提交
   - 提交后再按团队规范归档 openspec change

---

## 12. 常用命令速查

```bash
# 分支与状态
git -C /Users/zhaojian/code/rpty branch --show-current
git -C /Users/zhaojian/code/rpty status --short

# 客户端测试
pnpm -C /Users/zhaojian/code/rpty/apps/desktop test
pnpm -C /Users/zhaojian/code/rpty/apps/desktop typecheck
pnpm -C /Users/zhaojian/code/rpty/apps/desktop build

# 服务端测试
python -m unittest discover -s /Users/zhaojian/code/rpty/tests

# 服务端零改动验收
git -C /Users/zhaojian/code/rpty diff -- server/relay.py tests/test_relay.py apps/desktop/src/agent

# 手工打包
env -u NODE_OPTIONS node /Users/zhaojian/code/rpty/apps/desktop/scripts/build-asar-local.mjs

# 签名（需在 apps/desktop 目录下，脚本按相对路径找 entitlements）
cd /Users/zhaojian/code/rpty/apps/desktop
node scripts/sign-mac.mjs <path-to-staged.app>

# 验证签名
codesign --verify --deep --strict <path-to.app>

# 打开安装版
open -a /Applications/rpty.app
```

---

## 13. 敏感信息提醒

- 本文档**不记录**任何 API key、token、密钥值
- `.workbuddy/agent-api-config.local.md` 含三方服务凭据，权限 0600，禁止提交
- `~/Library/Application Support/rpty-desktop/settings.json` 和 `agent-sessions.json` 均为 0600
- 渲染层只能拿到 `hasKey: boolean`，任何 key 明文都不应进入 UI、日志、测试快照或文档
- Langfuse 不接收 prompt / completion 原文；OpenViking 只接收提炼记忆；原始对话只留本机
