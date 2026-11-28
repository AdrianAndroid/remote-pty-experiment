# 客户端身份要可见、可重置；设备卡片要能一眼分清是哪台机器

## 为什么

1. **认错机器**：Mac mini 上同时挂着 MacBook Pro 和 Ubuntu 台式机的客户端，两张卡片上都写着
   「默认密码」，名字又都是 `zhaojian…`，第二次配对点错了机器 —— 于是 Mac mini 跟 MacBook Pro
   建了房，用户以为自己在跟 Ubuntu 通话，看到的就是「两边不同步」。
2. **身份是黑盒**：客户端 id 存在 `userData/client-id`，装一次固定不变，但界面上完全看不到，
   用户无法确认"这台机器到底是谁"，也没有任何办法在不想重装的情况下换一个干净身份。
3. **半开连接假在线**：relay 重启或 NAT 掉线后，socket 还在、`close` 事件不来，界面停在
   「已连上、还在房间里」的假状态（对应前一条 commit `ab50e7f` 的 ping 看门狗）。

## 改了什么

### 1. 设备卡片能分清机器

- relay 的客户端列表新增 `platform`（宿主的 `darwin` / `linux` / `win32`）。
- 卡片在名字后加系统标签（macOS / Linux / Windows），meta 行末尾补客户端 id 前 8 位。
- 已有信息保留：`N 个终端`、宿主名、「我」「通话中」「默认密码」。

### 2. 本机身份可见、可重置

- `PasswordInfo` 增加 `clientId` / `clientName`，密码弹窗下半部分新增「本机身份」区块，
  显示名字 + id 前 8 位，并用一句话写清语义：**重启、升级安装包都不变；卸载（数据目录一起没了）
  重装就是新客户端，需要重新配对**。
- 新增 IPC `auth:reset-identity` → `RelayClient.resetIdentity()`：删掉 `client-id` /
  `client-name` / `owned-sessions.json`，重新生成 id 与名字，丢掉旧归属记忆，用新身份重连。
  等价于「程序内卸载重装」，二次确认后才执行。

## 影响

- 老客户端不认 `platform`，只是不显示系统标签，不影响配对。
- 重置身份会让 relay 上的旧 id 在宽限期后下线；房间随之关闭，对端回列表，与「卸载重装」一致。
- 服务端改动只有列表字段，向后兼容；发版仍走 `scp relay.py` + `docker restart rpty-relay`。
