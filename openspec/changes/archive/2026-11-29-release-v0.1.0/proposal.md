# 首次公开发布 v0.1.0（三个平台的包）

## 目标

把当前 `main` 的成品打成可直接下载安装的三个包，发到 GitHub Releases，
让"装一个包就能用"这件事对朋友成立，而不是只有本机能跑。

## 平台选择

| 平台 | 为什么是这三个 |
| --- | --- |
| macOS Intel | 本机 Mac mini，日常验收环境 |
| macOS Apple Silicon | MacBook Pro，Apple Silicon 用户占多数 |
| Ubuntu amd64 | 台式机与云主机都是这个组合，deb 是留在这类机器上做宿主的路径 |

**不发 Windows**：代码里有分支，但一次都没构建运行过。发一个没跑过的二进制比不发更糟。

## 产物与验证

| 产物 | 构建机 | 验证 |
| --- | --- | --- |
| `rpty-0.1.0-mac-x64.zip` | 本机 Intel Mac mini | `lipo -archs` = x86_64；`app.asar` 里能查到 `SESSION_RENAME`/`tab__rename`/「终端代理已开启」 |
| `rpty-0.1.0-mac-arm64.zip` | 同上交叉 `--arm64` | `lipo` 主二进制与 `pty.node` 都是 arm64 |
| `rpty-desktop_0.1.0_amd64.deb` | Ubuntu 22.04 云 VM（干净的 clone） | `dpkg-deb --info` 版本/架构正确，`dpkg-deb -x` 出来的 asar 同上 |

上传后从 Releases 逐个 `curl -I` 复核：200 且 Content-Length 与本地文件一致。

## 事故与取舍

- 台式机 Ubuntu（192.168.2.2）在打包中途 host down，deb 改在云 VM 上打；两者都是 Ubuntu 22.04 + 同一份源码，产物等价。
- 用 GitHub 网页发布（Chrome），大文件走页面文件选择器只吃单文件、易断，
  最终是"网页建草稿并发布 + 接口补传资产"的组合；结论写进 tasks.md，下次直接用接口传。
