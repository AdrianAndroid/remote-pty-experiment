# 任务

- [x] 设置文件 `settings.json` + `loadSettings/saveSettings/proxyEnv`（不依赖 electron）
- [x] 主进程写 `RPTY_USER_DATA`，宿主 agent 子进程可读同一份设置
- [x] PTY `childEnv()` 注入代理环境变量（只影响新开终端）
- [x] IPC：`settings:get` / `settings:set` + preload 桥
- [x] 左栏底部「设置」按钮 + 在线列表右上角「设置」入口
- [x] 设置面板：代理开关 / 地址 / no_proxy + 跨机提示
- [x] relay：`Session.title`、`SESSION_RENAME` 校验与广播、`titles` 落盘与恢复、列表带 title
- [x] 客户端：`rename()` 发意图、`SESSION_RENAME` 回执、`syncFromList` 对齐标题
- [x] 渲染层：`onRenamed` 统一落标题；改名不再本地先改
- [x] 测试：56 passed（新增 3 条改名用例）
- [x] 真机：设置面板可用；代理生效（终端 curl -I https://github.com 返回 200 Connection established）；两端改名同步（mac→Ubuntu、Ubuntu→mac 双向 + 重启后仍在）
- [x] Ubuntu 重打包覆盖安装（同一版，client-id 不变）
