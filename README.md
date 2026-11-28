# rpty（仓库 remote-pty-experiment）

在异地两台机器之间，通过 WebSocket 中继实现交互式终端访问 —— 现在是一个可以装给别人用的产品：**装一个包，既是控制端也是宿主**。

不用 SSH、不用 frp、不用 chisel，两端都只向云主机主动发起 `wss://` 出站连接，云主机只做**字节透传中继**，并且**按可见域逐人裁剪**（房间里的终端只有房间里那两个人拿得到）。

> 一句话：把 SSH 的 `本地 tty ↔ 加密通道 ↔ 远端 pty` 模型，换成 `Electron 客户端 ↔ WSS ↔ 云中继 ↔ WSS ↔ 同一包里的宿主 sidecar`。
>
> 现成安装包：macOS（`.app`，自签未公证）、Ubuntu（`.deb`）。没有独立的"被控端包"。

## 下载

最新一版在 [Releases · v0.1.0](https://github.com/AdrianAndroid/remote-pty-experiment/releases/tag/v0.1.0)：

| 平台 | 文件 |
| --- | --- |
| macOS Intel | `rpty-0.1.0-mac-x64.zip` |
| macOS Apple Silicon | `rpty-0.1.0-mac-arm64.zip` |
| Ubuntu / Debian amd64 | `rpty-desktop_0.1.0_amd64.deb` |

macOS 首次打开被 Gatekeeper 拦：右键 →「打开」，或 `xattr -dr com.apple.quarantine /Applications/rpty.app`。

---

## 为什么做这个

公司 Mac 上跑 `frpc` 会被终端安全软件直接 kill，`frp` 这条路已经验证不可用。约束是：

| 约束 | 说明 |
| --- | --- |
| 不能跑隧道类二进制 | `frpc` / `chisel` / `tunnels` 一类特征明显，启动即被杀 |
| 两端都是 Mac | Intel Mac mini + Apple Silicon MacBook Pro，需要跨芯片通用 |
| 两端都能访问云主机 | 都有出站能力，这是方案成立的基础 |
| 目标是交互式 CLI | 不是批量跑命令，要能用 `vim`、`htop`、`top` |

结论：把"通道"退化成正常的 HTTPS/WSS 网页流量，把"程序"退化成脚本或自编译产物，把"端口暴露"彻底取消（两端都不监听端口）。

---

## 架构

```
┌──────────────────────────┐      ┌───────────────────────────┐      ┌──────────────────────────┐
│ 客户端 A（Mac / Linux）    │      │  relay（云主机 · Docker）   │      │ 客户端 B（Mac / Linux）    │
│                          │      │                           │      │                          │
│ renderer（xterm.js）      │      │  asyncio + websockets     │      │ renderer（xterm.js）      │
│   │ IPC                 │      │  clients{} nodes{}        │      │   │ IPC                 │
│ main · RelayClient ──────┼─/ctl▶│  sessions{} rooms{}       │◀─/ctl┼────── RelayClient · main │
│   └──────── /d/<token> ──┼─二进制▶│  channels{} viewers{}     │◀─二进制┼────── /d/<token>         │
│ sidecar · Agent ────────┼─/agent▶│  按可见域逐人选发          │◀─/agent┼────── Agent · sidecar   │
│   node-pty → zsh         │      │                           │      │   node-pty → bash        │
└──────────────────────────┘      └───────────────────────────┘      └──────────────────────────┘
```

- **一个包两种角色**：主进程是控制端（`/ctl` + 每会话一条 `/d?role=ctl`），sidecar 是宿主（`/agent` + `/d?role=agent`），同一个 Electron 二进制以 `ELECTRON_RUN_AS_NODE=1` 跑起来。
- **relay 只做三件事**：鉴权、按可见域裁剪、字节转发。不解析终端内容、不落盘字节。
- **配对 = 输密码**：点对方卡片 → 输密码 → 一对一会话房间，两端看到的标签列表和顺序完全一致，只有「自己共享 / 对方共享」的角标不同。
- **两端都不监听端口**：只做出站 `wss://`。
- 细节（身份隔离、同步协议、断线矩阵、风险清单）见 [docs/35-architecture.md](docs/35-architecture.md)。

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/00-summary.md](docs/00-summary.md) | **需求定稿**：一页看完要做什么、能不能做、分几步做 |
| [docs/01-background.md](docs/01-background.md) | 问题背景、方案演进全过程（frp → ssh 反向隧道 → webhook → WebSocket） |
| [docs/02-architecture.md](docs/02-architecture.md) | 架构、数据流、进程模型、部署形态 |
| [docs/03-protocol.md](docs/03-protocol.md) | WebSocket 帧协议定义（auth / data / resize / clipboard / heartbeat） |
| [docs/04-capability-matrix.md](docs/04-capability-matrix.md) | 哪些 CLI 能正常用、哪些有坑、验收标准 |
| [docs/05-decisions.md](docs/05-decisions.md) | 技术选型决策记录（ADR） |
| [docs/06-risks.md](docs/06-risks.md) | 风险、合规边界、故障排查 |
| [docs/07-roadmap.md](docs/07-roadmap.md) | 里程碑与迭代计划（保守版基线） |
| [docs/08-bold-design.md](docs/08-bold-design.md) | 大胆设计：盲中继 + 多路复用 + Session Broker |
| [docs/09-architecture-diagram.md](docs/09-architecture-diagram.md) | 架构图集（三端全景 / 分层栈 / 时序 / 帧结构） |
| [docs/10-symmetric-peer.md](docs/10-symmetric-peer.md) | **对称 Peer 设计：双向、无固定角色**（取代 02 的角色模型） |
| [docs/11-relay-design.md](docs/11-relay-design.md) | **Relay 服务端设计**：在线表、DIAL 信令、桥接、限流、代码骨架 |
| [docs/12-concept-model.md](docs/12-concept-model.md) | **概念模型与术语表**：宿主/控制方是会话关系而非身份 |
| [docs/13-relay-lite.md](docs/13-relay-lite.md) | **Relay 轻量化**：房间模型，90 行零配置，数据全留宿主 |
| [docs/14-one-to-one.md](docs/14-one-to-one.md) | **一对一 · 单向建链 · 双向使用**：最终收敛模型（删掉撞车与多桥） |
| [docs/15-presence-and-pairing.md](docs/15-presence-and-pairing.md) | **在线列表与点击配对**：control/data 双连接，presence 模型 |
| [docs/16-password-and-psk.md](docs/16-password-and-psk.md) | **密码与 PSK**：密码作为 E2E 握手暗号，不进 relay |
| [docs/17-optional-psk.md](docs/17-optional-psk.md) | **可选密码与 TOFU**：密码可选、加密不可选，ECDH + 静态密钥 |
| [docs/18-directional-permission.md](docs/18-directional-permission.md) | **方向性权限**：建链不需密码，反向控制需密码（提权模型） |
| [docs/19-ui-prototype.md](docs/19-ui-prototype.md) | **UI 原型**：8 屏 ASCII 图、状态图标、文案对照、交互流 |
| [docs/20-relay-service.md](docs/20-relay-service.md) | **服务端工程方案**：技术栈、单进程约束、Caddy + systemd、运维 |
| [docs/21-docker-deploy.md](docs/21-docker-deploy.md) | **Docker 部署**：单容器双进程、三个必踩的坑 |
| [docs/22-environment-verified.md](docs/22-environment-verified.md) | **环境实测记录**：公司机 Python / PTY / 出站 wss 全部验证通过 |
| [docs/25-runbook.md](docs/25-runbook.md) | **运行手册**：三件的启停、升级、排障对照表 |
| [docs/35-architecture.md](docs/35-architecture.md) | **现在的架构（读代码先看这个）**：总体设计 / 客户端隔离 / 两端同步 / 风险清单 |
| [openspec/](openspec/) | 需求规格与变更（本项目所有功能变更必须先立 OpenSpec change） |

