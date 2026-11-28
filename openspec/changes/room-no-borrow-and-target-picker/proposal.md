# 点进谁的机器，就在谁的机器上开终端

## 为什么

真机两处硬伤，用户一眼就看出来了：

1. **串台**：第一次在 Mac 上点进台式机的客户端，台式机窗口里冒出了 Mac 上那几个终端
   （终端 37 / 41，跑的是 `zhaojianMacBook-Pro` 的 shell）。relay 日志证明这不是可见性
   过滤失效，而是建房时「把双方已有私有终端搬进房间」——
   `15:53:47 relay 房间 r0005 打开：e06a68da <-> 85190f8f`。
2. **开错机器**：控制端点「新建终端」没有任何选择，直接开在自己的宿主上（本机 shell），
   用户以为在操作对方那台机器；对面看到的是一个「共享」标签，功能半截。

## 改了什么

### 1. 服务端：建房不搬私有终端（`server/relay.py` `_open_room`）

删掉那段「把两人已有的私有终端塞进房间」的循环。房间从空开始，只装房间里新开的终端。
结果：点进对方机器看到的就是对方那台机器，本机原来开着的终端不会跳进来，对方的私有
终端也不会被顺手暴露。`room.borrowed` 与关房时的归还分支保留，只为兼容旧版本建出的房间。

### 2. 主进程：房间里优先开在对方的宿主上（`src/main/relay-client.ts` `create`）

`peer.host` 在线就开在它上面，否则退回自己的宿主。以前是反过来的。

### 3. 渲染层：新建终端先问「在哪台机器上开」（`src/renderer/src/App.tsx`）

房间里两台机器都在线时弹一个选择框：

- **对方的机器 · `<主机名>`**（默认高亮，说明写着「房间里两个人都能看见」）
- **我的这台机器 · `<主机名>`**（说明写着「跑的是本机 shell」）

只有一台可选时不打扰，直接开。

## 验收

- `python -m unittest discover -s tests`：46 passed（原 `test_borrowed_channel_survives_room_close`
  随借用语义一起删除，替换为 `test_room_open_does_not_pull_private_sessions` 与
  `test_room_close_leaves_outside_private_sessions_alone`）。
- `pnpm typecheck` 通过；mac x64 包签名 `codesign --verify --strict --deep` 通过并已安装。
- 生产 relay 已 `scp relay.py` + 重启容器，`/healthz` ok。

## 追加：把可见性从「谁是主人」改成「谁的机器」

真机上还看到「A 机器的窗口里显示 B 机器的终端」，追下去是两处只比客户端 id 的漏洞：

1. `_session_visible` 的私有域只判 `session.owner == client_id` —— 但 owner 记的是客户端，
   终端实际开在 `session.node` 上。历史状态里存在「Mac mini 的主窗口认领了 MacBook Pro
   上的会话」，只比 owner 就把这些终端当成了它的私有终端。
2. 无主会话的旧规则是 `client_id == default_claimant or not default_claimant`：
   没认领者时**对所有人放开**；`decorate_sessions` 又会把任意机器上的孤儿会话
   一次性认给主窗口。于是「主窗口是谁」就等于「谁能看所有机器上的孤儿终端」。

现在的判据是三段式，全部要求「机器对得上」：

- 有主且归属与机器一致 → 只发给 owner；
- 有主但归属与机器不一致（脏数据）→ 不认这条归属，退化成无主处理；
- 无主 → 只发给这台机器的宿主客户端（不再看谁是主窗口，也不再对所有人放开）。

客户端侧再加一道：不在房间里时，跳过 `owner` 不是自己、且非空的任何行 ——
服务端一次误发不该变成界面上的串台。

### 新增回归用例

- `test_orphan_on_another_machine_is_not_claimed`：别的机器上的无主终端不能认领给我；
- `test_owner_on_another_machine_is_not_visible`：脏归属（owner 是我、机器不是我的）也不发给我。
