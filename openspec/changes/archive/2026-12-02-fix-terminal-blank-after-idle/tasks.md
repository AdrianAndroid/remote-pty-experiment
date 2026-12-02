# 任务

- [x] 数据通道 `open` 先清屏（新增 IPC `session:reset`）再收快照
- [x] 5s 无字节重订阅；连续 2 次空订阅给明确文案，不再无限黑屏
- [x] `data_token` 变化时换 token 重订阅
- [x] `ready()` 时旧 viewer 还挂着且无待灌字节 → 主动重订阅
- [x] 镜像端改成「装得下就居中」，不再一律缩放
- [x] 行列没变不发 `SIGWINCH`；`estimateSize()` 量舞台
- [x] 终端字号/行高取整，侧栏红绿灯留 `no-drag`，隐藏滚动条
- [x] `pnpm typecheck` / `pnpm build` 通过
- [x] 打包 arm64 `.app`、自签、覆盖安装到 `/Applications` 并确认 asar 内含新代码
- [ ] 真机长时间挂机复验（含合盖唤醒）——需要数据通道心跳，见 proposal「已知边界」
