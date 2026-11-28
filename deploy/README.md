# 部署

生产是一台阿里云 ECS（2 vCPU / 1.6 GiB，无 swap），跑法：

```
/opt/1panel/apps/rpty/
├── docker-compose.yml   # 本目录这几份
├── Dockerfile
├── requirements.txt
├── relay.py             # 从 server/relay.py scp 过来，**挂载进容器**，不烤进镜像
├── .env                 # RPty_TOKEN=...（不进仓库）
└── data/                # relay-state.json
```

## 为什么 relay.py 是挂载的

镜像里也 COPY 了一份，但 compose 用 `./relay.py:/app/relay.py:ro` 把它遮住。
这样发版只是 `scp relay.py` + `docker restart`，不必重建镜像：
这台机器只有 1.6 GiB，重建一次要几分钟，还会把正在通话的人一起踢下线。

## 发版

```bash
scp server/relay.py $RELAY_HOST:/opt/1panel/apps/rpty/relay.py
ssh $RELAY_HOST 'cd /opt/1panel/apps/rpty && cp -p relay.py.prev relay.py.prev 2>/dev/null; docker restart rpty-relay'
curl -s https://relay.example.com/healthz
```

回滚：`mv relay.py.prev relay.py && docker restart rpty-relay`。

## 上限

- `MAX_CLIENTS`（默认 10，可用 `RPty_MAX_CLIENTS` 覆盖）：同时最多 10 个客户端身份，第 11 个收 `server_full` 并按 4010 断开。
- `VIEWER_QUEUE_BYTES = 8MB`：单个观众在等快照期间攒够 8MB 就按 4009 断开，重连走快照。

## Linux 客户端（deb）

包只能在对目标平台上打：`pnpm -C apps/desktop pack:linux` 产出
`apps/desktop/release/rpty-desktop_<ver>_amd64.deb`，`sudo dpkg -i` 装进 `/opt/rpty`。
不要用 Mac 上打出来的 `.app` 顶替 —— 里面是 darwin 的 Electron。

装完把 relay 地址写进 `~/.config/rpty-desktop/rpty-config.json`
（`{"url": "wss://relay.example.com", "token": "..."}`，0600），
首次启动就会直接连上。

装完两条收尾（否则 Electron 起不来 / 桌面上双击被拦）：

```bash
sudo chown root:root /opt/rpty/chrome-sandbox && sudo chmod 4755 /opt/rpty/chrome-sandbox
install -m 755 /usr/share/applications/rpty-desktop.desktop ~/Desktop/rpty.desktop
gio set ~/Desktop/rpty.desktop metadata::trusted true   # GNOME 才允许双击
```

桌面图标/菜单/自启都走同一个启动器脚本，避免「双击没反应」：

```sh
# /usr/local/bin/rpty-launch
if pgrep -x rpty-desktop >/dev/null; then exec /opt/rpty/rpty-desktop "$@"; fi   # 已有实例→提窗口
/opt/rpty/rpty-desktop "$@" >>"$HOME/.cache/rpty/launch.log" 2>&1 & sleep 4
kill -0 $! 2>/dev/null && wait $! || exec /opt/rpty/rpty-desktop --no-sandbox "$@"
```

`Exec=/usr/local/bin/rpty-launch %U`；起不来先看 `~/.cache/rpty/launch.log`。

启动器按 `$DISPLAY` 判断是否已有实例：同一屏幕有实例就提窗口；实例在别的屏幕
（一台机器可能同时有物理 `:0` 和 VNC `:1`）就关掉旧的在本次点击的屏幕重开。
不这样判断的话，程序会“已经起来了但开在另一块屏幕上”，远程看就是双击没反应。

## macOS 客户端（.app）

```bash
cd apps/desktop
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
pnpm build
npx electron-builder --mac dir --x64   --config.mac.identity="Apple Development: Jian Zhao (93J95FB35Y)"
ditto release/mac/rpty.app /Applications/rpty.app
```

几个要点：

- `build.mac.target` 里写的 arch 是 `arm64`；在这台 Intel Mac 上必须显式 `--x64`，否则打出来的跑不了。
- 签名身份用改机上的 **Apple Development** 证书（`security find-identity -v -p codesigning` 可查），
  不要用自签名：默认 `identity: "-"` 会 ad-hoc 签，本机凑合，换机器就被 Gatekeeper 拦。
