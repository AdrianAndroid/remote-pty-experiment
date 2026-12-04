# 25 · 运行手册（已上线）

> 本文描述**已经跑起来的那套东西**，不是规划。日期：2026-11-27。

## 一、现在的实际形态

```
MacBook Pro（随身）               云主机 relay.example.com             家里 Mac mini
┌──────────────────┐            ┌─────────────────────┐        ┌──────────────────┐
│ rpty.app         │  wss 443   │ openresty (1Panel)  │  wss   │ rpty_agent.py    │
│ Electron + xterm │ ─────────▶ │   ↓ 反代             │ ◀───── │ launchd 常驻      │
│ 左侧标签列 + 终端 │   /ctl     │ rpty-relay:8765     │  /agent│   ↓              │
│                  │   /d/<t>   │   /d/<token> 字节配对 │  /d/.. │ pty.fork() → zsh │
└──────────────────┘            └─────────────────────┘        └──────────────────┘
```

- 客户端**不落本地 PTY**，纯 WebSocket；所有 shell 都跑在 Mac mini 上。
- relay 只做字节配对，不解析终端流，不存会话状态。会话 token 由客户端生成。
- 两端都是**主动出站**，Mac mini 不监听任何端口。

### 1.1 多端镜像（同一块终端）

`/d/<token>` 是 **1:N 多播**：一条 agent 侧连接（`?role=agent`）+ 任意多条控制端连接
（`?role=ctl`）。谁敲键盘都进同一个 PTY，agent 的输出广播给所有端 —— 多个客户端看到的是
同一块屏幕、同一个 shell 进程（`echo $$` 两边一样）。

- 新客户端连上时，relay 先回缓存的 `SESSION_LIST`，客户端据此 **attach 已有会话**而不是
  新建；`SESSION_LIST` 里出现本地没有的会话就自动挂上去。
- 新 viewer 的历史由 `VIEWER_JOINED`（走 `/agent` 信令）→ `SESSION_SNAPSHOT`（base64，
  带 cid）补一份环形缓冲，relay 定向只投给这个新 viewer。快照前到得太早的增量先排队。
- **尺寸由建会话的那一端（owner）决定**，镜像端不发 `SESSION_RESIZE`，否则多端会互相拉扯。
- 只读开关（`⌘⇧L`）仍保留：镜像端可以只看不动。
- **标签怎么认**：本窗口创建的标签是普通样式；镜像别人的标签标题变暗并在右侧挂一个蓝色
  `共享` 徽标，悬停显示「镜像自另一个窗口」。编号是**被控机上的全局序号**（agent 分配），
  所以两个窗口里的「终端 3」永远是同一个 shell。
- **镜像端必须锁尺寸**：镜像的 xterm 会被强制拉到 PTY 的 cols/rows。不锁的话本地 `fit()`
  按自己窗口宽度重排，而 PTY 仍按老宽度换行，画面上就会出现字符重叠/错行（踩过）。
- 坑：`VIEWER_JOINED` 这类信令**必须走 `/agent`**，发到数据通道里会被 agent 当成键盘
  输入打进 PTY，终端上直接出现一行 JSON。

## 二、域名与证书

- 域名：`relay.example.com` → 云主机公网 IP（A 记录）。真值见 `ops/local.md`（不入库）
- 证书：Let's Encrypt，`/etc/letsencrypt/live/relay.example.com/`，2027-02-25 到期
- 续期：`certbot renew` 自动跑，deploy hook `/etc/letsencrypt/renewal-hooks/deploy/rpty.sh` 会把证书拷到 openresty 的 `conf/ssl/rpty/` 并 reload
- 签发走 HTTP-01：80 端口那个 nginx 容器把 `/.well-known/acme-challenge/` 转发到 `172.17.0.1:40080`（openresty 上的 acme server）

## 三、relay（云主机）

```bash
cd /opt/1panel/apps/rpty
docker compose ps                 # 应看到 rpty-relay  Up (healthy)
docker compose logs -f --tail 50  # 排障
docker compose restart relay      # 重启（只重启这一个服务）
```

- 容器名 `rpty-relay`，`network_mode: host`，监听 `127.0.0.1:8765`
- `restart: always`，服务器重启自动回来
- 健康检查：`curl https://relay.example.com/healthz`
  返回 `{"ok":true,"agent":true,"ctl":false,"sessions_opened":N,...}`
