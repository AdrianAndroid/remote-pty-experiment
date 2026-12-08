# 离开按钮退不出去

## 现象

在配对桌面点「离开」（⌘⇧D）或点「设备列表」，有时什么都不发生，界面停在空荡荡的工作区，只能重启客户端。

## 根因（两条，各自都够单独触发）

1. **渲染层闭包过期**：`App.tsx` 的 `closeWorkspace` 是 `useCallback(..., [])`，函数体里读的 `pairOpen` 是首次渲染时那个 `false`。等真的进了配对桌面再点离开，`closePair()` 压根没被调用，主进程仍处配对模式，`status.pairOpen` 一直为 true，界面条件 `!room && !privateNode && !pairOpen` 不成立 → 卡住。
2. **主进程早退**：`relay-client.ts` 的 `closePair()` 第一行 `if (!this.pairOpen) return`，`leaveRoom()` 第一行 `if (!this.room) return`。只要本地状态已经先一步清干净、而渲染层还挂着旧的状态快照，IPC 就直接返回、也不重发状态，界面拿不到「truths」，同样卡住。

## 改成什么

- `closeWorkspace` 读 `pairOpenRef.current`（这个 ref 每次渲染都同步），不再依赖闭包里的旧值。
- `closePair()` / `leaveRoom()` 去掉早退：本地有就清，清完**无条件 `setStatus()`** 上报一次。离开是幂等的，重复调用不该无声失败。

## 红线

- 离开只撤画面，宿主上的 PTY 不杀、不 detach 别人的终端。
- 不能为了「一定退得出去」而把 relay 断掉。
