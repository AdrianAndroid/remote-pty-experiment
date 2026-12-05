# 35 · 现在的架构（2026-11-29 实现快照）

> **这份文档描述"代码现在是什么样"，不是"当初想做成什么样"。**
> `docs/00`–`docs/34` 是按时间追加的设计日志，其中 `02`（固定 agent/terminal 角色）、`10`（对称 Peer 的早期草案）、`15`（邀请式配对）已被实现取代；`openspec/changes/` 是每个功能的变更单。
> 读代码前先读这一份，再按需回查历史。

> **2026-12-04 更新：配对号成为终端的父键。**
> 这一份里凡写到「房间拥有终端 / 关房销毁 PTY / `session.room` / `claimed` 认领 / `scope_seq`」的段落都已过期。
> 现在的语义（以 `openspec/changes/archive/2026-12-02-pair-persistent-sessions/proposal.md` 为准）：
>
> - 两个永久 client id 组成一个配对号（`p + sha256(sorted)[:12]`），relay 只存 `pairs`；
> - `Session.pair` 是父键：配对号查不到 = 记录作废（`_retire_session` 顺手关掉宿主 PTY）；
> - `Room` 折进 `Pair.active/state`，通话只是配对的一个状态，**关通话一个 PTY 都不杀**；
> - 会话编号由创建端给，relay 只在缺号时兜底 `max+1`；
> - 口令哈希（PBKDF2，120k 轮）在客户端算，relay 只做 64 位 hex 定长比较；
> - `claimed / claimant / default_claimant / room.borrowed / pairs_summary / session_room` 全部删除；
> - relay 状态文件只剩 `owners / index / pairs / session_pair / titles`（几 KB）。

---

## 0. 一页速览

```
┌──────────────────────────┐        ┌───────────────────────────┐        ┌──────────────────────────┐
│ Mac mini · 客户端 A       │        │  ECS · relay              │        │ Ubuntu · 客户端 B         │
│                          │        │                           │        │                          │
│ renderer (xterm.js 6)    │        │  asyncio + websockets     │        │ renderer (xterm.js 6)    │
│   │  38 条 IPC 通道       │        │                           │        │   │  38 条 IPC 通道       │
│ main · RelayClient ──────┼─/ctl──▶│  clients{}  nodes{}       │◀─/ctl──┼────── RelayClient · main │
│   │        (JSON 信令)    │        │  sessions{} rooms{}       │        │        (JSON 信令)        │
│   └──────── /d/<token> ──┼─二进制▶│  channels{} viewers{}     │◀─二进制┼────── /d/<token>         │
│                          │        │                           │        │                          │
│ sidecar · Agent ─────────┼─/agent▶│  按可见域逐人选发          │◀─/agent┼────── Agent · sidecar   │
│   PtySession ── /d ──────┼─二进制▶│                           │◀─二进制┼────── PtySession          │
│   node-pty → zsh         │        │                           │        │   node-pty → bash        │
└──────────────────────────┘        └───────────────────────────┘        └──────────────────────────┘
        一个 .app = 控制端 + 宿主                 只转发，不解析终端字节               一个 .deb = 控制端 + 宿主
```

六条不变量，后面所有设计都是它们的推论：

| # | 不变量 | 违反后的症状 |
| --- | --- | --- |
| 1 | **服务端逐人裁剪，不做"广播给所有人、客户端自己过滤"** | 跨机器串台、房间内终端泄露 |
| 2 | **一个 PTY 只有一条 agent 数据连接 + N 条 viewer；写是共享的** | 两个窗口各开一个 shell，"同步"变成"两个" |
| 3 | **编号和标签名只有 relay 一个权威**，客户端只做估计与回写 | 两端 42 / 50 对不上；改的名字只有自己那边变 |
| 4 | **PTY 的寿命 = 宿主进程的寿命**；标签只是它的视图 | 关掉 app 以为只是"不看了"，其实把别人的终端带走了 |
| 5 | **身份三层不可混：client（谁）/ node（哪台机器）/ room（哪次通话）** | 只比 client id → 跨机器串台 |
| 6 | 每个"看起来同步"的东西都有一个**唯一裁决者**：画面=PTY、编号与名字=relay、尺寸=creator、可见性=relay | 两端互相说服，进入拉锯 |

### 0.1 这份文档的时效

最后对齐：`c3571ff`（2026-11-29，mac 与 Ubuntu 都装上了同一版并真机验过）。

最近落进正文的三件事：对方掉线倒计时（§3.3 最后两行）、幽灵房间巡检（P1-21）、
左下角设置 + 终端代理 + 标签改名（§1.8、§3.8、P2-21）。

**数字是最容易过期的部分**（行数、用例数、IPC 条数）。怀疑文档旧了，跑这三条重算，
和 §6.1 对不上就说明该更新了：

```bash
wc -l server/relay.py apps/desktop/src/main/relay-client.ts \
      apps/desktop/src/shared/ipc.ts apps/desktop/src/renderer/src/App.tsx
grep -c "def test_" tests/test_relay.py
python3 -c "import re;s=open('apps/desktop/src/shared/ipc.ts').read()\
  ;b=s[s.index('IpcChannel = {'):s.index('} as const')]\
  ;print(len(re.findall(r'^  [A-Za-z]+:', b, re.M)))"
```

---

### 0.2 发布快照

- 最近一次发布：**v0.1.0**，tag `v0.1.0` 打在 `4fc666a`（代码内容等同 `c3571ff`，之后只动了文档）。
- 三个产物：`rpty-0.1.0-mac-x64.zip`、`rpty-0.1.0-mac-arm64.zip`、`rpty-desktop_0.1.0_amd64.deb`，
  都在 GitHub Releases 上，正文里有各自 sha256。
- mac 两份在本机 Intel Mac mini 上打（arm64 是 `electron-builder --arm64` 交叉重编 `node-pty`，`lipo -archs` 验过是 arm64）；
  deb 在干净的 Ubuntu 22.04 云 VM 上从 `main` 克隆后打，`dpkg-deb -x` 解出来的 `app.asar` 里能查到当前版本才特有的字符串。
- 这台 Ubuntu 台式机（192.168.2.2）在打包中途掉线（host down），所以 deb 没走它；下次它回来要用同一份代码重装覆盖，见 `openspec/changes/README.md`。

## 1. 总体是怎么设计的

### 1.1 一个安装包，两种角色

`one-package-install` 之后不再有"被控端包"和"控制端包"：

- **主进程**（`src/main/`）= 控制端：连 `/ctl`，收发 JSON 信令，每个会话再开一条 `/d?role=ctl`。
- **sidecar**（`src/agent/`）= 宿主：由主进程用 `ELECTRON_RUN_AS_NODE=1` 拉起同一个 Electron 二进制，连 `/agent`，每个 PTY 再开一条 `/d?role=agent`。
- 两者在同一个 app 里共存，互相**只通过 relay 和 `~/.rpty/agents/<node>.sock` 认识**，没有进程内直连。

这样做的直接收益：目标机器不需要 Node、不需要 Python、不需要 ssh；代价是"关窗即退"会把宿主一起带走（见 P1-8）。

