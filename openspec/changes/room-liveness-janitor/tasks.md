# 任务

- [x] `_client_room()` 失效指针就地清空（自愈）
- [x] `clients_summary()` 的 busy/reconnecting 改走 `_client_room()`，与进房判据统一
- [x] `_room_sweep()` 巡检：0 个在的人 → 宽限后关房；1 个 → 补 `ROOM_PEER_GONE`；2 个 → 不动
- [x] relay `main()` 启动巡检任务，退出时 cancel
- [x] 补 3 个用例（失效指针 / 孤儿房 / 只剩一端），50 → 53 passed
- [x] 部署 ECS 并重启容器；真机复验进出房间正常
- [x] `docs/35-architecture.md`：断线矩阵补"客户端侧倒计时"和"房间幽灵"两行，新增 P1-21
