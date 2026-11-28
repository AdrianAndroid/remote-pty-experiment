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