### 1.2 进程与连接

| 进程 | 文件 | 负责 | 连接 |
| --- | --- | --- | --- |
| Electron main | `main/index.ts`（477 行） | 窗口、菜单、38 条 IPC、profile、sidecar 生命周期 | 出站 WSS × 1 + 每会话 1 |
| RelayClient | `main/relay-client.ts`（1685 行） | 信令状态机、会话表、房间、重连、心跳 | `/ctl`、`/d?role=ctl` |
| 宿主 Agent | `agent/agent.ts`（406 行） | 收指令开/关 PTY、补快照、`HOST_EXIT` | `/agent` |
| PtySession | `agent/session.ts`（306 行） | 一个 PTY + 环形缓冲 + 背压 + 数据通道重连 | `/d?role=agent` |
| LocalEndpoint | `agent/local-endpoint.ts` | `~/.rpty/agents/<node>.sock` 上的 `whoami`，让主进程认领"我是谁的宿主" | unix socket / 命名管道 |
| renderer | `renderer/src/App.tsx`（1443 行） | 设备列表 / 房间 / 标签列 / 弹窗 / 只读开关 | 只走 IPC |
| relay | `server/relay.py`（2027 行） | 鉴权、在线表、可见性、发号、房间、字节转发、落盘 | 监听 8765（容器内 host 网络） |

**连接类型只有三种**，全部由客户端主动建立（两端都不监听公网端口）：

| 端点 | 数量 | 内容 | 断了会怎样 |
| --- | --- | --- | --- |
| `/ctl?client&name&host&primary` | 每客户端 1 条 | JSON 信令 | 客户端从在线列表消失；在房间里则进入 30s 宽限 |
| `/agent?node` | 每宿主 1 条 | JSON 信令 | 该机器的终端全部标记断线；30s 后摘标签 |
| `/d/<token>?role=ctl\|agent` | 每会话每端 1 条 | **纯二进制，不解析** | viewer 1.2s 重连；agent 侧 1s→10s 重连，PTY 不动 |

### 1.3 分层与职责边界

```
┌──────────────────────────────────────────────────────────────┐
│ renderer  视图与交互：标签、弹窗、xterm 挂载                  │
│   不做判断：不信"我是不是主人"，不自己算编号                    │
├──────────────────────────────────────────────────────────────┤
│ main      所有"事实"的本地副本：remote sessions、房间、只读开关  │
│   收口点：只读在这里拦（渲染层能被 DevTools 绕过）              │
├──────────────────────────────────────────────────────────────┤
│ relay     唯一的权威：可见性、发号、房间、归属、落盘            │
│   不认识终端内容，只看信令字段                                 │
├──────────────────────────────────────────────────────────────┤
│ host      唯一的 PTY 持有者：环形缓冲 256KB，是新 viewer 的"历史"│
└──────────────────────────────────────────────────────────────┘
```

一句话概括责任划分：**relay 决定"谁能看见/谁能拿到"，host 决定"屏幕上现在是什么"，客户端只决定"我这边怎么摆"。**

### 1.4 为什么是中继，不是 P2P

| 维度 | 中继（现状） | 直连 / P2P |
| --- | --- | --- |
| 可达性 | 两端都只出站 443，NAT 后可用 | 需要打洞/STUN/TURN，失败率高 |
| 权限裁决 | 有一个中立第三方可以"不发" | 只能靠对端自觉，隐私边界不存在 |
| 代价 | relay 看得见明文终端；单点；带宽成本 | 端到端，但工程复杂度陡增 |

选这条路的核心不是"穿透方便"，而是**只有中继在场，才能实现"服务端按可见域逐人裁剪"**。当前隐私模型是"发给谁"，不是"加密给谁"——relay 内存里过一遍终端字节，但不落盘、不进日志。

### 1.5 状态模型：五个实体

```
Client ──host──▶ Node ──1:N──▶ Session ──1:1──▶ Channel ──1:N──▶ Viewer
  │                              ▲                                  │
  └────────room──────────────────┘  └─────── Room.members[2] ────────┘
```

| 实体 | 位置 | 关键字段 | 说明 |
| --- | --- | --- | --- |
| `Client` | relay 内存 | `id` `conns` `name` `host` `room` `pw_hash` `pw_default` | 一个客户端进程；`conns` 是集合，同一 id 多窗口 = 同一实体的多条连接 |
| `Node` | relay 内存 | `id` `ws` `name` `platform` `last_list` | 一台机器的宿主；`last_list` 是它最近一次上报的会话列表缓存 |
| `Session` | relay 内存 + 落盘 | `id` `token` `node` `owner` `room` `index` `claimed` `title` | 一个 PTY；`owner`+`room` 互斥地表达两种可见域；`title` 是用户起的名字（空 = 没改过） |
| `Channel` | relay 内存 | `token` `agent` `node` `creator` `viewers{}` | 一条数据通道；`creator` 是尺寸权威 |
| `Room` | relay 内存 + 落盘 | `id` `members[2]` `state(open/half)` `sessions` `borrowed` | 一次一对一通话 |

落盘只有一份：`RPTY_STATE_FILE`（生产 `/data/relay-state.json`），键是
`owners / index / claimant / claimant_primary / claimed / rooms / session_room / titles / scope_seq`。
**没有落盘的**：在线连接（`conns`）、`pw_hash`（重启后要等客户端重新上报）、`Node.last_list`、`settings.json`（它是客户端本地的，根本不经过 relay，见 §1.8）。

### 1.6 协议

信令（JSON，`/ctl` 与 `/agent` 共用字段风格）：

| 方向 | 类型 |
| --- | --- |
| client → relay | `CTL_HOST` `CTL_PASSWORD` `CTL_LEAVE` `ROOM_JOIN` `ROOM_LEAVE` `SESSION_CREATE` `SESSION_CLOSE` `SESSION_RESIZE` `SESSION_RENAME` |
| agent → relay | `HELLO` `SESSION_LIST` `SESSION_CREATED` `SESSION_SNAPSHOT` `SESSION_EXIT` `HOST_EXIT` `ERROR` `PONG` |
| relay → client | `HELLO` `NODES` `CLIENTS` `NODE_ONLINE` `NODE_OFFLINE` `NODE_GONE` `SESSION_LIST` `SESSION_CREATED` `SESSION_RESIZED` `SESSION_RENAME` `SESSION_CLOSED` `SESSION_EXIT` `ROOM_OPEN` `ROOM_CLOSED` `ROOM_PEER_GONE` `ROOM_PEER_BACK` `PASSWORD_SET` `ERROR` `PONG` |
| relay → agent | `SESSION_CREATE` `SESSION_CLOSE` `SESSION_RESIZE` `VIEWER_JOINED` `CTL_ONLINE` `CTL_OFFLINE` |

数据面：`/d/<token>`，**只有字节**。信令绝不能走数据面——数据面上的任何字节都会被写进 PTY，变成用户屏幕上的乱码。

