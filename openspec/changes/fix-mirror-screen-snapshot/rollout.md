# 发版顺序（必须照这个顺序来）

新协议是「agent 发 9 字节序号头 + relay 转起点元信息 + 客户端按序号消费」。
三处任意一处落后都会让画面变差，所以按下面的顺序推，每一步都可单独回滚。

## 1. 先发 relay（云主机）

relay 是唯一一处「不升级会直接吃掉新协议」的地方：旧 relay 不认识
`SESSION_SNAPSHOT` 元信息，起点就到不了客户端。

```bash
scp server/relay.py my-server:/opt/1panel/apps/rpty/relay.py
ssh my-server 'cd /opt/1panel/apps/rpty && cp -p relay.py.relay.py.prev relay.py.prev 2>/dev/null; \
  docker restart rpty-relay && sleep 3 && docker logs --tail 20 rpty-relay'
curl -s https://rpty.zhaojian.xin/healthz
```

> 2026-12-08 这一步卡在 SSH：`zhaojian@8.152.204.58: Permission denied (publickey,password)`，
> 本机 `~/.ssh/id_rsa` 里没有这把钥匙的私钥（`ssh-add -l` 空）。要么补一把能登的钥匙，
> 要么走 1Panel 面板把 `relay.py` 换掉再重启容器。

回滚：`mv relay.py.prev relay.py && docker restart rpty-relay`。

## 2. 再发两端客户端（同一份构建）

协议不兼容老 agent：老 agent 没有序号，新客户端会走「原始字节流」兼容分支
（画面能用，但重复/残帧的老毛病还在）；反过来新 agent + 旧 relay 会走
「靠帧头就地认帧」的兜底分支，也不会崩，但不保证历史。

本机（Mac mini）：

```bash
cd apps/desktop
env -u NODE_OPTIONS pnpm typecheck
env -u NODE_OPTIONS pnpm exec electron-vite build
env -u NODE_OPTIONS node scripts/build-asar-local.mjs
cp release/mac/app.asar /Applications/rpty.app/Contents/Resources/app.asar
node scripts/sign-mac.mjs /Applications/rpty.app
pkill -f "rpty.app/Contents/MacOS/rpty"
```

对端（MacBook Pro，承载「对方共享」那条 PTY 的机器）：把 `dist/rpty-app-<sha>.zip`
拷过去，然后

```bash
pkill -f "rpty.app/Contents/MacOS/rpty"
rm -rf /Applications/rpty.app
unzip -q rpty-app-<sha>.zip -d /Applications
xattr -dr com.apple.quarantine /Applications/rpty.app
open -a /Applications/rpty.app
```

## 3. 验收（两端都升完之后）

1. 对端开一条终端，我这边点进它的房间 → 标签标「对方共享」，画面与对端逐行一致
2. 对端敲 `ls` 两次 → 两份列表各自出现一次，不叠字、不带残字
3. 我这边敲 `echo mirror123` → 只回一次 `mirror123`，对端同步看到
4. 重启一次 relay（或拔网 3 秒）→ 画面保留，继续敲能出字，不会只剩一个光标
5. `pnpm test`（46）/ `pnpm test:regression`（40）全绿