- token 在 `/opt/1panel/apps/rpty/.env` 的 `RPty_TOKEN`，两端必须一致
- `relay.py` 是 **bind-mount**（`./relay.py:/app/relay.py:ro`）：改 relay 只需
  `scp relay.py` 过去 + `docker compose restart relay`，**不要 rebuild 镜像**
  （这台机器 1.6GiB，重建要几分钟，还可能把别的容器一起打下来）
- 状态文件 `data/relay-state.json`，只有 `owners / index / pairs / session_pair / titles`

反代配置：`/opt/1panel/www/conf.d/relay.example.com.conf`（443 反代 + WebSocket upgrade + `proxy_read_timeout 3600s`）。

## 四、agent（Mac mini）

已装成 launchd 服务，开机自启、挂了自动拉起：

```bash
launchctl list | grep rpty                       # 看是否在跑
launchctl kickstart -k gui/$(id -u)/com.example.rpty-agent   # 重启
launchctl unload ~/Library/LaunchAgents/com.example.rpty-agent.plist   # 停
tail -f ~/rpty/agent.log ~/rpty/agent.err.log    # 日志
```

- 代码：`~/rpty`（仓库 clone）
- Python：`~/rpty-venv-test/bin/python`（3.12 + websockets 17）
- plist：`~/Library/LaunchAgents/com.example.rpty-agent.plist`（chmod 600，里面带 token）

**已知坑**：launchd 拉起的进程会经 `urllib.getproxies()` 读到 macOS 系统代理（本机 127.0.0.1:7897），websockets 于是尝试走 SOCKS 并报 `requires python-socks`。代码里已用 `proxy=None` 显式绕开，别删。

## 五、客户端（MacBook Pro）

```bash
open /Applications/rpty.app
```

- 配置：`~/Library/Application Support/rpty-desktop/rpty-config.json`（chmod 600）
  内容 `{"url":"wss://relay.example.com","token":"..."}`，首次可在连接页填
- 打包版与开发版共用这个目录（主进程里 `app.setPath('userData', ...)` 固定过）
- 开发态启动：`cd apps/desktop && ./node_modules/.bin/electron .`
- 重新打包：`cd apps/desktop && pnpm pack:mac`，产物 `release/mac-arm64/rpty.app`

快捷键：`⌘T` 新建、`⌘W` 关标签、`⌘1..9` 切标签、`⌘B` 收侧栏。`⌘C` 有选区复制、无选区发 `^C`。

## 六、升级流程

1. MacBook Pro 改代码 → `git push`
2. Mac mini：`cd ~/rpty && git pull && launchctl kickstart -k gui/$(id -u)/com.example.rpty-agent`
3. 服务器（改了 relay 时）：
   ```bash
   scp server/relay.py root@<host>:/tmp/relay.py.new
   ssh root@<host> 'cd /opt/1panel/apps/rpty && cp relay.py /tmp/relay.py.prev \
     && install -m 644 /tmp/relay.py.new relay.py && docker compose restart relay'
   # 回滚：install -m 644 /tmp/relay.py.prev relay.py && docker compose restart relay
   ```
   注意：**口令协议、`session.pair` 语义不兼容旧客户端**，relay 与两端客户端要一起升。
4. 客户端：`pnpm pack:mac`，把 `release/mac-arm64/rpty.app` 覆盖到 `/Applications/`

## 七、排障对照表

| 现象 | 先看什么 |
| --- | --- |
| 客户端显示"被控端离线" | `curl .../healthz` 里 `agent` 是否为 true；Mac mini 上 `launchctl list \| grep rpty` |
| agent 日志刷 `requires python-socks` | 系统代理被读到，确认 `proxy=None` 还在 |
| 日志里 `ERROR duplicate` | 有旧 agent 进程没死，`pgrep -fl rpty_agent.py` 后 `kill -9` |
| 终端白屏 / 尺寸乱 | 侧栏切到别的标签再切回来触发一次 fit |
| TLS 握手 `unrecognized name` | SNI 没匹配到 server_name，检查 `conf.d` 里的域名拼写 |
| 证书过期告警 | `certbot renew --dry-run`，看 deploy hook 有没有执行 |

## 八、安全边界

- 谁拿到 token 谁就能在这台 Mac mini 上开一个登录 shell，等价于本机密码。
- token 只存在三处：服务器 `.env`、Mac mini 的 plist、MacBook Pro 的 userData，全部 chmod 600。
- relay 只做字节中继，不落盘、不记录内容。
- 后续可选加固：PSK 握手、只有白名单 IP 能连 `/ctl`、会话级一次一密。
