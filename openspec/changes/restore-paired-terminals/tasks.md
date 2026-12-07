# 任务

- [x] `tab-memory.ts`：`<userData>/pair-terminals.json` 按配对号分桶（标题/编号/机器/尺寸/shell/时间）
- [x] 会话变化节流落盘；配对散场（解除 / `PAIR_CLOSED`）前**同步**落一次
- [x] `RelayStatus.restorable`：清单里还差几条
- [x] `RelayClient.restorePair()`：按清单逐条重开（编号与标题沿用，原机器离线则退回本机）
- [x] IPC `pair:restore` + preload + 设备列表「恢复终端」按钮
- [x] 「离开通话」不再解除配对；解除配对改为设备列表里的显式按钮（带确认）
- [x] `pnpm typecheck` / `build` 通过
- [ ] 真机：开几个终端 → 关客户端 → 重开 → 重新配对 → 「恢复终端」→ 标题/编号对上
- [ ] 提交 + 推送
