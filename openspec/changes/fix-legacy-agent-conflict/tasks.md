# 任务

## 1. relay 侧
- [x] 1.1 `process_request` 读 User-Agent，`Python/` 开头的一律 403
- [x] 1.2 `/agent` 与 `/d/...` 都覆盖，`/healthz` 不拦
- [x] 1.3 拒绝日志接 `_kick_warn` 限流（30 秒一条）
- [x] 1.4 部署到生产 relay 并验证：`顶掉旧连接` 归零

## 2. 客户端侧
- [x] 2.1 `write()` 通道没开时进补发队列（3 秒 / 4KB 上限）
- [x] 2.2 数据通道 `open` 时补发，过期的丢弃
- [x] 2.3 重新打包、签名、安装、重启客户端

## 3. 对端清理
- [x] 3.1 经共享终端定位老 agent：`launchctl list | grep rpty` 显示
      `xin.zhaojian.rpty-agent`，`ppid=1`（LaunchAgent 拉起，杀了会被重开）
- [x] 3.2 `launchctl bootout gui/$(id -u)/xin.zhaojian.rpty-agent`，
      plist 改名为 `*.plist.off`，再 `pkill -f rpty_agent.py`
- [x] 3.3 复核：`pgrep -f rpty_agent.py` 为空，relay 侧「老协议拒绝」「顶掉旧连接」连续 30 秒为 0

## 4. 验收
- [x] 4.1 共享终端 `echo RTY-OK-2; uname -m; hostname` 一行不丢、输出 `arm64` + 对端主机名
- [x] 4.2 回车稳定生效，提示符正常回显
- [ ] 4.3 对端覆盖安装新构建后复测（用户稍后自行覆盖安装）
