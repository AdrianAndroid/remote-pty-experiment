# 侧栏 Agent 需求级回测报告

> 生成时间：2026-12-05 20:20 GMT+8
> 分支：`ext_zhaojian03/side-agents`（HEAD `0e70e45`）
> 被测实现：工作区当前代码（未提交）
> 测试入口：`apps/desktop/test/agent-regression.test.cjs`
> 跑法：`pnpm -C apps/desktop test:regression`

## 1. 结论

按 `openspec/changes/add-sidebar-agent/proposal.md` 逐条验收，共 **40 个用例**。

- 首轮：**30 过 / 10 败**，失败项均为「需求写了、代码没做到」。
- 修复后复验：**40 过 / 0 败**；原有 21 项客户端测试、59 项服务端测试、typecheck、build 全部通过。
- 已重新打包覆盖安装到 `/Applications/rpty.app` 并启动（备份 `rpty.app.backup.20261205-195956`）。

## 1.1 修复记录

| 缺陷 | 修法 |
| --- | --- |
| 并发标签互相覆盖历史 | 写盘前重读 `agent-sessions.json`，只改当前 `sessionKey` |
| `settings:get` 泄露 apiKey | handler 返回前把 `agent.apiKey` 抹成空串，界面只认 `agent:info` 的 `hasKey` |
| 无 60s 超时 | `CHAT_TIMEOUT_MS = 60_000`，超时 abort 并回 `code: 'timeout'`，与用户取消区分 |
| 摘要失败丢老消息 | 改为「摘要成功后再裁剪」；失败原样保留，下次重试 |
| 文件无 2MB 上限 | `writeHistory` 前 `enforceFileCap()`：按 updatedAt 丢最老会话，单会话再从最老消息丢 |
| 拖拽保存旧宽度 | `startResize` 用 `latest` 跟住最新宽度，`pointerup` 落盘 `latest` |
| SSE 尾行丢失 | 流结束后 flush `buffer` 余量 |
| `[DONE]` 不终止 | 命中 `[DONE]` 立即跳出读取循环 |
| 忽略 `includeContext` | `includeContext === false` 时强制空上下文 |
| 空会话落盘 | `save` 空数组时删除该 key |

`AgentChatOptions` 同步补了 `context?: string`，去掉主进程里的类型强转。

## 2. 用例矩阵

| # | 用例 | 结果 |
| --- | --- | --- |
| 1 | 未配置时直接拒绝，不发任何网络请求 | ✅ |
| 2 | 缺 baseUrl / 缺 key / 缺 model 任意一项都拒绝 | ✅ |
| 3 | 设置未填时回落到本地私有配置 | ✅ |
| 4 | baseUrl 归一化（尾斜杠 / 已含路径 / 空格） | ✅ |
| 5 | 请求头 Bearer、`stream:true`、model | ✅ |
| 6 | 上下文只进当前 user 消息，落盘只存用户原话 | ✅ |
| 7 | `includeContext=false` 必须是纯聊天 | ✅（首轮失败，已修） |
| 8 | SSE 跨 chunk 半行、CRLF、空行 | ✅ |
| 9 | 流结束前最后一行无换行不能吞字 | ✅（首轮失败，已修） |
| 10 | `[DONE]` 之后的数据必须丢弃 | ✅（首轮失败，已修） |
| 11 | 每轮 requestId 唯一，done 只发一次 | ✅ |
| 12 | 403 / 500 / 网络错误文案 | ✅ |
| 13 | 取消只影响目标请求 | ✅ |
| 14 | 60s 无结束即超时 | ✅（首轮失败，已修） |
| 15 | 历史按会话隔离，重启后仍在 | ✅ |
| 16 | clear 只清当前会话 | ✅ |
| 17 | 空会话不落盘 | ✅（首轮失败，已修） |
| 18 | 文件总量 2MB 上限 | ✅（首轮失败，已修） |
| 19 | 并发两个标签聊天不互相覆盖 | ✅（首轮失败，已修） |
| 20 | 超 200 条压摘要 + 保留 60 条 + 摘要注入 | ✅ |
| 21 | 摘要失败不静默丢老消息 | ✅（首轮失败，已修） |
| 22 | OpenViking 0.5 分阈值 | ✅ |
| 23 | Langfuse 错误态上报且不含原文 | ✅ |
| 24 | settings 版本号、0600、apiKey 空串不覆盖 | ✅ |
| 25 | `settings:get` 不给渲染层 apiKey | ✅（首轮失败，已修） |
| 26 | 回填复用 `window.rpty.write`，默认不带 `\r` | ✅ |
| 27 | 只读模式不出回填按钮 | ✅ |
| 28 | 对方共享终端可代打字 + 提示 | ✅ |
| 29 | Enter 发送 / Shift+Enter 换行 / 无 key 禁用 | ✅ |
| 30 | 带上下文默认开，contextLines=0 关闭 | ✅ |
| 31 | ⌘⇧A、菜单项、折叠态持久化 | ✅ |
| 32 | 拖拽结束保存最新宽度 | ✅（首轮失败，已修） |
| 33 | 仅在工区渲染侧栏 | ✅ |
| 34 | 切标签清空在途状态并重载历史 | ✅ |
| 35 | 未闭合代码块不闪卡 | ✅ |
| 36 | 多块 / 大小写 / 非 shell 语言 | ✅ |
| 37 | 空回复不产生空卡 | ✅ |
| 38 | tail 行数边界（0、负数、800 上限） | ✅ |
| 39 | tail 32KB 上限且保留最新 | ✅ |
| 40 | relay / sidecar 零 diff、无服务端通道 | ✅ |