心跳不在上面这张表里：ctl 与 agent 的半开检测都走 **ws 级 ping/pong**（客户端 10s 发、40s 无字节就 `terminate`；relay 库级 20s/20s）。
JSON 的 `PING`/`PONG` 是历史路径——relay 仍认 `PING` 并回 `PONG`，但当前没有发送方。

### 1.7 三条主流程

**(a) 新建终端**

```
renderer  createSession()  乐观插一个 connecting 标签（index=本地最大+1 先占位）
   │ IPC session:create{leafId,cols,rows,target}
RelayClient.create()  选 node：房间→对方宿主优先；否则本机 hostNode
   ├ 发 SESSION_CREATE{session_id,data_token,target}
   └ 立刻打开 /d/<token>?role=ctl（viewer 先到也无所谓）
relay   resolve_node → 定可见域 → next_index(scope) → 落盘 → 原样转发给 agent
agent   onCreate：session_id 幂等（重连不新建）→ node-pty spawn → 开 /d?role=agent
relay   channel.agent 挂上；viewer 到达 → 发 VIEWER_JOINED 给 agent，
        并挂一个 2.5s 的 _force_ready 兜底
agent   SESSION_SNAPSHOT{data: ring ≤256KB}
relay   deliver_snapshot：先发快照，再放行排队增量（保证历史在前）
main    onData → 按 64KB 合并 → IPC session:data → xterm.write
```

**(b) 进房间（密码即配对）**

```
A 点 B 的卡片 → 输密码 → ROOM_JOIN{to:B,password}
relay 四项校验：A 不在房间 / B 在线且不在房间 / B 有 pw_hash / PBKDF2(id,B) 匹配
      _open_room：r0007，双方 client.room=r0007，房间从空开始（不搬任何已有终端）
      定向 ROOM_OPEN{peer} 给两人，各自 _push_session_lists
client enterRoom()：activeNode=null、清空本地会话表、resyncSessions
```

**(c) 断线重连（四层各自独立，见 §3.3）**

### 1.8 设置与终端代理（只管 PTY，不管 rpty 自己的 WSS）

设置是**客户端级**偏好，不走 relay、不参与同步，每台机器各存各的：

```
<userData>/settings.json   0600   { proxy: { enabled, url, noProxy } }
```

| 谁写谁读 | 路径 |
| --- | --- |
| 主进程（IPC `settings:get` / `settings:set`） | `app.getPath('userData')`，启动时写进 `RPTY_USER_DATA` |
| 宿主 sidecar（`agent/session.ts` 的 `childEnv()`） | 读同一个 `RPTY_USER_DATA`，取 `proxyEnv()` |
| 在没有该变量时（比如直接跑 agent） | `settings.ts` 按平台推 `<默认配置目录>/rpty-desktop` |

要点：

- **`src/main/settings.ts` 不 import electron**。sidecar 是拿 Electron 当 Node 跑的独立进程，
  一 import 就炸；靠环境变量传目录，两边读同一份文件。
- 代理只作用在**新 spawn 的 PTY**：`HTTP_PROXY/HTTPS_PROXY/ALL_PROXY`（大小写两套）+ `NO_PROXY`。
  已经在跑的 shell 不改道 —— 一半走代理一半不走，比不生效更难排查。
- 默认值 `http://127.0.0.1:7897` 是 Clash 的混合端口。**终端开在别的机器上时，
  127.0.0.1 指的是那台机器自己**：要在设置里填跑 Clash 那台的局域网地址，并在 Clash 里开允许局域网连接。
- rpty 自己的 `wss://` 控制连接不受这项设置影响（它走系统网络；真要提速得另外做 WS 代理）。

设置文件带 `version: 1`（第二个字段 `agent` 加入时立的迁移锚点），读旧文件按字段兜底。

### 1.9 侧栏 Agent 是纯客户端功能（不经过 relay）

右上角的 Agent 侧栏是**并联新增的一层**，不是对终端链路的改造：

- **服务端零改动**：`server/relay.py`、`/ctl`、`/d` 数据面、宿主 sidecar（`src/agent/`）一行没动。
  聊天进程和 relay 没有连接；relay 不知道有 Agent 这回事。
- **上下文只在本机读**：渲染层从当前标签的 xterm 缓冲取最后 N 行字符（`translateToString`），
  不截屏、不读非当前标签、不读剪贴板。主进程看不到画面，也不解析 ANSI。
- **密钥只在主进程**：模型 / Langfuse / OpenViking 的 key 只存在主进程内存和 `0600` 文件里，
  IPC 只给渲染层 `hasKey: boolean`。模型调用从主进程直连 OpenAI 兼容 API。
- **命令回填复用既有链路**：点「插入」调用现成的 `window.rpty.write(leafId, cmd)`，
  等于模拟一次键盘输入；服务端逻辑不变。默认不带换行，「插入并回车」要二次确认。
- **历史落本机**：`<userData>/agent-sessions.json`（0600），键是 `<可见域>|<sessionId>`，
  和终端用同一个落盘 ID。另一端看不到你的对话。
- **外部服务只存结构 / 提炼记忆**：Langfuse 只上报编排 trace（不含 prompt 原文），
  OpenViking 只写提炼后的长期记忆；原始对话只在本机 `agent-sessions.json`。

验收口径：relay / 测试 / sidecar 的 diff 为空；`python -m unittest discover -s tests` 全过；
现有终端键盘、配对、只读、重连、画面刷新与改动前一致。


---

## 2. 客户端是怎么隔离的

### 2.1 三层身份，缺一层就串台

| 层 | 值 | 存哪 | 什么时候变 |
| --- | --- | --- | --- |
| **client** | uuid | `<userData>/client-id` | 只有删数据目录/卸载/`auth:reset-identity` 才变 |
| **client 名** | `<主机名短名>-<4hex>` | `<userData>/client-name` | 同上；多 profile 时是 `<主机名>-<profile>` |
| **node**（宿主） | `<主机名短名>-<4hex>` | `~/.rpty/agent.json` | 删这个文件才变 |
| **profile** | 目录 | `rpty-desktop/` 或 `rpty-desktop/profiles/<name>/` | 一个目录 = 一个客户端 = 一个 client-id |
| **room** | `r0007` | 只在 relay | 建房/关房 |

关键点：**client 和 node 是两套独立生成的不变量**。`client-id` 是"谁在操作"，`node` 是"终端跑在哪台机器上"。只比 client id 就会出现"我的桌面里冒出一台别人的 Mac 的终端"——这正是本项目最贵的一次 bug。

### 2.2 可见域判定（唯一判据）

`Relay._session_visible(client_id, session)` 全量展开：

| `session.room` | `session.owner` | 附加条件 | 谁看得见 |
| --- | --- | --- | --- |
| 非空 | —（恒为空） | `client ∈ room.members` | 房间两个人 |
| 空 | 非空 | `owner == client` **且** `client.host == session.node` | 只有主人这一端 |
| 空 | 非空但宿主对不上（脏归属） | 降级为"无主" | 该机器的宿主客户端 |
| 空 | 空（无主） | `client.host == session.node` | 该机器的宿主客户端 |

