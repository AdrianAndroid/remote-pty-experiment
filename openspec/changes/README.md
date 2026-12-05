# 活跃变更清单

`archive/` 里是已实现并验收的变更（目录名带归档日期）。这里只放**还没归档**的，以及为什么还留着。

## 早期阶段变更（任务没打勾，但代码早已在里面）

早期几份变更写于"勾 checkbox"这个习惯形成之前，`tasks.md` 全是空的 `[ ]`，容易被误读成"没做"。它们对应的能力都已经在 `apps/desktop` 与 `server/relay.py` 里跑着：

| 变更 | 说明 |
| --- | --- |
| `add-relay-v1` | 最早的 relay 骨架（`/ctl` + `/d` + token）。现状见 docs/35 §1 |
| `add-pty-ws-relay` | PTY ↔ WSS 直连实验，后来被 node-pty + 双 ws 取代 |
| `add-electron-client` | 第一版 Electron 客户端方案，已由 `apps/desktop` 实现 |
| `add-multi-session` | 多终端并行，已实现（`sessions{}`） |
| `add-multi-node` | 多节点（一台客户端一个 node），已实现；剩 7 项是回归用例、runbook 与打标签 |
| `data-plane-one-to-one` | 数据面 1:1（一条终端一条 `/d`），已实现 |
| `make-peers-symmetric` | 配对对称化，已被后续房间模型覆盖（现见 docs/35 §3） |

这几份的处置是**审计后归档**，不是再补勾：勾一个自己没验证过的 checkbox 比空着更糟。

## 真还有未完成项的

| 变更 | 未完成 |
| --- | --- |
| `add-sidebar-agent-tools` | 把侧栏从「会说」升级成「能动手」：工具闭环、任务卡、安全边界。M1–M2 完成，M3–M5 部分完成；**任务前快照与回滚未做**，34 条剧本只跑了冒烟与部分功能项，见该目录 `tasks.md` 末尾「实际落地对照」 |
| `one-package-install` | 给朋友的分发说明（Gatekeeper）、Windows 构建验证、把旧 launchd 说明从文档彻底删掉 |
| `room-no-borrow-and-target-picker` | Ubuntu deb 用同一份代码重打、⌘T 默认落对方的真机点验 |
| `client-identity-and-device-hints` | Ubuntu 旧包不含设备提示，等下次全量构建 |

## 规矩

实现并验收后整个目录 `git mv` 到 `archive/YYYY-MM-DD-<change-id>/`。
`tasks.md` 里没勾的项写清原因（被取代 / 等构建 / 明确不做），别留裸的 `[ ]`。
