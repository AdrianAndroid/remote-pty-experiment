# 任务

- [x] `server/relay.py`：`_open_room` 不再搬私有终端进房间
- [x] `tests/test_relay.py`：三条借用相关用例改成「不借」语义
- [x] `src/main/relay-client.ts`：房间里 `create` 优先对方的宿主
- [x] `src/renderer/src/App.tsx`：`requestCreate` + `TargetPicker` 选机器弹窗
- [x] `src/renderer/src/styles.css`：`.modal__choice` 样式
- [x] 生产 relay 发版（scp + docker restart），`/healthz` ok
- [x] mac x64 重打包、签名、装到 `/Applications/rpty.app`
- [ ] Ubuntu 台式机的 deb 用同一份代码重打（等下一次全量构建一起做）
- [x] 客户端：重连后等 3 秒 `ROOM_OPEN` 确认，服务端不认这间房就退出房间并清标签
- [x] 生产 relay 清掉遗留的合并房间 r0005（32 条会话 / 30 条借来的），双方回到列表
- [x] 重打包并重装 mac x64，启动后停在「在线客户端」列表
- [ ] 真机点验：点进台式机卡片 → ⌘T → 默认落在对方机器，本机终端不再出现