> **要理解代码现状，先读 `35`**（它描述的是实现，不是草案）。
> 想追溯「为什么这么做」再按：`00 → 22 → 01 → 02 → 03 → 08 → 12 → 14 → 15 → 16 → 17 → 18 → 19 → 13 → 11 → 09`。
> `02` / `03` 中固定角色（agent / terminal）的部分已被 `10` 取代；`15` 的邀请式配对已被「密码即配对」取代；`34` 之后的新增内容见 `35`。

---

## 现在怎么跑

三件已经跑起来了，完整运维细节见 [docs/25-runbook.md](docs/25-runbook.md)。

```bash
# 1. relay（云主机，Docker）
cd /opt/1panel/apps/rpty && docker compose ps
curl https://rpty.zhaojian.xin/healthz        # {"ok":true,"agent":true,...}

# 2. 客户端（装了就有宿主，不需要单独的 agent 服务）
open -a /Applications/rpty.app                # macOS
sudo dpkg -i rpty-desktop_0.1.0_amd64.deb     # Ubuntu，装完跑 /usr/local/bin/rpty-launch
```

首次运行在连接页填 relay 地址和 token（服务器上的 `RPty_TOKEN`），之后自动连；
宿主 sidecar 由客户端自己拉起，关掉客户端它就会向 relay 告别（`HOST_EXIT`）—— 所以"关窗"等于"这台机器上的终端都结束"，见 docs/35 的 P1-8。

