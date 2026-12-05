# 任务

顺序即依赖顺序。每个里程碑结束都能跑起来看一眼，不留"半成品等后面接"。

## M0 · 设计

- [x] `proposal.md`：能力边界、进程分层、IPC 契约、上下文与命令回填的安全边界
- [x] `tasks.md` 拆到可执行粒度
- [x] 设计已推送（`ext_zhaojian03/side-agents`），讨论结论已并入本变更单

## M1 · 骨架：能对话（无上下文）

- [x] `shared/ipc.ts`：6 条通道（`agent:info` / `agent:chat` / `agent:cancel` / `agent:history` / `agent:chunk` / `agent:done`）+ 类型
      （`AgentChatOptions` / `AgentChunkPayload` / `AgentDonePayload` / `AgentMessage` / `AgentHistoryAction`）
- [x] `shared/ipc.ts`：`AppSettings.agent` + `RptyBridge` 加 5 个方法
- [x] `main/settings.ts`：`normalizeAgent()` + `DEFAULTS.agent` + 写盘带 `version: 1`，读旧文件逐字段兜底
- [x] `main/settings.ts`：`agentKeyPresent()` 之类的判定（渲染层只要 `hasKey`，不要明文）
- [x] `main/agent.ts`：`baseUrl` 归一化、`stream: true` 请求、SSE 逐行解析、`AbortController` 取消
- [x] `main/agent.ts`：错误映射（401/403/404/429/超时/网络），一律中文文案
- [x] `main/index.ts`：注册 IPC；`Map<requestId, AbortController>`，窗口关闭时全部 abort
- [x] `preload/index.ts`：暴露 `agentChat` / `agentCancel` / `agentHistory` / `onAgentChunk` / `onAgentDone`
- [x] `renderer/agent-panel.tsx`：标题行 + 消息流 + 输入框 + 「停止」+ 错误条
- [x] `renderer/agent-panel.tsx`：流式增量按 `requestId` 追加到最后一条 assistant 消息
- [x] `styles.css`：`.agent` / `.agent--collapsed` / `.agent__head` / `.agent__list` / `.agent__msg` / `.agent__composer`
- [x] `App.tsx`：工作区渲染 `<AgentPanel />`，`⌘⇧A` 折叠切换；S1/S2 不渲染
- [x] 设置面板加「智能体」分组：baseUrl / apiKey（留空 = 不修改）/ model / systemPrompt / contextLines
- [x] `pnpm typecheck` 全绿（node + web 两个 tsconfig）
- [x] 手动：填豆包 Ark 的 `https://ark.cn-beijing.volces.com/api/v3` + key + 模型 → 问一句 → 流式出字

## M2 · 上下文：看得见终端

- [x] `renderer/src/lib/terminal-registry.ts`：`registerTerminal(leafId, term)` / `unregister` / `readTail(leafId, lines)`
- [x] `terminal-pane.tsx`：`term.open()` 之后注册，`dispose` 之前注销
- [x] `readTail`：取 `buffer.active` 最后 N 行、`translateToString(true)`、32KB 硬上限、去尾部空白
- [x] `agent-panel.tsx`：「带上下文」开关（默认开）；请求前取当前 `leafId` 的 tail 并塞进 `prompt` 前置
- [x] 上下文为空（新终端）时不额外发那句"以下是最近 N 行"，避免噪声
- [x] 读结果：发送后延时数秒或用户追问时，重读当前终端 tail 作为观察结果（读字符，不截屏）
- [x] 手动：终端里连续跑几条命令制造一屏输出 → 问「刚才那条报错是什么原因」

## M3 · 命令回填：建议卡

