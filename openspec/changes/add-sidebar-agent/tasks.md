# 任务

顺序即依赖顺序。每个里程碑结束都能跑起来看一眼，不留"半成品等后面接"。

## M0 · 设计

- [x] `proposal.md`：能力边界、进程分层、IPC 契约、上下文与命令回填的安全边界
- [x] `tasks.md` 拆到可执行粒度
- [ ] 设计已推送（`ext_zhaojian03/side-agents`）

## M1 · 骨架：能对话（无上下文）

- [ ] `shared/ipc.ts`：5 条通道（`agent:chat` / `agent:cancel` / `agent:history` / `agent:chunk` / `agent:done`）+ 类型
      （`AgentChatOptions` / `AgentChunkPayload` / `AgentDonePayload` / `AgentMessage` / `AgentHistoryAction`）
- [ ] `shared/ipc.ts`：`AppSettings.agent` + `RptyBridge` 加 5 个方法
- [ ] `main/settings.ts`：`normalizeAgent()` + `DEFAULTS.agent` + 写盘带 `version: 1`，读旧文件逐字段兜底
- [ ] `main/settings.ts`：`agentKeyPresent()` 之类的判定（渲染层只要 `hasKey`，不要明文）
- [ ] `main/agent.ts`：`baseUrl` 归一化、`stream: true` 请求、SSE 逐行解析、`AbortController` 取消
- [ ] `main/agent.ts`：错误映射（401/403/404/429/超时/网络），一律中文文案
- [ ] `main/index.ts`：注册 IPC；`Map<requestId, AbortController>`，窗口关闭时全部 abort
- [ ] `preload/index.ts`：暴露 `agentChat` / `agentCancel` / `agentHistory` / `onAgentChunk` / `onAgentDone`
- [ ] `renderer/agent-panel.tsx`：标题行 + 消息流 + 输入框 + 「停止」+ 错误条
- [ ] `renderer/agent-panel.tsx`：流式增量按 `requestId` 追加到最后一条 assistant 消息
- [ ] `styles.css`：`.agent` / `.agent--collapsed` / `.agent__head` / `.agent__list` / `.agent__msg` / `.agent__composer`
- [ ] `App.tsx`：工作区渲染 `<AgentPanel />`，`⌘⇧A` 折叠切换；S1/S2 不渲染
- [ ] 设置面板加「智能体」分组：baseUrl / apiKey（留空 = 不修改）/ model / systemPrompt / contextLines
- [ ] `pnpm typecheck` 全绿（node + web 两个 tsconfig）
- [ ] 手动：填豆包 Ark 的 `https://ark.cn-beijing.volces.com/api/v3` + key + 模型 → 问一句 → 流式出字

## M2 · 上下文：看得见终端

- [ ] `renderer/src/lib/terminal-registry.ts`：`registerTerminal(leafId, term)` / `unregister` / `readTail(leafId, lines)`
- [ ] `terminal-pane.tsx`：`term.open()` 之后注册，`dispose` 之前注销
- [ ] `readTail`：取 `buffer.active` 最后 N 行、`translateToString(true)`、32KB 硬上限、去尾部空白
- [ ] `agent-panel.tsx`：「带上下文」开关（默认开）；请求前取当前 `leafId` 的 tail 并塞进 `prompt` 前置
- [ ] 上下文为空（新终端）时不额外发那句"以下是最近 N 行"，避免噪声
- [ ] 手动：终端里连续跑几条命令制造一屏输出 → 问「刚才那条报错是什么原因」

## M3 · 命令回填：建议卡

- [ ] 回复解析 ` ```bash|sh|zsh|shell ` 代码块（含未闭合的流式中间态不闪卡）
- [ ] 建议卡组件：「插入」= `write(leafId, cmd)` 不带换行；「插入并回车」= `cmd + '\r'`
- [ ] 只读模式 / 非自有终端：两个按钮禁用 + 一句原因（复用 `SessionMeta.owned` 与 `readOnly`）
- [ ] 插入成功给一条应用内 Toast「已插入到终端 N」，不发请求、不改标题
- [ ] 手动：点「插入」确认命令停在输入行、**没有执行**；再手敲回车才跑

## M4 · 历史与收尾

- [ ] `main/agent.ts`：`agent-sessions.json` 读写，路径走 `userDataDir()`（`settings.ts` 已导出）
- [ ] 上限：每会话 200 条 / 文件 2MB，超了丢最老；`clear` 只删当前会话
- [ ] `sessionKey = <scopeKey>|<sessionId>`，`scopeKey` 与 tab store 对齐（`mine` / `pair:<id>`）
- [ ] 切标签 = 切会话：`leafId` 变了就 `load` 另一条，不混上下文
- [ ] 重启客户端 → 同一条终端（同 `sessionId`）历史还在
- [ ] 空态 / 加载中 / 超时 / 401 / 404 五种界面自查
- [ ] 折叠态与宽度写回 settings，重启保持
- [ ] `pnpm build` 通过；（可选）`pnpm pack:mac` 自查打包后仍然可用

## M5 · 验收

- [ ] 两台机器各自装包**各自**填 key：确认 B 端看不到 A 的对话（查看 `agent-sessions.json` 各自独立）
- [ ] `server/relay.py` 与 `tests/test_relay.py` diff 为空；`python -m unittest discover -s tests` 仍全过
- [ ] `docs/35-architecture.md` 增补一节「侧边栏 Agent 是纯客户端功能」（§1.8 旁边），
      写明：不走 relay、上下文只读本机 xterm、key 只在主进程、历史落 `agent-sessions.json`
- [ ] 归档：实现并验收后 `git mv openspec/changes/add-sidebar-agent openspec/changes/archive/YYYY-MM-DD-add-sidebar-agent/`

## 明确不做（避免以后反复讨论）

- 工具调用 / 多轮自主执行 / 让模型直接敲回车
- 跨标签、跨机器共享上下文
- 把对话同步到另一端（这是"不经过服务器"的必然代价，不是缺陷）
- 云端托管 key（等于又造一个 relay）