- electron-builder 自动带 `codesign --options runtime`（hardened runtime），签名后自查：
  `codesign --verify --strict --verbose=2 /Applications/rpty.app`。
- 没有 notarize（缺 Developer ID + 公证凭据），所以 `spctl -a` 会报 `rejected`；
  本机构建的包没有 quarantine 属性，照常双击运行。要发给别人就得 Developer ID + `notarytool`。

## 一个包 = 控制端 + 宿主（one-package-install）

从 `openspec/changes/one-package-install` 起，安装包不再只是"控制端"：宿主是
`apps/desktop/src/agent/`（Node + node-pty），由主进程以
`ELECTRON_RUN_AS_NODE=1 process.execPath out/main/agent.js` 拉起，
所以目标机器不需要 Node、不需要 Python、也不需要 pip 装 `websockets`。

- 宿主身份沿用 `~/.rpty/agent.json` → `~/.rpty/agents/<node>.json` + `.sock`，
  和 Python 版同一个注册表；`askLocalAgent()` 认 `sock` 字段（Windows 是命名管道）。
- 关窗即退（先 `HOST_EXIT` 再断开），崩了按 1s→30s 退避重拉；日志在
  `userData/rpty-agent.log`。
- 菜单 `rpty → 这台机器提供终端` 是总闸，默认开；勾掉会停掉 sidecar，别人连不进来。

### Linux（在 Ubuntu 本机打包，不交叉编译）

```bash
cd apps/desktop
export PATH=$HOME/opt/node22/bin:$PATH
# 1) 先给本机的 node-pty 编出 .node（用本地 node headers，避免联网）
(cd node_modules/node-pty && npm_config_nodedir=$HOME/opt/node22 npx node-gyp@12 rebuild)
# 2) 打包时不要再让 electron-rebuild 联网下 Electron headers
pnpm build
npx electron-builder --linux deb --config.npmRebuild=false
```

- `--config.npmRebuild=false` 是必须的：electron-builder 默认走 `@electron/rebuild`，
  它去 GitHub / electronjs.org 取 Electron headers，国内网络会卡到超时。
  node-pty 是 NAPI 模块，用本地 Node headers 编出来的同一个 `.node` 在 Electron 里也能加载。
- 装完必须修沙箱权限，否则双击图标静默退出：
  `sudo chown root:root /opt/rpty/chrome-sandbox && sudo chmod 4755 /opt/rpty/chrome-sandbox`。
- 覆盖安装（`dpkg -i` 同版本重装）不动 `~/.config/rpty-desktop/client-id`，
  客户端身份和已配对关系都保留；要"变成新机器"就得删掉这个目录。
- 启动秒退先清 `~/.config/rpty-desktop/SingletonLock`（上次被强杀留下的锁）。
- 本机 node 是系统 v12 时用 nvm 的 node：`source ~/.nvm/nvm.sh && nvm use 24`，
  pnpm 版本由根 `package.json` 的 `packageManager` 锁死（11.24）。

### macOS（两架构 + 自己的签名脚本）

```bash
cd apps/desktop
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
pnpm build
npx electron-builder --mac dir --x64 --arm64 -c.mac.identity=null
node scripts/sign-mac.mjs release/mac/rpty.app         # 本机 x64
node scripts/sign-mac.mjs release/mac-arm64/rpty.app   # 给 Apple Silicon 的朋友
ditto release/mac/rpty.app /Applications/rpty.app
```

为什么自己签而不是交给 electron-builder：

- 它固定给 codesign 传 `--timestamp`，等于**每个**二进制都联网向 Apple 要时间戳；
  几百个文件，一个卡一两秒，整包签十几分钟，还容易被当成卡死杀掉流程 ——
  被杀在签名中途就会留下"主程序签了、Frameworks 里 dylib 没签"的残包，
  双击报 `Library not loaded: @rpath/libffmpeg.dylib ... completely unsigned`。
- `scripts/sign-mac.mjs` 用同一个签名库（`@electron/osx-sign`），但每个文件都传
  `--timestamp=none`。注意 osx-sign 里写 `timestamp: false` 没用（falsy 被当成
  没设置），必须给字符串 `'none'`。
- entitlements 用仓库里的 `build/entitlements.mac.plist`（allow-jit 等三条）；
  缺了它 hardened runtime 会禁 JIT，Electron 起不来。
- 仍然没有公证：发给朋友时让对方「右键 → 打开」，或
  `xattr -dr com.apple.quarantine /Applications/rpty.app`。
