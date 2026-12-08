# 任务

## 1. 协议：输出帧带序号

- [x] 1.1 `agent/session.ts`：每块输出发 `[kind:1][seq_start:uint64BE][payload]`，`outSeq` 累加
- [x] 1.2 `agent/session.ts`：`snapshotBase()` 返回当前 `outSeq`；`requestRepaint()` 用 resize 抖一次触发 SIGWINCH
- [x] 1.3 `agent/agent.ts`：`VIEWER_JOINED` 回 `SESSION_SNAPSHOT{seq, cols, rows, data:''}`，紧跟 `requestRepaint()`
- [x] 1.4 `server/relay.py`：`deliver_snapshot` 先把 `{type:'SNAPSHOT', seq, cols, rows}` 以文本帧发给该 viewer，再放行排队的增量
- [x] 1.5 `server/relay.py`：viewer 发来 `{"type":"RESYNC"}` 时，清空该 viewer 队列、`ready=False`，重新发 `VIEWER_JOINED`

## 2. 客户端：按序号消费

- [x] 2.1 `main/relay-client.ts`：解析 9 字节头，`lastSeq` 落 session
- [x] 2.2 收到 `seq_start < lastSeq`：裁掉重叠前缀再写；完全覆盖就丢弃
- [x] 2.3 收到 `seq_start > lastSeq`：判为跳号，发 `RESYNC`，在快照到之前丢弃增量
- [x] 2.4 收到 `SNAPSHOT` 文本帧：先 resize 到 cols/rows；**画过内容的（按 sessionId 记）绝不清屏**，只把 `lastSeq` 往前推，全新画面才 `onReset`
- [x] 2.5 数据通道永远用全新订阅（不再带 `resume=1`），删掉 `everAttached` / `emptyRetries` / `snapshotTimer` 那套启发式

## 3. 输入不再静默缓存

- [x] 3.1 `write()`：通道没开就丢弃，不再进 `pending`（保留创建后 1 秒内的短窗缓冲）
- [x] 3.2 数据通道断开时，用 `onState(leafId,'disconnected','连接中断，输入已暂停')` 让界面说实话

## 4. 验收

- [x] 4.1 镜像终端敲 `echo mirror123`：只出现一次，输出与命令对应
- [x] 4.2 镜像终端连续 `ls` 两次：两份列表内容不同、不重复堆叠
- [x] 4.3 断网 3 秒再恢复：画面不重叠、输入不重复
- [x] 4.4 新开一个镜像标签：清屏后由应用自己重画一屏，无残字
- [x] 4.5 探针日志里同一 leafId 不再出现相同长度连续帧（重复投递归零）
- [x] 4.6 `pnpm test` + `pnpm test:regression` 通过
- [ ] 4.7 移除临时探针（`RPTY_PROBE`）

## 5. 发版

- [x] 5.1 `scp server/relay.py` 到云主机并 `docker restart rpty-relay`（已完成，healthz 正常）
- [ ] 5.2 两端 rpty 客户端都升级到同一构建（协议不兼容老的）—— mini 已完成，MacBook Pro 待明天重启升级