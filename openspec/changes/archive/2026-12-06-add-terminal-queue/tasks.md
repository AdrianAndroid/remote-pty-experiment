# 任务拆分

## M0 变更与类型
- [x] 1.1 `shared/ipc.ts`：`HostEntry` / `QueueSettings` / 通道 `queue:hosts-get` `queue:hosts-save` / preload API
- [x] 1.2 `main/settings.ts`：`queue.sharedStartCommand`（默认 `claude`）、`queue.stallTimeoutMs`（默认 20000）、`queue.showLegacyChat`（默认 false）
- [x] 1.3 `main/index.ts`：hosts.json 读写，写入后 `chmod 600`

## M1 屏幕层
- [x] 2.1 `renderer/lib/screen.ts`：`readScreen(leafId, lines)` → rows + inverse + cursor + hash
- [x] 2.2 识别函数：`hasInputBox` / `hasApproval` / `isBusy` / `hasFailure` / `hasDisconnect`
- [x] 2.3 `terminal-pane.tsx`：真人按键上报 `markHumanInput()`

## M2 队列引擎
- [x] 3.1 `renderer/lib/queue-engine.ts`：tick 驱动状态机（send → busy → idle → next）
- [x] 3.2 多行 bracketed paste；贴完 300ms 再回车
- [x] 3.3 approval 自动回车（1s 冷却，防连击）
- [x] 3.4 卡住阈值、失败即停、停止保留、续跑、跳过
- [x] 3.5 人让位：`isHumanTyping()` 为真时不打字

## M3 UI
- [x] 4.1 `agent-panel.tsx` 拆壳：head + 页签 + 宽度/折叠
- [x] 4.2 `agent-queue.tsx`：列表、编辑、上下移、删除、开始/停止、发送记录
- [x] 4.3 `agent-hosts.tsx`：列表 + 表单 + 恢复
- [x] 4.4 `agent-chat.tsx`：v1 内容迁出，受 `showLegacyChat` 控制
- [x] 4.5 `styles.css`：新页签与列表样式

## M4 验收（直接在客户端里操作真实终端）
- [x] 5.1 构建装包，覆盖 `/Applications/rpty.app`
- [x] 5.2 普通 shell 里跑 3 条队列，验证逐条、不抢话、停止即停
- [x] 5.3 approval 自动应答（造一个 y/n 提示）
- [x] 5.4 主机本增删改 + 一键恢复（可指向本机 sshd 或不可达地址验失败分支）
- [x] 5.5 保留一个运行中的客户端窗口

## 实测记录（2026-12-06）

- 本机（宿主 e2e-7c36）普通 shell：三条任务 `echo Q1` / `sleep 3 && echo Q2` / `echo Q3` 依次打完，停在提示符，队列 3/3 完成。
- 判定依据改为「最后一行非空行」：xterm 6 的 `buffer.cursorY` 与窗口对不上（实测 len41/by0/cy0），原先按光标行判定会永远判否。
- 提示符字符集补 `➜`（`(base) ➜ ~`）与 `>`（MyFlicker 的裸输入框）。
- bracketed paste 加了裸打回退：贴进去 700ms 屏幕毫无变化就改裸打，兼容不吃 bracketed paste 的 TUI。
- 对端（MacBook Pro，终端 1 跑 MyFlicker）：写入没有到达对端 PTY —— 键盘直接敲、队列贴、裸打三种方式屏幕都不变，输入框始终为空。待确认对端是否只读。