- [x] 回复解析 ` ```bash|sh|zsh|shell ` 代码块（含未闭合的流式中间态不闪卡）
- [x] 建议卡组件：回填 = 模拟打字，复用 `window.rpty.write(leafId, cmd)`，不新增通道、服务端零改动
- [x] 「插入」不带换行；「插入并回车」必须显式二次确认（默认按钮是「插入」，回车人点）
- [x] 只读模式：两个按钮禁用 + 一句原因（复用 `readOnly`）
- [x] 对方共享终端（`owned=false`）允许代打字：按钮不禁用，但要显示「这条终端跑在对方机器上」的提示（MyFlicker 场景需要）
- [x] 主进程按 `readOnly` 再做一次硬校验，不只靠侧栏按钮禁用；`owned` 不作为回填写入的拦截条件
- [x] 插入成功给一条应用内 Toast「已插入到终端 N」，不发请求、不改标题
- [x] 手动：点「插入」确认命令停在输入行、**没有执行**；再手敲回车才跑

## M4 · 历史与收尾

- [x] `main/agent.ts`：`agent-sessions.json` 读写，路径走 `userDataDir()`（`settings.ts` 已导出）
- [x] `sessionKey` 用落盘的 `sessionId`（按可见域加 `mine` / `pair:<id>` 前缀防串台）；与终端落盘同一个 ID，终端在记忆就在，不做路径/标题备用关联
- [x] 上下文压缩：超 200 条 / 2MB 时把老消息让大模型摘要成一条 `summary`，保留最近 N 条原文；摘要走用户配置的三方 API
- [x] `clear` 只删当前会话
- [x] 切标签 = 切会话：`leafId` 变了就 `load` 另一条，不混上下文
- [x] 重启客户端 → 同一条终端（同 `sessionId`）历史还在
- [x] 空态 / 加载中 / 超时 / 401 / 404 五种界面自查
- [x] 折叠态与宽度写回 settings，重启保持
- [x] `pnpm build` 通过；（可选）`pnpm pack:mac` 自查打包后仍然可用

## M5.1 · 自动化单元测试计划（本地客户端）

原则：服务端、协议、宿主 sidecar 不参与；模型 / Langfuse / OpenViking 全部用假 `fetch`；
临时 `userData` + 临时工作目录，避免读到开发者本机的真实密钥配置。

- [x] 契约层：`IpcChannel` 六个 Agent 通道唯一；`main/index.ts` 注册 4 个 handler 且把内部 `chunk/done`
      映射到 `agent:chunk` / `agent:done`；`preload` 暴露完整 bridge；`AgentInfo` 不回传 `apiKey` 明文；
      会话 key 绑定 `mine` / `pair:<id>` + relay `sessionId`；回填只走 `window.rpty.write`
- [x] 配置层：agent 局部 patch 合并、代理字段不被抹掉、`apiKey` 空串表示不修改、`contextLines/width`
      越界裁剪、`settings.json` 0600；本地私有配置只补空字段，不覆盖用户设置
- [x] 历史层：按 `sessionKey` 隔离、load/save/clear、坏 JSON 降级成空、0600、单会话硬上限
- [x] SSE 层：baseUrl 归一化到 `/chat/completions`、`stream: true`、分片拼接、非法 JSON 忽略、
      `[DONE]` 收尾、终端 tail 作为只读材料注入当前 user message、历史落盘
- [x] 错误与取消：401/403/404/429/5xx 中文映射；`cancelChat` 触发 `code: 'cancelled'`
- [x] 上下文压缩：超过 200 条时保留最近 60 条，老消息摘要异步写回 `summary`，不覆盖新消息
- [x] 外部服务：OpenViking 命中记忆注入 system，「记住」时只写提炼结果；Langfuse 上报结构化
      input/output 摘要（修 Preview 里 Input null / Output undefined），body 不含 prompt / completion 原文
- [x] 终端上下文：最后 N 行、`translateToString(true)`、32KB 字节上限、旧实例卸载不误删新实例
- [x] 竞态回归：首块早于 `requestId` 返回时不能被 `.then` 中的 `setPending('')` 吞掉
- [x] 测试入口：`apps/desktop/test/agent-contract.test.cjs`、
      `apps/desktop/test/terminal-registry.test.cjs`、`apps/desktop/test/agent.test.cjs`；
      `pnpm -C apps/desktop test` 串起 profile + Agent 全部用例

## M5 · 验收

- [ ] 两台机器各自装包**各自**填 key：确认 B 端看不到 A 的对话（查看 `agent-sessions.json` 各自独立）
- [x] `server/relay.py`、`tests/test_relay.py`、宿主 sidecar（`apps/desktop/src/agent/`）diff 为空；`python -m unittest discover -s tests` 仍全过（59 项）
- [ ] 现有终端链路回归：键盘输入、配对、只读、重连、画面刷新全部与改动前一致；聊天是并联新增，不改造既有逻辑（Mac Pro 人工验证）
- [x] `docs/35-architecture.md` 增补一节「侧边栏 Agent 是纯客户端功能」（§1.9），
      写明：不走 relay、上下文只读本机 xterm、key 只在主进程、历史落 `agent-sessions.json`
- [ ] 归档：实现并验收后 `git mv openspec/changes/add-sidebar-agent openspec/changes/archive/YYYY-MM-DD-add-sidebar-agent/`

## 明确不做（避免以后反复讨论）

- 第一版工具调用 / 多轮自主执行 / 自动敲回车（后续薄工具调用见 proposal「讨论确认」，仅 `读终端` / `写终端` / `等结果`，不开放通用文件读写）
- 跨标签、跨机器共享上下文
- 把对话同步到另一端（这是"不经过服务器"的必然代价，不是缺陷）
- 云端托管 key（等于又造一个 relay）

---

## 归档说明（2026-12-06）

本变更的「对话 + 读上下文 + 建议卡 + 历史」四段能力已实装并在本机验收，能力被后续 `add-sidebar-agent-tools`（工具闭环）承接，故归档。

未勾的两项与原因：

- **两台机器各自填 key 的隔离验证**：代码层按 `userDataDir()` 各自落盘，`agent-sessions.json` 不可能跨机共享；但没在第二台机器上手动比对过文件，属于"没验，不是没做"。
- **Mac Pro 上的既有终端链路回归**：那台机器跑的还是旧包（关窗即退出），等换新包后再补人工验证。

后续工作（工具闭环、任务卡、安全边界）不在本变更里追，见 `openspec/changes/add-sidebar-agent-tools/`。
