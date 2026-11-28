# tasks

- [x] `apps/desktop/src/agent/`：Node 版 agent 骨架（relay 连接 + HELLO + 心跳）
- [x] node-pty 开 PTY，OPEN/RESIZE/DATA/CLOSE/EXIT 与 python 版逐条对齐
- [x] 写 `~/.rpty/agents/<node>.json` + `.sock`，保持 `askLocalAgent()` 兼容
- [x] 主进程 fork sidecar；关窗一起退出；崩溃退避重启
- [x] 「这台机器提供终端」开关（默认开，在 rpty 菜单里，勾掉就停 sidecar）
- [x] `package.json`：mac 出 x64 / arm64 两包；deb 去掉 python 依赖
- [x] 干净环境验证：只装一个包 → 卡片可点、能开终端（Ubuntu 192.168.2.2 已实测）
- [ ] 文档：分发给 friends 的 Gatekeeper 说明；`~/bin/macmini/docs/rpty/` 同步
- [ ] Windows 支持（ConPTY 已由 node-pty 承担，尚未构建验证）
- [ ] 卸载/回滚路径：把旧的 launchd Python agent 从文档与安装说明里彻底移掉