**房间内没有"私有域"**：房间里开的每一条都 `room=<rid>`、`owner=""`，两端拿到的集合与顺序完全一致；
区分只发生在渲染层——按 `session.node` 是不是自己这台机器的宿主，标「自己共享」或「对方共享」。

两个细节值得记住：

1. `_client_hosts` / `_claimant_hosts` 是这条判据的**机器维度**。三处都要机器对得上：可见性、行过滤、认领。
2. `session.node` 为空（老协议）时**放行**——没有证据就按老行为，否则升级一次把所有历史终端都藏了。这是"兼容优先"的一次明确取舍。

### 2.3 服务端两道门

**门 1：信令逐人裁剪**（`broadcast_ctls`）

```
带 sessions 列表（SESSION_LIST） → 每人一份，只留 _row_visible 的行
带 session_id（CREATED/CLOSED/RESIZED/快照类） → 看不见的人直接跳过
其它（NODES/CLIENTS/NODE_ONLINE） → 广播（在线状态是公共信息）
```

新客户端握手时也不是"把 `node.last_list` 原样甩过去"，而是 `_push_session_lists` 逐行过滤。否则它一上线就拿到了别人房间里的会话编号。

**门 2：数据面**（`handle_data`）

`role=ctl` 必须同时满足：会话存在 + 带了 `client` 参数 + `_session_visible` 为真，否则 **4003 直接关**。拿着 data_token 直连也进不来——token 不是权限，只是地址。

### 2.4 客户端那一道不是边界

`syncFromList` 里有 `if (!room && ownerId && ownerId !== clientId) continue`。这是**降噪**：服务端一次误发不该变成界面上的串台。真正的边界在 §2.3，客户端过滤不能当隐私用。

### 2.5 编号命名空间

```python
scope_key(room, owner):
    room  → "room:r0007"      # 一间房一套 1..N
    owner → "owner:<uuid>"    # 房间外的个人桌面一套 1..N
    else  → ""                # 老协议，退回全局自增
```

- `next_index(scope)` 只数"宿主还在报"的会话 + 落盘的 `scope_seq`，取 max+1，写回 `scope_seq`。
- 客户端本地只是**估计值**：`createSession` 先按当前最大 +1 占位，`SESSION_CREATED` / `SESSION_LIST` 里的真号一到就 `onIndexed` 改标签；用户改过名的不覆盖（`renamed` 标记）。
- 名字不走这套估计：它和编号一样认 relay，但只认 relay **明说的那条**（`SESSION_RENAME` 回执 / 列表里的 `title`），客户端不自己生成（§3.8）。
- 这就是"两端编号一致"的全部机制：**一个发号器 + 一次回写**，没有协商、没有版本冲突。

### 2.6 身份生命周期

| 动作 | client-id | node | 已配对关系 | 别人看到 |
| --- | --- | --- | --- | --- |
| 重启 App | 不变 | 不变 | 变（房间是 relay 的状态，宽限内会回来） | 名字不变，短暂消失 |
| 覆盖升级 | 不变 | 不变 | 不变 | 无感 |
| 换 profile（同机多开） | 新 | 新（sidecar 各自一个） | 独立 | 列表多一行 `<主机名>-<profile>` |
| 卸载重装 / 删 userData | **新** | 新 | **全丢，要重新输密码** | 列表多一张新卡片，旧卡片变离线 |
| 菜单「换一个新身份」 | 新 | 不变 | 全丢 | 同上，但宿主还是这台机器 |

`auth:reset-identity` 删的是 `client-id` / `client-name` / `owned-sessions.json`，**不动** `~/.rpty/agent.json`——换的是"谁在操作"，不是"这台机器是谁"。

### 2.7 三次串台的真正根因（值得记住的教训）

| # | 症状 | 根因 | 修法 |
| --- | --- | --- | --- |
| 1 | 进房间后冒出对方桌面里的终端 | `_open_room` 里"顺手把双方的终端搬进房间" | 删掉借用循环，房间从空开始 |
| 2 | 新建终端开成了本机 shell | `create()` 优先自己的宿主 | 房间内优先对方宿主 + `TargetPicker` 必选 |
| 3 | 只比 client id 就能看见 | `_session_visible` 少了机器维度 | 加 `_client_hosts` / `_claimant_hosts`，认领也要求匹配 |

三条的共同点：**都不是"界面显示错了"，是"服务端发了不该发的"**。

---

## 3. 两端的会话是怎么同步的

### 3.1 同步 = 同一个 PTY 的 N 个观看者

不是"复制终端"，也不是"同步文件"，而是：

```
        一条 PTY（宿主上的 zsh）
                │
      ┌─────────┼─────────┐
      ▼         ▼         ▼
   viewer A  viewer B  viewer C     ← 各自一条 /d?role=ctl
   按键 → relay → 同一条 agent 数据连接 → PTY
   PTY 输出 → 广播给所有 ready 的 viewer
```

- 所以"谁敲都进同一个 shell"，画面天然一致；不需要 diff、不需要操作变换。
- 反过来，两个终端**不是**同一个 PTY（各自 session_id），只是编号可能连号。
- 房间里的一切都是共享的：**谁开的都一样进房间**，两端列表的元素和顺序完全一致。
  "开在谁的机器上"只决定 PTY 跑在哪台机器、以及标签标「自己共享」还是「对方共享」——
  同一条终端，PTY 所在那侧标「自己共享」，另一侧标「对方共享」。这是两端唯一的差别。
- 房间外（个人桌面）没有"共享"这回事：那些终端只有自己看得见，进房间时也不会被搬进来。

### 3.2 快照 + 增量的顺序协议

新 viewer 最怕"历史没到、增量先到"，画面会乱序。协议用三步解决：

```
viewer 连上 /d          relay: 建 Viewer{ready=False, queue=[]}
                        relay → agent: VIEWER_JOINED{data_token,cid}
agent                   取 ring（最近 256KB）→ SESSION_SNAPSHOT{cid,data}
（期间 agent 的输出）      relay: viewer 未 ready → 只进 queue（≤512 条 / ≤8MB）
relay deliver_snapshot  先发快照 → ready=True → 按序放行 queue
```

兜底：`_force_ready` 在 2.5s 后强制放行，避免 agent 卡住时"连上了但永远没画面"。积压超限则 `4009` 断开它——让它重连走快照，比拖死整台 relay 划算。

`ring` 里只有"字节流最近 256KB"，不是终端语义快照。所以整屏重绘依赖 shell 自己（`clear`、vim 重绘）；这也是为什么快照偶尔看起来"缺一点历史"。

### 3.3 四层重连，各管一段

