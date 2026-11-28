# 任务

- [x] `server/relay.py`：`_open_room` 不再搬私有终端进房间
- [x] `tests/test_relay.py`：三条借用相关用例改成「不借」语义
- [x] `src/main/relay-client.ts`：房间里 `create` 优先对方的宿主
- [x] `src/renderer/src/App.tsx`：`requestCreate` + `TargetPicker` 选机器弹窗
- [x] `src/renderer/src/styles.css`：`.modal__choice` 样式
- [x] 生产 relay 发版（scp + docker restart），`/healthz` ok
- [x] mac x64 重打包、签名、装到 `/Applications/rpty.app`
- [ ] Ubuntu 台式机的 deb 用同一份代码重打（等下一次全量构建一起做）
- [ ] 真机点验：点进台式机卡片 → ⌘T → 默认落在对方机器，本机终端不再出现
