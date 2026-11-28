# 文档与代码重新对齐（35 架构文档 + README）

## 问题

`docs/35-architecture.md` 是"读代码先看这个"的那份，但它是上一版快照：
IPC 条数、行数、协议表、状态文件键、风险条目编号都对不上现在的代码，
README 更旧（还在描述 `agent_mac.py` + "terminal 端"的两端配对模型）。

文档一旧，最贵的代价不是"读着别扭"，是**下一个人（或下一个 agent）按文档改了错的地方**。

## 这次改了什么

1. **数字全部重算**：IPC 38 条、relay 2027 行、relay-client 1685 行、App.tsx 1443 行、
   ipc.ts 352 行、settings.ts 124 行、用例 56 个。
2. **协议表补全**：客户端→relay 加 `SESSION_RENAME`，relay→client 加 `SESSION_RENAME`，
   relay→agent 加 `CTL_OFFLINE`；删掉已无发送方的 JSON `PING`（半开检测实际走 ws 级 ping/pong）。
3. **状态模型**：`Session.title` 进实体表，落盘键补 `titles`，并写明 `settings.json` 不经过 relay。
4. **新增 §0.1 时效说明**：给出重新核对行数/用例数/IPC 条数的三条命令 —— 以后"文档旧了"可以自证，不用靠感觉。
5. **风险清单重排 + 补两条**：P1-21 提回 P1 区；`P2-21` 终端代理的三个边界；
   新 `P2-22` 设置文件没有 version（加第二项设置时老文件不会迁移，会静默回落默认值）。
6. **P1-11 重写**：名字已经存在 relay，能跨端、跨 relay 重启，但**仍随 PTY 消失**——
   语义变了，问题没消失，不能照抄旧描述。
7. **README 重写四段**：定位（一个包两角色）、架构图（当前拓扑）、怎么跑（不再有 launchd agent）、
   目录结构（`apps/desktop/src/agent` 而不是 `agent/rpty_agent.py`）、状态清单。

## 不做

- 不改代码（纯文档）。
- 不删除 `docs/00`–`docs/34` 的历史日志：它们是决策过程，过时是它们的功能。