| 断了什么 | 谁发现 | 退避 | 恢复动作 | 幂等键 |
| --- | --- | --- | --- | --- |
| `/ctl` | 客户端 `close` + 心跳 | 600ms → 15s | 重连 → `HELLO` → 重报 `CTL_HOST`/密码 → 900ms 后 `resyncSessions`（**只对自己 owned 的会话重发 SESSION_CREATE**）→ 重开所有 data → 3s 内没收到 `ROOM_OPEN` 就认为房间没了 | `session_id` |
| `/d?role=ctl` | 客户端 `close` | 1.2s 固定 | 重连 → 新的 `VIEWER_JOINED` → 新快照 | `data_token` |
| `/d?role=agent` | 宿主 `close` | 1s → 10s | 重连，PTY 不动，ring 继续累积 | `data_token` |
| `/agent` | 宿主 `close` + 心跳 | 1s → 30s | 重连 → `HELLO` + `SESSION_LIST`（relay 靠它把所有 index 捞回来） | `node` + `session_id` |
| 半开（进程在、链路死） | 双端心跳：10s ping / 40s 无数据 `terminate()`；relay 库级 20s/20s | — | 走正常 close → 重连 | — |
| 房间对方掉线 | relay `_detach_client` | 30s 宽限 | `ROOM_PEER_GONE{grace}` → 重连则 `ROOM_PEER_BACK`；超时 `_close_room` | `room_id` + `client_id` |
| 房间对方掉线（在的人这一侧） | 客户端本地 | 0，按秒递减 | 横幅「对方掉线，正在等他回来 · 还剩 27 秒」；**归零就主动 `ROOM_LEAVE` 并清屏回在线列表**，再补一条 toast「对方 30 秒没有回来，通话已结束」。不等服务端的 `ROOM_CLOSED`；之后服务端那一份即使到了，也不再弹「你已离开通话」 | `room_id` + 本地截止时间 |
| 房间"幽灵"（成员指针失效 / relay 重启丢掉房间但客户端还指着它） | relay 巡检 `_room_sweep`（5s 一轮） | 30s 宽限 | 两端都不在 → 关房；只剩一端在 → 补 `ROOM_PEER_GONE` 让它看到倒计时；`client.room` 指向一间不存在的房间时，在 `_client_room()` 里就地清掉（不改这一步的话，那个人会被永久判成"通话中"） | `room_id` + `client_id` |

**为什么 owned 才重发 SESSION_CREATE**：镜像会话一旦回补，万一 agent 那边已经没了，就等于凭空再造一个 PTY，语义全错。

### 3.4 尺寸权威

- 只有创建者能改 PTY 尺寸：relay 在 `SESSION_RESIZE` 里判断 `channel.creator is not ws` 就丢弃。
- 尺寸变化广播成 `SESSION_RESIZED`，镜像端只改本地锁，不回写。
- 创建者重连时会重发 `SESSION_CREATE`，relay 顺手把 `channel.creator` 换成新 ws，权威自动恢复。
- **缺口**：创建者彻底不回来（关窗/断网超时），这条 PTY 的尺寸就永久冻结在最后一次值（见 P1-7）。

### 3.5 关闭语义（四种"没了"，行为不同）

| 事件 | 谁发起 | 结果 | 标签 |
| --- | --- | --- | --- |
| `SESSION_CLOSE` | **创建者**点 × | relay 摘缓存 → 通知 agent 杀 PTY → `SESSION_CLOSED` 广播 | 所有观看者一起消失 |
| 本端 detach | 遗留路径（UI 已无入口） | 只关自己的 data 通道，PTY 不动，记进 `detached` 防重挂 | 只有本端消失 |
| `SESSION_EXIT` | shell 自己 exit | agent 上报，relay 转发 | 收 `onExit` 后消失 |
| 节点离线 | 网络 | 所有该节点会话 `disconnected`（灰），30s 后仍不在 → 摘标签 | 先灰后删 |
| 房间关闭 | 离开/超时 | 房间内新建的 PTY 全部销毁；借来的（历史遗留路径）不杀 | 整批消失 |

`dropSession` 是"真删除"的唯一入口：清 sessions/bySessionId/缓冲/owned 记录，再 `onRemoved`。渲染层的"灰标签"只是 state，不删。

**房间里只有创建者能关**：别人的共享终端在本侧不显示 ×（`closeSession` 里也有一道判断，快捷键走不到）。
理由很直接——两端列表必须一致，任何一侧能"单方面撤掉"都会让列表对不上。
`RelayClient.close()` 里对非 owned 会话仍保留 `detach` 分支（只撤画面、不杀 PTY），
但现在 UI 不再提供这个入口；`detached` 会在 ctl 重连时清空，属于遗留路径。

### 3.6 背压：五处队列，各有各的丢法

| 位置 | 阈值 | 超了怎么办 |
| --- | --- | --- |
| 宿主 PTY 读 → 待发队列 | 4MB 暂停读，512KB 恢复 | 超过 8MB 丢最老的 |
| 宿主 ws 发送 | `bufferedAmount > 512KB` | 20ms 后再试（不丢，靠 PTY 暂停） |
| relay viewer 队列（快照前） | 512 条 / 8MB | `4009` 断开该 viewer |
| 客户端主进程缓冲（xterm 未挂载） | 1MB | 从头部丢 |
| 客户端 → 渲染层 | 每 leaf 每帧一次，攒 64KB | 合并发送，不丢 |

### 3.7 标签状态机

```
connecting ──SESSION_CREATED──▶ active ──ctl/data 断──▶ disconnected ──回来──▶ active
     │                            │
     │                            ├──SESSION_EXIT/CLOSED──▶ 移除
     └──create 失败──▶ 移除        └──node 30s 不回来──▶ 移除
```

标签的默认标题是 `终端 N`（`tabTitle(index)`）；relay 上存过名字（`Session.title`）时以它为准（§3.8），此时 `renamed=true`，replay 来的编号不再覆盖它。房间里再叠一个「自己共享 / 对方共享」的角标（按 `session.node === 我的宿主 node` 算）。

### 3.8 标签名字：relay 是唯一权威

名字和大编号一样，只有一份真值，放在 relay：

```
Session.title        ≤24 字，清洗掉控制字符、折叠空白
信令 SESSION_RENAME  {session_id, title}
权限                 _session_visible —— 「看不见这个终端」的人「也改不了它」
广播                 改完 _save_state()，给所有看得见它的人各推一条（含发起者自己）
列表                 decorate_sessions 每行补 title；重连/新加入/relay 重启都靠它对齐
```

客户端刻意**不做本地乐观更新**：`rename()` 只发意图，标题等 `SESSION_RENAME` 回执再落。
理由和编号一样——两边各写一份，迟早出现"我这里是「构建日志」，他那里还是「终端 4」"。

标题优先级（三处渲染路径必须一致）：**relay 回执 / 列表带的 title > 本机 `readTabStore` 记忆 > `终端 N`**。
实现时踩到的坑：启动快照（`snapshotSessions()`）这条路径漏了 title，重连回来的端会退回「终端 N」，
而另一端正显示新名字 —— 三处（`applySnapshot` / `onAdopted` / `onRenamed`）现在共用同一套优先级。


---

## 4. 还有啥你没想到的

按严重度排。**P0 是"现在就能造成实际损害"的，P1 是"会用得难受"，P2 是"迟早要还的债"，D 是"明确的设计取舍，不是 bug"。**

### P0-1 写权限没有服务端裁决

`readOnly` 只在 `RelayClient.write/resize` 里 early-return，是**本机礼貌**。数据面上 `role=ctl` 只要可见就能写，relay 不看任何"这个 viewer 能不能写"。

