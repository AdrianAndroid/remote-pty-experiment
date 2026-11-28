# 幽灵房间：成员指针自愈 + 房间活性巡检

## 问题（真机撞到）

点一张客户端卡片 → 输密码 → 被回「对方正在私密会话中」，可 `/healthz` 上两个客户端
都是 `busy:false`，谁也进不去、也没有房间可以离开。

根因是房间的"生"和"死"不在同一处：

1. 房间存在于 relay 内存 + 状态文件，但**宽限计时器只在内存**。relay 重启把房间恢复回来时，
   没有任何人会替它计时 —— 一间 `half` 房可以永远停在 `half`。
2. `client.room` 是普通字段，房间被 pop 掉时如果那个客户端不在场（或对象已经换了一个），
   指针就留了下来。指针指向不存在的房间时 `_handle_room_join` 仍会判它 `peer_busy`，
   而卡片上算 busy 用的是 `self.rooms.get(client.room)` —— 显示空闲。两处判据分叉。

## 改成什么

1. `_client_room()`：指针指向不存在的房间时就地清空（`client.room = ""），顺手把卡片状态改回空闲。
   `clients_summary()` 的 busy/reconnecting 也改走 `_client_room()`，让"显示"和"能不能进"用同一份判据。
2. `_room_sweep()`：relay 里每 5s 一轮巡检，按"真正还挂着这间房的在线客户端数"决定：
   - 2 个 → 什么都不做；
   - 1 个 → 置 `half` 并补一条 `ROOM_PEER_GONE{grace}`，让在的人看到倒计时；
   - 0 个 → 进宽限，宽限结束由既有的 `_close_room('peer_timeout')` 收掉。
   巡检自己抛异常只记日志，不允许带崩 relay。

## 不做

- 不引入"房间租约"或外部存储（那是 HA 方案，见 `docs/35-architecture.md` P2-19）。
- 不改宽限时长（仍 30s），不改 `ROOM_CLOSED` 的语义。

## 验收

- `test_stale_room_pointer_does_not_block_join`：失效指针不挡建房，卡片不算 busy。
- `test_room_sweep_closes_orphan_room`：没人认领的房间在宽限后被收掉。
- `test_room_sweep_flags_half_when_one_side_missing`：只剩一端时补 `ROOM_PEER_GONE`。
- 真机：relay 重启后两个客户端重连回同一间房；杀掉一端 → 另一端倒计时 30s → 自动回列表。
