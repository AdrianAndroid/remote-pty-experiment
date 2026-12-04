# 任务

## M1 · relay：在线 + 配对 + 可见性；客户端：关房不丢标签

- [x] relay：`Pair` dataclass、`Relay.pairs`、`Client.pair`（连上按 pairs 反查回填）
- [x] relay：`_save_state/_load_state` 只存 `pairs`，**不存终端归属到配对**
- [x] relay：`_session_visible` — owner 有配对且查看者同段配对即可见（数据面 4003 自动跟随）
- [x] relay：`SESSION_CREATE` 支持 `scope=pair`（归属记 owner、编号 `pair:<id>`），老客户端兼容
- [x] relay：`_close_room` 不杀终端、不改归属
- [x] relay：`PAIR_UNPAIR` 删关系 + 请出对方 viewer，PTY 不动
- [x] relay：`SESSION_LIST` 死会话连续 2 次缺席才摘
- [x] relay：`decorate_sessions` 行上带派生出的 `pair`；`clients_summary` 带 `paired`
- [x] 客户端：`SessionAdoptedPayload.pair`、`pair:open/close/unpair`、`relay:pair-closed`
- [x] 客户端：`ROOM_CLOSED` 只清非配对会话；落到配对桌面（对方离线也在）
- [x] 渲染层：tab store v3 分桶（`mine` / `pair:<id>`，v2 迁移）、设备列表常驻配对卡、解除配对入口
- [x] pytest（59 passed）+ `flake8` + `pnpm typecheck` + `pnpm build` 全绿
- [x] 部署 relay 到 `/opt/1panel/apps/rpty`（2026-12-04，bind-mount + restart，未重建镜像）
- [x] 本机重打包并覆盖安装客户端（自签、`pbkdf2Sync` 已进包）
- [ ] 另一台机器（Mac mini）升级客户端 —— 旧协议会被 `password_bad_hash` 拒

## M2 · 宿主本地终端清单：重开按清单重建

- [ ] sidecar 写 `~/.rpty/sessions.json`：`[{sid, title, cwd, cols, rows, shell, updatedAt}]`
- [ ] 客户端退出 / PTY 结束 → 保留清单；用户显式关标签 → 从清单删
- [ ] 重开客户端后配对桌面显示「恢复上次的 N 个终端」，按清单批量重建（新 shell、带 cwd）
- [ ] 清单上限与清理（超过 N 条按最老丢）
- [ ] 真机：关客户端 → 重开 → 一键恢复，标题 / 目录对上
