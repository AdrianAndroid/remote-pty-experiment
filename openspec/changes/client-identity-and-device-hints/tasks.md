# 任务

- [x] `server/relay.py`：客户端列表增加 `platform`
- [x] `src/shared/ipc.ts`：`ClientInfo.platform`、`PasswordInfo.clientId/clientName`、`IdentityReset` 通道 + 桥接方法
- [x] `src/main/relay-client.ts`：`resetIdentity()`（删 id/名字/归属文件 → 重新生成 → 重连）
- [x] `src/main/index.ts` / `src/preload/index.ts`：IPC 接线
- [x] `src/renderer/src/screens/devices.tsx`：系统标签 + id 短码
- [x] `src/renderer/src/App.tsx`：密码弹窗内「本机身份」区块 + 二次确认的「换一个新身份」
- [x] `src/renderer/src/styles.css`：`.devicecard__badge--os`、`.modal__identity*`、`.btn--ghost/--danger`
- [ ] relay 部署生产（`scp relay.py` + `docker restart rpty-relay`）并确认 `/healthz` 有 platform
- [ ] mac 重新打包安装，真机确认两张卡片能分清、身份区块能显示
- [ ] Ubuntu deb 下次全量构建时一并更新（旧包不含这两项）
