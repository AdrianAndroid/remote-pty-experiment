# 任务

- [x] relay：`SESSION_CREATE` 删除 `private` 分支，房间内一律 `room=<rid>` / `owner=""` / `room:` 编号域
- [x] relay：忽略老客户端带上的 `private` 字段（不报错、不生效）
- [x] tests：把 `test_private_create_in_room_stays_private` 改成「房间内开的终端两端都看得见、编号与顺序一致」
- [x] 客户端：`create()/adopt()` 去掉 private 判定与透传
- [x] 渲染层：房间内按 `index` 排序；标题 `终端 N`；按 `session.node === 我的宿主` 标注「自己共享 / 对方共享」
- [x] 渲染层：房间里只有自己创建的终端显示关闭按钮
- [x] 选机器弹窗文案：共享对方 / 共享自己 + 两端一致说明
- [x] 真机：mac（x64）重打包签名安装，两台机器同房验证「列表与顺序一致、只有标注不同」
- [x] 真机：Ubuntu 就地重打 deb 覆盖安装（保留 client-id）
- [x] 文档：`docs/35-architecture.md` 同步（删除「本机私有终端」语义）

## 验证

- 50 个 relay 用例全绿（`test_room_sessions_are_shared_by_both_sides` 替换了原来的私有终端用例）
- mac x64 重打包签名安装（`/Applications/rpty.app`），Ubuntu 就地重打 deb 覆盖安装（client-id `85190f8f` 未变）
- 生产 relay 已更新并重启（`docker restart rpty-relay`），三端重连正常
