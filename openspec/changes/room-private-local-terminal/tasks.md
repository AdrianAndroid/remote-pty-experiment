# 任务

- [x] `server/relay.py`：`SESSION_CREATE` 认 `private`，私有会话不进房间、挂创建者、按 owner 域定号
- [x] `tests/test_relay.py`：`test_private_create_in_room_stays_private`（50 passed）
- [x] `src/main/relay-client.ts`：`create()` 里判定 `isPrivate` 并随信令发出；`RemoteSession.private`
- [x] `src/shared/ipc.ts` / `src/main/index.ts`：`SessionAdoptedPayload.private` 透传
- [x] `src/renderer/src/App.tsx`：`tabTitle()`（本机 N / 终端 N）、快照/接养/改号三处统一
- [x] 选机器弹窗文案改成「开在对方 = 共享；开在本机 = 只你自己看得见」
- [x] relay 部署生产 + mac 重新打包安装
- [ ] Ubuntu deb 下次全量构建时更新（旧包不带 `private`，那边开的本机终端仍会被共享）