后果：房间里"共享"= 同权，对方可以随时在你的 shell 里敲 `rm -rf`；一个改过的客户端（或 DevTools 里 `window.rpty`）可以绕过只读。房间外的个人终端不受影响（只有自己可见），但"我开了共享给你看"和"我授权你操作"在房间里被合并成了一件事。

改法：`Session` 上加 `writable_by` 策略（`owner` / `room-all` / `room-readonly`），`handle_data` 在 viewer 侧对**入站字节**做一次校验；`SESSION_CREATE` 带 `mode`，UI 上"共享"与"可写共享"分开。

### P0-2 单 token + node 可冒充

`RPty_TOKEN` 是 agent 与 ctl 共用的**同一个**共享密钥，放在 query string 里。知道它的人可以：

1. `wss://…/agent?node=e2e&token=…` 上线，`handle_agent` 会**顶掉真宿主的连接**（"节点重连，顶掉旧连接"）；
2. 伪造 `SESSION_LIST` / `SESSION_CREATED`，让所有人的列表出现假终端；
3. 以任意 `client` 身份连 `/ctl`，只要可见性判据过得去就能看。

缓解：per-node token（`node → token` 映射，relay 校验 `node` 与 token 绑定）；或 client 侧使用短期票据（relay 签，5 分钟有效）。当前阶段如果只给朋友用，风险可接受，但**要写进文档**，别当它不存在。

顺带两点：token 在 URL 里，反向代理的 access log 会落盘；`/healthz` 完全未鉴权，公开了所有客户端名、宿主名、平台、在线状态和会话数。

### P0-3 密码是"敲门即开"，没有失败限制

- 所有人默认 `admin123`（用户明确要的"开箱能连"）。
- `ROOM_JOIN` 失败只回一句 `bad_password`，**没有次数限制、没有退避、没有锁定**，公网可无限试。
- 密码明文存在客户端 `<userData>/client-password`（0600），relay 只存 PBKDF2(120k)。这是有意的取舍（客户端得把明文发上去才能让人进），但意味着**本机磁盘 = 别人的门票**。

改法：relay 侧按 `(client_id, peer_id)` 计数，1 分钟 5 次后 30s 冷却；首启把密码设成随机 6 位并强制展示一次；密码框里加"已试 N 次"的提示。

### P0-4 状态文件丢了 = 隐私降级成"默认放行"

`_load_state` 读不到文件只打一行 warning 就继续启动。此后：`rooms` 空 → 所有房间会话的 `room` 不存在 → `_session_visible` 走"无主"分支 → **谁托管这台机器，谁就能看见**。文件损坏、`/data` 没挂、容器重建都会触发。

改法：fail-closed——`rooms` 非空但读不出来时拒绝启动；或者"没有任何状态的会话一律不可见，直到宿主重新上报并确认归属"。

### P1-5 一个慢 viewer 拖住整条通道（队头阻塞）

`handle_data` 的 agent 循环里，对每个 viewer **`await ws.send(chunk)` 串行**。websockets 在写缓冲高水位时会 await drain，于是一个卡住的 viewer 会让同一 PTY 的其他 viewer 一起卡。`VIEWER_QUEUE_*` 那套限流只在 **ready 之前**生效，ready 之后没有队列也没有丢弃策略。

改法：每 viewer 一个 sender task + `asyncio.Queue(maxsize=64)`，满了直接丢（终端流本来就可丢，重连走快照）；agent 循环只 `put_nowait`。

### P1-6 「离开通话」= 立刻杀 PTY，没有后悔药

`ROOM_LEAVE` → `_close_room` → 房间里新建的 PTY 全部 `SESSION_CLOSE`。误点一下，vim 里没保存的东西就没了。30s 宽限只对"断线"生效，对"主动离开"不生效。

改法：主动离开时把房间内终端**转成离开者的桌面终端**（`room=""`、`owner=leaver`，编号落到 `owner:` 域继续用），而不是销毁；或者给一个 10s 的"撤销"。

### P1-7 创建者走了，剩下的人改不了尺寸

`channel.creator` 指向一条 ws；创建者关窗/长时间离线后，其他 viewer 的 resize 全被静默丢弃（`LOG.debug` 级别，用户看不到）。表现是 vim 全屏后画面错位，怎么拖窗口都不对。

改法：creator 的 ws 关闭时把权威移交给"房间里最早加入的那个 viewer"；`SESSION_CREATED` 里带上 `creator` 标识，客户端 UI 显示"尺寸由对方控制"。

### P1-8 「关窗即退」会把别人的终端一起带走

宿主 sidecar 的生命周期贴着主进程：关窗 → `HOST_EXIT` → 这台机器上所有 PTY 结束。如果其中有一条正被你朋友在房间里看着，他那边会瞬间黑屏。

这是"一个包 = 控制端 + 宿主"的代价，不是 bug，但**需要一次显式确认**：关窗时若有"存在其他 viewer 的会话"，弹一句"这台机器上还有 N 条终端被别人看着，关掉会一起结束"。

### P1-9 三层会话上限各说各话

| 位置 | 值 | 文案 |
| --- | --- | --- |
| renderer `MAX_SESSIONS` | 20 | 最多 20 个终端 |
| `RelayClient.create` | 20 | 已达 20 个会话上限 |
| 宿主 `MAX_SESSIONS` | 32 | 会话数超过上限 |
| relay | 无 | — |

而且 renderer 的 20 是**当前视图**里的数量（切设备会 `dropAllSessions`），不是全局。用户可能"在自己桌面开满 20、切到对方机器又一个都开不了"却看不到原因。

改法：上限由 relay 在 `HELLO` 里下发（`limits:{sessions, clients}`），三处读同一个值。

### P1-10 标签持久化只有一个 `mine` 桶

`localStorage['rpty.tabs.v2']` 的结构本来是 `Record<device, {items,active}>`，但 `persistTabs` 只写 `store['mine']`，`applySnapshot` 也只读 `store['mine']`。于是：先去 A 机器、再去 B 机器，A 的历史标题（和用户改的名字）被 B 覆盖。

改法：key 用 `node:<nodeId>`（个人桌面按机器分），房间不落盘（现在就是对的）。

### P1-11 标签名的寿命仍绑在 PTY 上（只是不再绑在本机）

名字现在存在 relay（`Session.title`），换端重连、relay 重启、两端同时看着都是同一个值——这部分已经解决（§3.8）。
但 **PTY 一没，`sessions` 里那条记录连同 title 一起消失**：下次再开是全新的 `session_id`，名字回到 `终端 N`。

所以准确的语义是：**改名能跨客户端、跨 relay 重启，但不能跨 PTY 死亡**。用户仍然会觉得"我明明改过"。

两条路：要么承认这个语义（UI 上别暗示会记住），要么把名字挂到"标签槽位"（`node + index`）而不是会话上 ——
代价是编号被复用时可能张冠李戴。当前是前者。

### P1-12 三套超时没有统一来源

