# 任务

## 1 定位
- [x] 1.1 复现：配对桌面点离开无反应
- [x] 1.2 读 `closeWorkspace` / `closeOrLeaveRef` / `leaveRoom` / `closePair` / `leaveRoomLocal`
- [x] 1.3 确认 `closeWorkspace` 的 `useCallback([])` 捕获旧 `pairOpen`
- [x] 1.4 确认 `closePair` / `leaveRoom` 的早退不重发状态

## 2 修复
- [x] 2.1 `closeWorkspace` 改用 `pairOpenRef.current`
- [x] 2.2 `closePair()` 去掉早退，无条件 `setStatus()`
- [x] 2.3 `leaveRoom()` 去掉早退，无条件 `setStatus()`

## 3 验证
- [x] 3.1 typecheck / 46 + 40 测试全绿
- [x] 3.2 装进 `/Applications`，进配对桌面点「离开 ⌘⇧D」→ 回到设备列表
- [ ] 3.3 通话中（room 内）点离开 → 回到列表（需对端在线后补验）
