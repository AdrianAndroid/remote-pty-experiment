# 老协议 agent 抢占同一个 node id（共享终端完全没法用）

## 为什么

对端的 MacBook Pro 上同时跑着两份 agent：一份是客户端内置的新 agent（Node `ws`），
一份是很早以前用 LaunchAgent 拉起来的 Python `agent/rpty_agent.py`。两边用同一个
`node` id 连 relay，relay 每收到一条新连接就「顶掉旧连接」，于是稳态下每 0.5–0.7 秒
重建一次通道（实测 1.8 次/秒）。

后果不是慢一点，是**功能不可用**：按键落在通道空档里就没了（`lsls`、回车不生效、
整段粘贴不落屏），镜像端看起来就是「卡」。

前一版只在客户端 `write()` 里做了「通道没开就丢弃」，等于把丢字放大：
每一次抖动都真丢一批按键。

## 做成什么

1. **relay 侧按 User-Agent 拒绝老协议 agent**：新 agent 是 Node `ws`，默认不发
   User-Agent；老 Python agent 发 `Python/3.x websockets/...`。握手阶段
   （`process_request`）直接回 403，`/agent` 与 `/d/...` 都拦，日志走 30 秒限流。
   这样即使对端还留着老 agent，也永远挤不掉新 agent。
2. **客户端 `write()` 改成有界补发队列**：通道没开时先攒着，通道一开就补发；
   只留 3 秒内、总共不超过 4KB 的按键，太旧的丢掉（避免「半天后突然灌一串」）。
   抖动窗口内的按键不再凭空消失。

## 红线

- 不能把老 agent 的 PTY 一起弄死：它只是连不上 relay，进程和它开的 shell 不受影响。
- 补发必须有上限，不能退回到「攒一堆再一次性灌给 PTY」那条老路（那会造成 `lsls`）。
- 拒绝要用 403 而不是「接受再关」：否则每 0.5 秒一条 connection open 把日志刷爆。
