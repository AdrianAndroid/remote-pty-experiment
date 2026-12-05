# 任务

顺序即依赖顺序。每个里程碑结束都能跑起来看一眼。

## M0 · 设计与剧本

- [x] `proposal.md`：红线、决策表、需求 R1–R6、进程分层、风险
- [x] `docs/38-sidebar-agent-ui-testcases.md`：34 条界面剧本（S01–S34）+ 决策定稿
- [ ] 剧本评审通过（用户确认 S08 覆盖策略、F14 锁语义——已在决策里定为「暂存击键」「按终端并行」）

## M1 · 纯逻辑：命令策略（可单测，不碰 UI）

- [ ] `main/command-policy.ts`：`classify(command)` → `{risk, reason, confirm}`
- [ ] 白名单四组前缀匹配（含参数边界，`git` 只放 status/diff/log/show）
- [ ] 危险正则第一层（rm -rf / dd of=/dev / mkfs / chmod -R 777 / / git push --force / curl|sh / sudo）
- [ ] 参数分析第二层（`rm -r` 与 `-f` 组合、`>` 重定向到设备文件、`--no-preserve-root`）
- [ ] 管道与 `&&` 拆分：任意一段危险即整体危险
- [ ] `test/command-policy.test.cjs`：≥ 25 个用例（含误判反例：`git status`、`echo rm -rf`、`rg "dd if="`）
- [ ] `pnpm test` 全绿

## M2 · 工具协议与循环

- [ ] `shared/ipc.ts`：`AgentTool` 联合类型、`AgentTask`/`AgentStep`、`agent:capture` 与结果通道
- [ ] `main/agent-tools.ts`：`read_terminal` / `write_terminal` / `run_command` / `wait_for` 的实现骨架
- [ ] `main/agent.ts`：请求体带 `tools` + `tool_choice: auto`；SSE 解析 `delta.tool_calls`（按 index 聚合、参数分片拼接）
- [ ] 串行化：多个 `tool_calls` 按 index 顺序执行，任务卡标注「已串行化」
- [ ] 不支持 `tool_calls` 的响应（模型直出文本）→ 纯建议模式，标注档次
- [ ] `main/agent-loop.ts`：目标 → 步骤循环 → 预算检查 → 熔断 → 完成判定
- [ ] 已执行步骤清单（命令 + 时间 + 退出码），断流后保证不重复执行

## M3 · 终端读取与等待

- [ ] `preload/index.ts`：`onAgentCapture(cb)` + `agentCaptureResult(id, text)`；渲染层用 `readTerminalTail`
- [ ] `wait_for` v1：轮询缓冲，稳定 400ms 且有提示符特征即认为结束；超时返回「未检测到结束」
- [ ] 半截输入检测：渲染层提供「输入行是否非空」的判定（xterm 光标行内容），非空则要求确认
- [ ] 只读守卫：主进程检查会话 readOnly 状态，写操作直接返回 `{ok:false, reason:'readonly'}`

## M4 · 任务卡 UI

- [ ] `renderer/task-card.tsx`：状态徽标、步骤列表、预算条、花费（token + 估算费用）
- [ ] 步骤展开：命令原文 / 退出码 / 耗时 / 输出尾部 / 「上下文预览」按钮
- [ ] 确认层：命令高亮、来源说明（自己终端 / 对方终端）、确认 / 取消
- [ ] 完成态：「疑似完成，待确认」+ 确认按钮（`completionPolicy=ask`）
- [ ] 中止态：写明原因（用户停止 / 切标签 / 断网 / 离开通话 / 终端关闭）
- [ ] 角标：Dock 与侧栏未读，回来清除
- [ ] `styles.css`：任务卡与确认层样式，沿用现有变量

## M5 · 安全与生命周期

- [ ] 只读切换 1 秒内生效（订阅 readOnly 变化，立即中止写）
- [ ] 预算：12 步 / 180 秒 / 30k token，超限停止并说明
- [ ] 重复动作熔断
- [ ] 停止按钮：先发 Ctrl-C（`\x03`），再置任务 stopped
- [ ] 快照：`git stash create` + `refs/rpty/snap-<ts>`；非 git 用 `cp -a` 到临时目录后原子 rename
- [ ] 「回滚到开始前」：恢复快照、恢复 index；仅本地终端可用
- [ ] 终端关闭 / 离开通话：中止任务并保留记录
- [ ] 流式超时/断流：暂停并给「继续这一步 / 放弃」

## M6 · shell 钩子（可选开关）

- [ ] `agent/shell-hook.ts`：在 userData 生成临时 zsh/bash 启动脚本（source 用户原配置 + 打标记），不改任何系统配置
- [ ] `agent/session.ts`：`ZDOTDIR` / `--rcfile` 注入，`RPTY_REAL_ZDOTDIR` 传给脚本
- [ ] 标记格式：私有 OSC，xterm.js 静默忽略；解析出「命令开始 / 结束 / 退出码」
- [ ] 默认关闭；设置里「智能终端支持」开关，关闭时退化到提示符启发式

## M7 · 验收

- [ ] 冒烟 5 条（S01 危险命令、S02 只读降级、S03 预算熔断、F13 改码跑测试、F14 多标签不串台）在真窗口 + 真模型下全绿
- [ ] 全量 34 条在发版前全绿，报告落 `docs/39-sidebar-agent-ui-run.md`
- [ ] 关键剧本（S02、S09、S13、S21）跑 3 次至少 2 次过
- [ ] `pnpm typecheck` + 现有 40 项 agent 回归 + 56 项 relay 用例全绿
- [ ] 打包安装，保留运行中的客户端窗口供实机验收
---

## 实际落地对照（2026-12-06）

复选框保留原计划粒度；以下是本次真正写完并验证过的部分，以及和原计划的偏差。

| 里程碑 | 状态 | 说明 |
| --- | --- | --- |
| M0 | 完成 | 变更单 + 34 条剧本 + 决策表；S08/F14 的语义在决策里已定 |
| M1 | 完成 | 策略落在 `src/shared/command-policy.ts`（原计划在 main，为了让渲染层也能用而移到 shared）；`classify` + `gateCommand` 两道出口；单测 12 组、约 45 条断言 |
| M2 | 完成（实现路径有偏差） | 没拆 `agent-tools.ts`/`agent-loop.ts`，合并为 `main/agent-task.ts`；模型调用走**非流式**（`stream:false`）而非 SSE 聚合 `tool_calls`，取舍是先把闭环跑通，流式化留作后续优化 |
| M3 | 部分 | `agent:capture` / `agent:write` 请求-应答通道已通；等待靠「轮询 + 700ms 静默」；半截输入检测未做 |
| M4 | 部分 | 任务卡（状态、步骤、风险标记、可折叠输出、token 数）、确认层、停止按钮已做；花费估算、上下文预览、完成判定 `ask`、Dock 角标未做 |
| M5 | 部分 | 只读禁写、12 步 / 3 分钟 / 60k token 熔断、重复命令熔断、停止先 Ctrl-C、离房/配对关闭中止任务已做；**任务前快照与回滚未做**；输入互斥未做 |
| M6 | 未做 | 可选 shell 钩子 |
| M7 | 部分 | 冒烟 5 条里 S01/S02/S04/F13/F14 通过；S03 未造出触顶用例；全量 34 条未跑 |