## 3. 缺陷明细（首轮发现，已全部修复）

> 下表记录修复前的现象与根因，修法见 §1.1。复验 40/40 通过。

| 优先级 | 缺陷 | 根因（文件:行） | 建议修法 |
| --- | --- | --- | --- |
| P0 | 两个标签并发聊天，后完成的一轮整体覆盖另一会话历史 | `main/agent.ts` `startChat` 在请求开始时 `readHistory()`，结束时拿这份快照 `writeHistory(file)` | 写盘前重读文件，只合并当前 `sessionKey`；或把历史写操作串行化 |
| P0 | `settings:get` 直接返回 `loadSettings()`，apiKey 明文进入渲染进程 | `main/index.ts:435` | 返回前把 `agent.apiKey` 置空（渲染层只需 `hasKey`），或给渲染层单独开脱敏读取 |
| P0 | 没有 60s 超时，模型挂住会一直转圈 | `main/agent.ts` `startChat` 只挂了 AbortController，没有定时器 | 60s 定时 abort，并用标记区分「超时」与「用户取消」，超时文案单独给 |
| P1 | 摘要失败时老消息已被裁掉，历史永久丢失 | `main/agent.ts:265` 先 `slice` + 落盘，再异步等摘要 | 摘要成功后再裁剪；失败则保留原文并在下次重试 |
| P1 | `agent-sessions.json` 无文件级 2MB 治理，多会话可无限增长 | `main/agent.ts` `compactIfNeeded` 只看单会话消息字节 | 写盘后按 `updatedAt` 从最老会话开始收缩，直到文件 ≤ 2MB |
| P1 | 拖拽调宽后保存的是按下时的旧宽度，重启回弹 | `agent-panel.tsx` `startResize.up` 里 `persistView(width, collapsed)` 取闭包旧值 | 用 ref 跟踪最新宽度，或在 `pointerup` 用 `next` |
| P2 | SSE 最后一行没有换行时被丢弃 | `main/agent.ts` 循环结束未 flush `buffer` 余量 | 流结束后再解析一次 `buffer` |
| P2 | `[DONE]` 只 `continue`，后续数据仍会 emit | `main/agent.ts:459` | 命中 `[DONE]` 时跳出读取循环 |
| P2 | 主进程忽略 `includeContext`，只看 `context` 是否有值 | `main/agent.ts:422` | `includeContext === false` 时强制空上下文 |
| P2 | `save` 空数组也落一个空会话条目 | `main/agent.ts` `agentHistory('save')` | 空消息时删除该 key 并返回 |

## 4. 其他与文档不一致（未计入失败）

- `proposal.md` 设置示例里 `collapsed: true`，`settings.ts` 的 `DEFAULTS.agent.collapsed` 是 `false`，首次安装是展开态。
- 任务书写「插入成功给 Toast『已插入到终端 N』」，实现是「已插入命令，按回车执行」，没带标签名。
- `AgentChatOptions` 类型里没有 `context` 字段，渲染层用展开对象绕过类型检查，主进程再强转；建议把 `context?: string` 正式写进契约。

## 5. 复跑方式

```bash
pnpm -C apps/desktop test:regression   # 本报告 40 项
pnpm -C apps/desktop test              # 原有 21 项基线
pnpm -C apps/desktop typecheck
```