`ROOM_GRACE_SECONDS=30`（relay）、`NODE_GONE_MS=30s`（客户端）、库级 `ping_interval/timeout=20/20`（relay）、客户端心跳 `10s/40s`。数值彼此接近但互不引用，调一个忘一个就会出现"房间还活着、标签已经删了"这类错位。

改法：`HELLO` 里下发 `timers:{roomGrace, nodeGone, heartbeat}`，客户端读服务端值。

### P1-13 编号会一直往上走，不会回收

`scope_seq` 只增不减，且 `next_index` 把落盘值也算进 `known`。结果是：反复开关终端后，你会看到「终端 37」这种号，而不是回到 1。设计上这是"编号不复用"的必然（复用会让旧记录指向新终端），但用户会觉得号在乱跳。

如果在意观感，可以按 `(scope, 存活数)` 做"最小可用号"分配——代价是要维护"已释放号"集合，且重启后容易撞号。**建议保持现状，只在 UI 上不要强调编号是"第几个"。**

### P1-21 幽灵房间：房间的"生"和"死"不在同一个人手上（已兜底）

房间是 relay 内存里的一个对象，成员是两条活连接。但**"这间房该不该活着"没有任何一方拥有权威**：

- relay 重启：房间从状态文件恢复，但宽限计时器不会跟着恢复（定时器在内存里），于是一间 `half` 房可以永远停在 `half`；
- 客户端 `client.room` 指针丢了、或指着一间已经被 pop 掉的房间：这个人被判成"通话中"，别人点他 → `peer_busy`「对方正在私密会话中」，而在线列表上他又显示空闲；
- 反过来，房间还在内存里、两个成员都不认领：谁也进不去，也没人会来关它。

真机上就撞到过这一条：点卡片进房，被回「对方正在私密会话中」，可 `/healthz` 上两个客户端都 `busy:false`。

现在有两层兜底：
1. `_client_room()` 读到不存在的 `room` 就地清空指针（自愈，顺手把卡片状态改回空闲）；
2. `_room_sweep()` 每 5s 数一遍"真正还挂着这间房的在线客户端"：0 个 → 进宽限后关房；1 个 → 补一条 `ROOM_PEER_GONE` 让在的人看到倒计时；2 个 → 什么都不做。

还没解决的是**谁有资格宣布房间死亡**：现在是"谁最后断、谁来关"，relay 重启后的房间靠巡检补刀，仍然存在最长 `5s + 30s` 的错误窗口（这期间有人点进来会被拒）。

### P2-14 relay 是 2027 行单文件

`Relay` 一个类里塞了：鉴权、HTTP、状态落盘、可见性、房间、发号、改名、节点处理、控制端处理、数据面、快照投递。修改任何一块都要读整个文件；测试靠 `FakeWS` 驱动，没有单元级的分层。

拆法（不动行为）：`state.py`（实体+落盘）、`visibility.py`（纯函数，最好测）、`rooms.py`、`numbering.py`、`transport.py`。`_session_visible` 这种纯函数抽出来之后，隐私相关的回归测试会好写很多。

### P2-15 `Room.borrowed` 已成死路径

"借用（把桌面上的终端搬进房间）"的逻辑已经删了，但 `borrowed` 字段、`_close_room` 里的归还分支、`_load_state` 的读取都还在，还有测试在跑这条路径。读代码的人会以为"进房会搬终端"，正好是上一轮踩过的坑。

建议：要么删干净（连同测试），要么在字段上写清"历史兼容，新流程不再写入"。

### P2-16 协议没有版本协商

`HELLO` 里硬编码 `"version": "1.4.0"`，而 app 是 `0.1.0`；客户端不读、不校验。字段全靠约定（比如 `platform`、`target` 都是后加的，老 relay 直接忽略）。

改法：`HELLO` 带 `caps:["platform","room-all-shared",...]`，客户端按能力降级并在 UI 上提示"服务端版本过旧"。

### P2-17 三份"真值"，靠隐式约定对齐

| 真值 | 在哪 | 谁信它 |
| --- | --- | --- |
| 会话是否存在 / 编号 | relay `sessions` + `node.last_list` | 所有人 |
| 我开过哪些会话 | 客户端 `owned-sessions.json` | 只在 relay 丢归属时兜底 |
| 屏幕上有什么 | 宿主 ring | 新 viewer 的快照 |

三者都能"部分正确"。现在靠代码里的注释维持秩序，没有一份文档级的**权威顺序**。建议在 §3 里固化：**存在性以 relay 为准、内容以宿主为准、归属在 relay 丢失时降级到本地记录并在下一次认领里自愈**。

### P2-18 可观测性几乎为零

只有 `/healthz` 一份快照和 `docker logs` 里的中文日志。没有 metrics（连接数、viewer 队列深度、丢字节数）、没有事件流（谁在什么时候进了谁的房间、被拒了几次）、没有 trace id。排查"为什么他看不见"只能靠 `grep 房间|认领`。

最小可用版：`/healthz` 加上 `viewer_queue_max`、`dropped_bytes`、`rejected_joins`；每次开房/关房/拒绝写一行结构化 JSON（`{"ev":"room_open","room":...,"a":...,"b":...}`）。

### P2-19 单 relay，没有 HA

relay 挂了 = 所有连接断、所有房间关（30s 后 PTY 销毁）。当前架构里 relay 是**唯一**的协调者，无法多实例（状态在内存 + 单文件）。

这是规模决定的（10 客户端、一台 2C1.6G），但要知道：**它现在是单点**。真要 HA，得把状态挪到外部（Redis/PG）+ 房间归属做成租约，属于换架构而不是加机器。

### P2-20 Windows 零验证、arm64 未签名、无自动更新

`session.ts` 里 `powershell.exe`、命名管道、`conpty` 的分支都写了，但从未在 Windows 上跑过；`release/mac-arm64/rpty.app` 没签名；升级靠手动装包（`Sparkle 2` 讨论过没落地）。

### P2-21 终端代理的三个边界（用户已知，但要知道）

1. **只对新 PTY 生效**：改设置不动已经在跑的 shell，用户可能以为"开了就好"。
2. **跨机要手填局域网地址**：在 A 机设的 `127.0.0.1:7897` 对 B 机的 PTY 毫无意义（指的是 B 自己）。
   面板里写了这句，但没法替他打通 A 的 Clash —— 需要 A 允许局域网连接 + B 填 A 的地址。
3. **只管 PTY，不管 rpty 自己**：`wss://rpty.zhaojian.xin` 走系统网络。真要代理 WS，
   得在 main 里给 `ws` 配 agent / 或做本地转发 —— 本轮没做。

### P2-22 设置文件没有版本号，也没有迁移

`settings.json` 是裸结构 `{proxy:{...}}`，读的时候逐字段兜底，**没有 `version`**。

加第二项设置时如果动了结构（比如收成 `network:{proxy:{...}}`），老用户的文件不会被迁移，只会静默回落默认值：
面板里开关还是"已开启"，终端却直连了 —— 这类"看起来设了、其实没生效"最难查。

改法：写盘带 `version: 1`，读时按版本升级；或者 `loadSettings` 里做一次"能读多少读多少 + 写回规整"。