开发态：

```bash
pnpm install
cd apps/desktop && pnpm dev            # 热更新开发
cd apps/desktop && pnpm pack:mac       # .app 落在 apps/desktop/release/mac/
cd apps/desktop && pnpm pack:linux     # .deb 落在 apps/desktop/release/
```

打包注意：electron-builder 不读系统代理，要显式 `export HTTP_PROXY=… HTTPS_PROXY=…`；
mac 自签（`node scripts/sign-mac.mjs release/mac/rpty.app`），装到 `/Applications` 后
`xattr -dr com.apple.quarantine` 去掉隔离属性。

---

## 目录规划（目标形态）

```
remote-pty-experiment/
├── docs/                      # 设计日志 00–34 + 35（当前实现，先读这个）
├── openspec/changes/          # 每个功能的变更单（先立 change 再写码）
├── server/relay.py            # 云主机中继（单文件，asyncio + websockets）
├── tests/test_relay.py        # relay 用例（FakeWS 驱动，56 个）
├── deploy/                    # Dockerfile / compose / 部署说明
└── apps/desktop/              # Electron 客户端 = 控制端 + 宿主
    ├── src/main/              # 控制端：RelayClient、profile、settings、sidecar 拉起
    ├── src/agent/             # 宿主 sidecar：node-pty、ring 缓冲、数据通道
    ├── src/preload/           # contextBridge → window.rpty
    ├── src/renderer/          # React：设备列表 / 房间 / 标签 / 设置面板
    ├── src/shared/            # IPC 契约（38 条通道）与协议类型
    └── scripts/               # sign-mac.mjs、fix-native.mjs
```

---

## 状态

- [x] 方案调研与可行性验证（frp 已证实不可用）
- [x] 架构与协议定稿（双连接 `/ctl` + 每会话 `/d/<token>`）
- [x] relay 实现并部署（阿里云 Docker + openresty 反代 + Let's Encrypt）
- [x] agent 实现（`pty.fork()` 真 PTY、resize、重连重放、幂等建会话）
- [x] Electron 客户端（竖向标签列、多终端并行、WebGL 按需挂载）
- [x] 三机端到端打通：命令 / `hostname` / `stty size` / `vim` 均正确
- [x] 一个包即控制端+宿主（`one-package-install`，手工装过 mac 与 Ubuntu）
- [x] Ubuntu `.deb` 出包并真机覆盖安装
- [x] 一对一房间：房间里两端标签集合与顺序一致，只有「自己共享/对方共享」不同
- [x] 对方掉线按秒倒计时，归零自动回在线列表
- [x] 标签名跨端同步（名字存在 relay）
- [x] 终端代理（新开的 PTY 走本机 Clash）
- [ ] Windows（代码分支有，从未构建运行）
- [ ] 自动更新（Sparkle 2 讨论过没落地）
- [ ] PSK 握手与会话级一次一密

---

## 合规提示

本仓库实现的是**远程控制公司办公设备**的能力。在真实部署前，需确认所在公司 IT 政策是否允许此类远程访问；文档中以 `AUTHORIZED=1` 环境变量作为显式确认开关（详见 [docs/06-risks.md](docs/06-risks.md)）。
