# 任务拆分

## M0 变更与类型
- [ ] 1.1 `shared/ipc.ts`：`HostEntry` / `QueueSettings` / 通道 `queue:hosts-get` `queue:hosts-save` / preload API
- [ ] 1.2 `main/settings.ts`：`queue.sharedStartCommand`（默认 `claude`）、`queue.stallTimeoutMs`（默认 20000）、`queue.showLegacyChat`（默认 false）
- [ ] 1.3 `main/index.ts`：hosts.json 读写，写入后 `chmod 600`

## M1 屏幕层
- [ ] 2.1 `renderer/lib/screen.ts`：`readScreen(leafId, lines)` → rows + inverse + cursor + hash
- [ ] 2.2 识别函数：`hasInputBox` / `hasApproval` / `isBusy` / `hasFailure` / `hasDisconnect`
- [ ] 2.3 `terminal-pane.tsx`：真人按键上报 `markHumanInput()`

## M2 队列引擎
- [ ] 3.1 `renderer/lib/queue-engine.ts`：tick 驱动状态机（send → busy → idle → next）
- [ ] 3.2 多行 bracketed paste；贴完 300ms 再回车
- [ ] 3.3 approval 自动回车（1s 冷却，防连击）
- [ ] 3.4 卡住阈值、失败即停、停止保留、续跑、跳过
- [ ] 3.5 人让位：`isHumanTyping()` 为真时不打字

## M3 UI
- [ ] 4.1 `agent-panel.tsx` 拆壳：head + 页签 + 宽度/折叠
- [ ] 4.2 `agent-queue.tsx`：列表、编辑、上下移、删除、开始/停止、发送记录
- [ ] 4.3 `agent-hosts.tsx`：列表 + 表单 + 恢复
- [ ] 4.4 `agent-chat.tsx`：v1 内容迁出，受 `showLegacyChat` 控制
- [ ] 4.5 `styles.css`：新页签与列表样式

## M4 验收（直接在客户端里操作真实终端）
- [ ] 5.1 构建装包，覆盖 `/Applications/rpty.app`
- [ ] 5.2 普通 shell 里跑 3 条队列，验证逐条、不抢话、停止即停
- [ ] 5.3 approval 自动应答（造一个 y/n 提示）
- [ ] 5.4 主机本增删改 + 一键恢复（可指向本机 sshd 或不可达地址验失败分支）
- [ ] 5.5 保留一个运行中的客户端窗口