### D-22 明确的设计取舍（不是 bug，但要知道）

| 取舍 | 现状 | 代价 |
| --- | --- | --- |
| relay 看得到明文终端 | 不加密、不落盘、不进日志 | 信任云主机；合规场景不适用 |
| 房间固定 1:1 | `Room.members[2]` | 多人协作要重做数据模型（不是加个字段） |
| 密码 = 进门，不是分级授权 | 一对客户端一个密码 | 没有"只读访客"这种角色 |
| 标签不是事实 | 列表才是；关终端留灰标签 | 用户可能对着灰标签敲字 |
| 编号不复用 | `scope_seq` 只增 | 号码会变大（P1-13） |
| 已有终端不进房间 | `_open_room` 从空开始 | 进房看不到自己在桌面上开过的东西（有意为之） |
| 无"对方同意" | 密码对了直接建房 | 对方可能正在开会，房间突然出现 |
| 设置是客户端本地的 | `<userData>/settings.json`，不上 relay | 换台机器要重设；代理地址的含义跟着机器走（§1.8） |
| 标签名存在 relay 上 | `Session.title` | 名字随 PTY 消失（P1-11）；要"永久记住"得换锚点 |

---

## 5. 如果只改三件事

1. **写权限下发到服务端**（P0-1）：`SESSION_CREATE{mode}` + 数据面 viewer 入站校验。这是"共享"语义从"能看"变成"能操作"的必要条件，也是现在最容易被误解的地方。
2. **node 级 token 或票据**（P0-2）：至少让"知道 token 就能顶掉任何宿主"这件事不成立。
3. **慢 viewer 改成独立发送队列**（P1-5）：一个卡住的客户端不该让整个房间卡住；这一改同时让 `VIEWER_QUEUE_*` 那套逻辑从"只在 ready 前"变成"全程有效"。

再往后：密码失败限流（P0-3）、状态文件 fail-closed（P0-4）、离开房间不杀 PTY（P1-6）、上限/超时由 relay 下发（P1-9、P1-12）。

---

## 6. 附录

### 6.1 文件地图

```
server/relay.py                     2027  中继：鉴权/在线表/可见性/发号/房间/数据面/落盘
tests/test_relay.py                 1164  56 个用例，FakeWS 驱动，覆盖串台/房间/可见性/数据面
apps/desktop/src/
  main/index.ts                      477  窗口、菜单、38 条 IPC、profile、sidecar 生命周期
  main/relay-client.ts              1685  信令状态机、会话表、房间、四层重连、改名、心跳
  main/profile.ts                    141  profile 解析/播种（一个目录 = 一个客户端）
  main/password.ts                    52  通话密码（明文 0600，默认 admin123）
  main/store.ts                       74  relay 地址 / token / 只读 / 宿主开关
  main/settings.ts                   124  代理设置（不 import electron，靠 RPTY_USER_DATA）
  main/agent-host.ts                 130  sidecar 拉起、重启退避、日志截断
  agent/agent.ts                     406  /agent 信令、PTY 生命周期、快照、HOST_EXIT
  agent/session.ts                   306  node-pty、ring 256KB、背压、代理环境变量、数据通道重连
  agent/identity.ts                  100  node id / 注册文件 / socket 路径
  agent/local-endpoint.ts            106  ~/.rpty/agents/<node>.sock 上的 whoami
  shared/ipc.ts                      352  38 条 IPC 通道 + 所有跨进程类型
  preload/index.ts                         contextBridge 暴露 window.rpty
  renderer/src/App.tsx              1443  设备列表/房间/标签/设置面板/弹窗/只读/快捷键
  renderer/src/components/*.tsx       551  session-list（含行内改名）、terminal-pane
  renderer/src/screens/*.tsx          379  connect、devices
deploy/                                   Dockerfile / compose / README（含 Linux 打包）
openspec/changes/                         每个功能的变更单（先立 change 再写码）
```

### 6.2 术语

| 词 | 含义 |
| --- | --- |
| 客户端 / client | 一个进程 + 一个 userData 目录 + 一个 `client-id` |
| 宿主 / node / agent | 一台机器上持有 PTY 的 sidecar，`node` 是它的 id |
| 会话 / session | 一个 PTY，`session_id` 全局唯一，`data_token` 是它的数据通道地址 |
| 观看者 / viewer | 一条 `/d?role=ctl` 连接 |
| 房间 / room | 一次一对一通话，`r0007`；成员两人，房间外不可见 |
| 个人桌面 | `session.room == ""`，可见性由 `owner` + 机器决定（房间外） |
| 认领 / claim | 无主会话归给"这台机器的宿主客户端"，需要机器匹配 |
| 编号域 / scope | `room:<id>` 或 `owner:<id>`，各数各的 1..N |
| 自己共享 / 对方共享 | 房间里的角标：PTY 跑在你这台机器 / 跑在对方那台机器 |
| 标签名 / title | 用户给终端起的名字，存在 relay（`Session.title`），两端一致（§3.8） |
| 设置 / settings.json | 客户端本地偏好（目前只有终端代理），不参与同步（§1.8） |
| 终端代理 | 只注入到**新开的 PTY** 的 `HTTP(S)_PROXY`；rpty 自己的 WSS 不走它 |

### 6.3 本地验证命令

```bash
# relay 单元测试（56 个）
/tmp/rpty-venv/bin/python -m unittest discover -s tests

# 生产状态
curl -s https://rpty.zhaojian.xin/healthz | python3 -m json.tool

# 线上房间 / 编号（ECS）
ssh root@8.152.204.58 "python3 -c \"import json;d=json.load(open('/opt/1panel/apps/rpty/data/relay-state.json'));print(d['rooms']);print(d['scope_seq'])\""

# 标签名（relay 落盘的那份）
ssh root@8.152.204.58 "python3 -c \"import json;d=json.load(open('/opt/1panel/apps/rpty/data/relay-state.json'));print(d['titles'])\""

# 设置文件（每端各一份，内容不会一样）
cat ~/Library/Application\ Support/rpty-desktop/settings.json        # mac
ssh zhaojian@192.168.2.2 'cat ~/.config/rpty-desktop/settings.json'  # ubuntu

# 代理是否真的进了终端（在新开的终端里敲）
echo $HTTPS_PROXY; curl -sI -m 8 https://github.com | head -1

# 客户端身份（这台机器）
cat ~/Library/Application\ Support/rpty-desktop/client-id
cat ~/Library/Application\ Support/rpty-desktop/client-name
cat ~/.rpty/agent.json
```

### 6.4 已知未验证 / 未完成

- Windows：代码分支写了，从未构建运行。
- `release/mac-arm64/rpty.app` 未签名。
- 无自动更新（手动装包）。
- 无审计/事件流（`RPty_ROOM_LOG` 提议过，未拍板）。
- 生产 `relay-state.json` 里有历史脏数据（`session_room` 中不在 `room.sessions` 的条目、死会话 `verify-6/7`、`fake-000`）。
- `openspec/changes/one-package-install/tasks.md` 还有两项未勾（Gatekeeper 文档、旧 launchd agent 的移除说明）。
