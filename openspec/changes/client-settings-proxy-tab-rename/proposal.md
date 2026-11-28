# 左下角设置面板 + 终端代理 + 标签改名（两端同步）

## 三条需求

1. 客户端左下角有一个「设置」按钮，打开设置面板。
2. 设置里能配「连接代理」，目标先解决一件事：**终端里下载 GitHub 太慢** ——
   让 PTY 里的 git / curl / npm 走本机 Clash（127.0.0.1:7897）。
3. 会话标签能改名，**改名后配对的另一端同步**。

## 怎么做的

### 设置面板

- 入口两个：左栏底部 `⚙ 设置`（机器/房间视图），在线客户端列表右上角 `设置`。
- 独立文件 `<userData>/settings.json`（0600），不跟 `rpty-config.json` 混 ——
  那个文件是"这台机器是谁"，这里是用户偏好。
- 面板第一版只有「终端代理」：开关 + 代理地址 + 不走代理的地址。

### 终端代理（不是给 rpty 自己的 WSS）

- 开 PTY 时把 `HTTP_PROXY / HTTPS_PROXY / ALL_PROXY` 及小写版本、`NO_PROXY`
  塞进子进程环境（`session.ts` 的 `childEnv()`）。
- 路径来源不依赖 electron：主进程把 `RPTY_USER_DATA` 写进环境，宿主 agent 子进程继承；
  `settings.ts` 在没有该变量时按平台推默认目录。
- **只对新开的终端生效**：已经在跑的 shell 不改道，否则会出现"同一屏幕里两个窗口
  一个走代理一个没走"，比不生效更难查。面板里明写这一条。
- 跨机提示：终端开在别的机器上时，127.0.0.1 指的是那台机器自己 ——
  要填跑 Clash 那台的局域网地址，并在 Clash 里允许局域网连接。

### 标签改名（relay 是权威）

- relay：`Session.title`，`SESSION_RENAME{session_id,title}` → 校验 `_session_visible`
  （看不见的终端也改不了名）→ 清洗（去控制字符、截 24 字）→ 落盘 `titles` →
  推给所有看得见它的人（含发起者自己）。
- 列表行带 `title`：重连、新挂上来的端、relay 重启都靠它对齐。
- 客户端：`rename(leafId,title)` 只发意图，标题等 `SESSION_RENAME` 回执再改；
  不在本地先改，避免"我改了、对面没变"看起来像成功。
- 渲染层：`onRenamed` 统一落标题；空标题回落到「终端 N」。

## 不做

- 不改 rpty 自己的 WSS 连接代理（relay 是 `wss://rpty.zhaojian.xin`，走系统网络即可）。
- 不做按会话单独设代理：设置是客户端级，进 PTY 的时候取一次。
- 不做改名历史 / 撤销。

## 验收

- relay：`test_session_rename_is_shared_in_room`（两端同步 + 列表带 title）、
  `test_session_rename_outside_visibility_is_forbidden`（越权/空名被拒）、
  `test_session_rename_survives_restart`（重启不丢）。
- 客户端：typecheck 通过；真机开设置、开代理、新终端里 `curl -I https://github.com` 通；
  房间里改名后两端标签同时变。
