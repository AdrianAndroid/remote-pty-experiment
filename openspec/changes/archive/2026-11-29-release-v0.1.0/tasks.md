# 任务

- [x] mac x64：`electron-vite build` + `electron-builder --mac dir --x64` + 自签 + `ditto` 打 zip
- [x] mac arm64：同上前提下 `--arm64`，`lipo -archs` 校验主二进制与 `node-pty`
- [x] linux amd64：云 VM 上 clone `main`，`npm install` 后 `electron-builder --linux deb`
- [x] 三份 `app.asar` 里核对本版才有的字符串（防止打进旧包）
- [x] 建 tag `v0.1.0` 指向 `4fc666a`，发布 release（标题 + markdown 说明 + 三份 sha256）
- [x] 三份资产上传（网页 + 接口补传），`curl -I` 复核 200 与字节数
- [x] README 加下载入口、docs/35 加 §0.2 发布快照
- [ ] 台式机 Ubuntu 回来后用同一份 deb 覆盖安装（等机器上线）
- [ ] Windows 包（未构建验证过，明确不做，等真要做时单独立变更）
