# 任务

## M0 基座

- [x] 主进程 brain 存储：`userData/brain.json`（soul + 每终端 entries）
- [x] 复用现有模型配置，导出 `completeOnce`
- [x] IPC：brain:get / brain:soul / brain:entry-delete / brain:summarize / brain:draft

## M1 侧栏重写

- [x] agent-panel 改成对话流：顶栏（终端名/目录）+ 消息区 + 输入区
- [x] 提示词卡片：代码块 + 右上角复制
- [x] 总结卡片：结论 + 关键原文
- [x] 「记忆」抽屉：条目列表 + 删除
- [x] 「灵魂」弹层：大文本框 + 保存

## M2 拆旧

- [x] 删掉 agent-queue / agent-hosts / queue-engine / screen
- [x] 移除 queue 设置项与 hosts IPC
- [x] 迁移 usecase：旧 v1 对话仍可用 `showLegacyChat` 打开

## M3 验收

- [x] typecheck / 单测 / 回归
- [x] 客户端里真机走一遍：生成提示词、总结、删记忆、改灵魂
