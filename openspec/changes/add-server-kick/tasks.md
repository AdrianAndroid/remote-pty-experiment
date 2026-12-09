# 任务

## 1 relay
- [x] 1.1 禁入名单 `kicked`（key：client id / `node:<id>`，带到期时间）
- [x] 1.2 `CTL_KICK` 信令：关连接 + 写名单 + 回 `KICKED`
- [x] 1.3 控制面 / 节点面 / 数据面三条通道都认名单
- [x] 1.4 握手阶段（`process_request`）就 403，避免日志被敲门刷爆
- [x] 1.5 拒绝日志限流 30 秒一条

## 2 工具
- [x] 2.1 `server/kick.mjs`：`--url --token --client/--node --minutes`

## 3 验证
- [x] 3.1 本地 demo relay：踢不存在的 client → 回 `KICKED`；再用同一 client id 连 → `ERROR kicked` + `4003`
- [x] 3.2 生产：踢 `zhaojiandeMacBook-Pro-e824` + 它那个 client → 节点 online:false、channels 0、日志降到个位数/分钟
- [x] 3.3 `/_dl/app.asar` 瘦身版仍可下载（未受影响）

## 4 双架构打包（2026-12-09）
- [x] 4.1 `build-asar-local.mjs`：node-pty 只留 `prebuilds/darwin-{x64,arm64}`，删 build/ 与源码
- [x] 4.2 打包前清空 `app.asar.unpacked`（asar 只加不删，旧 build 会一直跟着）
- [x] 4.3 本机（Intel）实测：终端正常起来，走 `prebuilds/darwin-x64`
- [x] 4.4 载荷改为 `rpty-payload.zip`（asar + unpacked，471KB），已上传 `/_dl/`
