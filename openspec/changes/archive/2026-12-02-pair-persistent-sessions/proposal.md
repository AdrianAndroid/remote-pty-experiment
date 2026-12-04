# 持久配对（pair）：relay 只做在线 + 配对 + 转发，终端归宿主

## 为什么

现在的生命周期是「房间即终端生命周期」：房间里开的终端挂在 room 上，散场时
`_close_room` 会 pop session、给宿主发 `SESSION_CLOSE`、关数据通道；客户端收到
`ROOM_CLOSED` 还会 `dropAllSessions()` 把标签全清。配一次对、散场之后所有终端都没了。

但按产品定位，**relay 只该做三件事**：谁在线 · 谁和谁配了对 · 字节往哪转发。
它不该存"这条终端属于哪段配对"这类业务状态 —— 那是上一版方案（`Session.pair` /
`creator` / 关房不销毁特殊分支 / `session_pair` 落盘）的过度设计，已废弃。

目标模型：

- **终端属于宿主**（sidecar 里的 PTY）。relay 只记 `session_id → node/token/owner/编号`，
  宿主上报就活着、不再上报就摘掉；relay 重启不重建终端。
- **配对是一条记录**（两个 client id + 名字），作用只有两个：
  1. 可见性：owner 现在和谁配着，对方就能看到他的终端（与房间、节点无关）；
  2. 免密进入配对桌面。
- **房间只是"现在在通话"**：关房不杀任何 PTY，也不改任何会话字段。
- **重开就重开**：不追求 PTY 跨客户端退出存活。终端清单（名字/编号/目录）记在宿主本地，
  重开客户端时按清单重建新 shell。

## 方案（配对号是终端的父键）

- `pairId = "p" + sha256(sorted([cidA, cidB]))[:12]`：两个永久 client id 组成一个唯一配对号。
- 每条终端记录带 `pair`：建房时把两边**所有**终端的 `pair` 一次性挂到新配对号上
  （谁开的另记 `owner`，只用于标签角标）；之后新建的在 `SESSION_CREATE` 里挂
  （新客户端带 `scope=pair`，老客户端沿用旧语义，兼容期）。
- 可见性（`_session_visible` 唯一判据，数据面 `/d` 的 4003 自动跟随）：
  `session.pair` 存在 → 只有这段配对的成员能看；**配对号在 `pairs` 里查不到 = 记录作废**。
  其余走 room / owner / 无主 的老规则。
- **Room 折叠进 Pair**：模型只剩 `Pair{members, active, state}`，`Client.room` 就是 pairId；
  对外信令仍是 ROOM_*（客户端契约），内部不再有 Room 对象。/ `client.room` 存的是 pairId。
- `_close_call`（原关房）：只把 `Pair.active=False` 并通知双方，终端一个字段都不动。
- 通话态不跨重启：进程刚起没人真的在通话中，避免在线列表谎报"通话中"。
- `PAIR_UNPAIR`：删配对号 → 挂在上面的终端一起**作废**（`_retire_session`：
  通知宿主关 PTY、关数据通道、摘缓存与记录）。「找不到就视为没有记录」不是偷偷留着。
- 启动时 `_prune_orphan_sessions()`：父键已失效的记录直接作废。
- `SESSION_LIST` 里宿主连续 2 次不报的会话也走同一个 `_retire_session`。
- 瘦身：删掉 `room.borrowed` / 无主认领（claimed/claimant/default_claimant）/
  `pairs_summary` / `session_room` / 旧 `pair_removed`·`invite_removed` 兼容分支，
  relay 从 2285 行降到 2049 行。
- 落盘：多了 `pairs` / `session_pair`；房间那套兜底照旧。
- 客户端：`ROOM_CLOSED` 不再清屏，落到「配对桌面」（对方离线也在）；tab store v3
  按 `mine` / `pair:<id>` 分桶；设备列表常驻「已配对」卡；解除配对要二次确认。

## 效果

- 两端配对后：彼此宿主机上的终端长期互见，散场 / 重开客户端标签都回来；
- relay 里 `session.pair` 就是父键：配对号在 `pairs` 里查不到，记录直接作废，不留孤儿；
- 解除配对：配对号作废 → 挂在上面的终端一起结束（PTY 关闭），不是偷偷留着。

## 已知边界

- 不追求 PTY 跨客户端退出存活：关掉客户端，这台机器上的终端结束（docs/35 P1-8 不变）。
  重开时按宿主本地清单重建新 shell（M2）。
- 重开客户端后，relay 里的 `session_id` 是新的，编号从 1 重新数 —— 标题/顺序靠本地清单恢复。
- 旧客户端 + 新 relay：老客户端不带 `scope=pair`，仍走 room 语义（关房销毁），属可接受过渡。
- 隐私面变大：配对后对方能长期看到你宿主机上的终端（离线也在），靠「解除配对」收缩。
