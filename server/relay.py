#!/usr/bin/env python3
"""
rpty relay —— 云中继。


三个端点：

    /agent        被控端（PTY 宿主）长连接，JSON 信令，?node=<id> 区分节点
    /ctl          控制端长连接，JSON 信令
    /d/<token>    某个会话的数据通道，纯二进制


一台 relay 可以同时挂多个宿主节点（各自一个 node_id），控制端创建终端时用
target 指定开在哪台。不同节点互不顶替，只有同一个 node_id 重连才算替换。


数据通道是 **1:N 多播**：一个 PTY 只有一条 agent 侧连接（role=agent），
可以有任意多条控制端连接（role=ctl）。agent 的输出广播给所有 viewer，
任何 viewer 的按键都汇进同一条连接写回 PTY —— 这就是「多个客户端看同一
块终端、谁敲都同步」的模式（Orca Mobile 那种镜像）。


新 viewer 连上时，relay 给 agent 发 VIEWER_JOINED，agent 回一份环形缓冲
快照，relay 定向只发给这个新 viewer，然后才开始给它推增量。中间到得太
早的增量先排队，不会和历史混序。


relay 不解析终端字节流、不生成会话 id；token 由控制端生成。


状态模型（一份事实，四个实体）：

    Client {id, conns[], name, host, room, pair}  —— 一个客户端进程 = 在线列表的一行
    Node   {id, ws, name, platform, last_list}    —— 一台被控机上的宿主进程
    Session{id, token, node, owner, pair, index}  —— 一个 PTY：跑在哪、谁开的、挂哪段配对
    Pair   {id, members[2], active, state}        —— 一段长期关系 + 它的通话态


「谁在线」= clients 里那条有没有 conns；「谁在通话中」= Client.room 非空（值就是 pair id）。


命名约定：对外信令仍是 ROOM_*（客户端契约，别动），内部已经没有 Room 对象 ——
信令里的 "room" 字段就是这段配对的 id；`Pair.active` 就是"通话中"。
终端只有两个可见域：配对（session.pair = 某段配对）和私有（owner = 某个客户端）。
**服务端按可见域逐个挑人发**，不是"广播给所有人、客户端自己过滤" —— 后者是自觉，不是边界。


通话是强耦合的：一方断线先进入 30 秒宽限（断网重连能续），超时或任一方离开就结束通话，
房间里的 PTY 一起销毁，两人都回到列表。
归属、编号、认领记录、房间落盘在 RPTY_STATE_FILE，重启后不换主人、不重号、不泄密。


环境变量：
    RPty_TOKEN      必填，agent 与 ctl 共用的共享密钥
    RPty_HOST       默认 127.0.0.1
    RPty_PORT       默认 8765
    RPty_STATE_FILE 默认 /data/relay-state.json
"""


from __future__ import annotations


import asyncio
import base64
import hashlib
import json
import logging
import os
import secrets
import signal
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse


from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed


# ---- websockets 12.x / 15.x 差异，全部收在这十几行里 ---------------------
# 15 起默认换成新的 asyncio 实现：handler 收到的是 ServerConnection，
# 路径在 ws.request.path 上，process_request 的第一个参数也从 path 变成了连接对象。
# 12.x 还是老实现（ws.path、process_request(path, headers)）。两套都认，
# 这样镜像里装哪个版本都能起，升级只是部署时机问题。
try:  # 15+
    from websockets.asyncio.server import serve as ws_serve
    from websockets.http11 import Response as HTTPResponse

    NEW_WS_API = True
except ImportError:  # 12.x
    from websockets.server import serve as ws_serve  # type: ignore[assignment]

    HTTPResponse = None  # type: ignore[assignment]
    NEW_WS_API = False


def ws_path(ws: Any) -> str:
    """取请求路径：老实现挂在 ws.path，新实现挂在 ws.request.path。"""
    path = getattr(ws, "path", None)
    if path:
        return str(path)
    request = getattr(ws, "request", None)
    return str(getattr(request, "path", "") or "")


LOG = logging.getLogger("relay")


# 终端输出可能一次来很大（比如 cat 一个二进制文件），但不能无限。
MAX_MESSAGE = 8 * 1024 * 1024
# 一台 relay 最多同时服务多少个客户端身份。
#
# 这台机器 2 vCPU / 1.6GiB：每个客户端都带一条常驻信令连接、若干个 viewer 队列，
# 再加上每次列表广播的逐人裁剪，人数一多延迟就被拖起来。10 是留了余量的上限，
# 超了直接拒绝 —— 比让所有人一起变慢更体面。
MAX_CLIENTS = int(os.environ.get("RPty_MAX_CLIENTS", "10"))
# viewer 还没拿到快照时最多替它排队多少条增量，超了就丢（宁可少画一段也不能撑爆内存）。
VIEWER_QUEUE_MAX = 512
# 单个 viewer 在等快照期间最多替它攒多少字节。超了就断开它 ——
# 重连会走 SESSION_SNAPSHOT 重新取屏，比让整台 relay 被一个卡死的客户端拖死划算。
VIEWER_QUEUE_BYTES = 8 * 1024 * 1024
# 房间一方断线后的宽限期：断网重连能续上，超过就关房并销毁终端。
# 不做宽限的话，Wi-Fi 抖一下就把 vim 里没保存的东西一起带走。
ROOM_GRACE_SECONDS = 30.0
# 房间巡检间隔：只有它能把"没人认领的房间"清掉
ROOM_SWEEP_SECONDS = 5.0
# 终端标签名字上限：左栏只有 240px，再长就被省略号吃光了
SESSION_TITLE_MAX = 24
# 邀请的有效期：过期的邀请不该还能被同意 —— 那等于可以替十分钟前的自己决定。
# 通话密码：默认值故意写死在两边（客户端缺省、服务端只用来算"是不是还在用默认密码"）。
# 服务端只存 PBKDF2 哈希，不存明文、不落盘。轮数取 120k：一次握手几毫秒，暴力试也没那么便宜。
DEFAULT_PASSWORD = "admin123"
PASSWORD_MIN = 6
PASSWORD_ROUNDS = 120_000


# ---------------------------------------------------------------- 状态模型


@dataclass
class Node:
    """一台被控机上的宿主进程。"""

    id: str
    ws: Optional[Any] = None
    name: str = ""
    platform: str = ""
    # 最近一次这个节点报上来的会话列表，新控制端一连上就能拿到。
    last_list: Optional[Dict[str, Any]] = None
    # 会话在本节点的列表里连续缺席几次。配对域存活过房间之后，会话不再随房间销毁，
    # 宿主真的没了要有人把它摘掉 —— 但重连中途可能只报半份列表，连续 2 次才摘。
    missing: Dict[str, int] = field(default_factory=dict)

    def summary(self) -> Dict[str, Any]:
        sessions = (self.last_list or {}).get("sessions") or []
        return {
            "node": self.id,
            "name": self.name or self.id,
            "platform": self.platform,
            "online": self.ws is not None,
            "sessions": len(sessions),
        }


@dataclass
class Client:
    """一个客户端进程 —— 在线列表的一行。

    conns 是集合：同一个 client id 开两个窗口时，它们是同一个客户端的两条连接。
    任一条断开只摘掉自己，最后一条断开才把这个人从在线表移除。
    """

    id: str
    conns: set = field(default_factory=set)
    name: str = ""
    # 它认领的宿主 node id（本机 agent）；没认领就是空。
    host: str = ""
    # 所在房间 id。空 = 不在房间里（待匹配状态）。排他：一个人同时只能在一个房间。
    room: str = ""
    # 通话密码的 PBKDF2 哈希（salt = client id）。空 = 这个客户端还没上报密码，
    # 谁也匹配不进来。明文只在客户端自己的 userData 里，relay 不碰。
    pw_hash: str = ""
    # 还在用默认密码 admin123：UI 要显性提示，不然等于告诉别人"试 admin123 就能进"。
    pw_default: bool = False
    # 配对关系（pair id）。跟房间不同：关房不清，直到任一方显式解除配对。
    # 配对期间开的终端挂在这个 id 上，两边桌面长期可见（对方离线也在）。
    pair: str = ""

    @property
    def online(self) -> bool:
        return bool(self.conns)


@dataclass
class Session:
    """一个 PTY 会话：跑在哪台宿主、属于哪个客户端的桌面、编号几号。"""

    id: str
    token: str = ""
    node: str = ""
    # 归属：谁开的这条终端。私有域里它就是可见性判据；
    # 配对域里只用于界面标注（自己共享 / 对方共享），可见性由 pair 决定。
    owner: str = ""
    index: int = 0
    cols: int = 0
    rows: int = 0
    # 用户改过的名字（空 = 还没改过，界面用「终端 N」）。
    # 存在 relay 上、跟着 session 落盘，两端看到的是同一个标题 ——
    # 只改本地的话，房间里一边叫「构建」，另一边还是「终端 3」。
    title: str = ""
    # 父键：这条终端挂在哪个配对号上。配对号查不到 = 记录作废（见 _prune_orphans）。
    # 归属只记 owner（谁开的），pair 只决定"谁和谁能看"。
    pair: str = ""


@dataclass
class Viewer:
    """一条控制端数据通道。"""

    cid: str
    ws: Any
    token: str
    # 还没拿到快照前，增量先排队，保证「历史在前、增量在后」的顺序。
    ready: bool = False
    queue: List[bytes] = field(default_factory=list)
    # 队列已攒的字节数。只按条数限流是不够的：一条 8MB 的帧重复 512 次，
    # 就是 4GB —— 这台 relay 所在机器只有 1.6GiB 且没有 swap，会直接被 OOM 杀掉。
    queue_bytes: int = 0


@dataclass
class Channel:
    """一个 data_token 对应的多播通道。"""

    token: str
    agent: Optional[Any] = None
    # 这条通道的 PTY 属于哪个节点，补快照时才知道该找谁要。
    node: str = ""
    # 谁创建的会话谁定尺寸，避免多端互相抢 PTY 的 cols/rows。
    creator: Optional[Any] = None
    viewers: Dict[str, Viewer] = field(default_factory=dict)


@dataclass
class Pair:
    """一段持久配对：两个客户端之间的长期关系。

    关系是长期的，通话是它的一个状态（active/state）—— 不再单独有 Room 对象。
    配对可以反复开合（通话结束 active=False），直到任一方显式解除。

    终端挂在配对号下（session.pair）：父键查不到 = 记录作废。
    解除配对时挂在上面的终端一起结束。

    id 由两个 client id 排序后 hash 出来（`pair_id_of`），确定性：谁先发起、
    relay 重启、本地 `~/.rpty/peers/<id>/` 重算，都是同一个值。
    """

    id: str
    members: List[str] = field(default_factory=list)
    created_at: float = 0.0
    # 用户给这段关系起的名字（目前只有本地 peer.json 用，relay 先留字段）。
    name: str = ""
    # 通话态：配着对不等于在通话。active=False 就只是"搭子关系"。
    active: bool = False
    # active 时的连通状态：open = 两人都连着；half = 一方掉线，宽限中。
    state: str = "open"


class Relay:
    def __init__(self, token: str) -> None:
        self.token = token

        # ---- 三张主表
        # node_id -> Node，多台机器可以同时在线。
        self.nodes: Dict[str, Node] = {}
        # client id -> Client，在线列表就是这个；匿名连接归在 key="" 的桶里。
        self.clients: Dict[str, Client] = {}
        # session_id -> Session，同时承担路由 / 归属 / 发号。
        self.sessions: Dict[str, Session] = {}

        # ---- 配对：一段关系 + 它的通话态（Room 已折叠进来，不再单独一张表）
        # pair_id -> Pair。关系比通话长命：通话断了关系还在，直到显式解除配对。
        self.pairs: Dict[str, Pair] = {}
        # 宽限期计时器：pair_id -> 定时任务，重连时要能取消。
        self._grace_timers: Dict[str, Any] = {}

        # ---- 两张索引
        # 连接 -> 客户端，握手时建，断开时删。
        self.by_ws: Dict[Any, Client] = {}
        # data_token -> 多播通道。
        self.channels: Dict[str, Channel] = {}
        # cid -> viewer，用于把 agent 的快照定向投给某一个 viewer。
        self.viewers: Dict[str, Viewer] = {}
        self._cid_seq = 0

        # 编号由客户端决定（它自己数自己那批），relay 只在缺号时兜底 max+1。
        # 这样 relay 不用维护每个作用域的计数器，也不会因为重启把号数乱。

        # 归属与编号落盘，relay 重启不再把这些状态清零。
        self.state_file = os.environ.get("RPTY_STATE_FILE", "/data/relay-state.json")
        self._load_state()

        # ---- 踢下线：key -> 解禁时间戳
        # 有的机器在别人家网络上、SSH 够不着，出了毛病只能从服务端把它「软踢」下去：
        # 关掉它现有的连接，并在 N 分钟里拒绝重连。到期自动解禁，不需要人工清理。
        # 键：client id 原文；节点用 "node:<node_id>"。
        self.kicked: Dict[str, float] = {}
        # 被踢的机器会每秒撞好几次门；日志限流，否则四小时能刷几万行。
        self._kick_warn_at: Dict[str, float] = {}

        self.started_at = time.time()
        self.stats = {
            "sessions_opened": 0,
            "bytes_from_ctl": 0,
            "bytes_from_agent": 0,
        }

    # ---------------------------------------------------------------- 工具

    async def send_json(self, ws: Optional[Any], payload: Dict[str, Any]) -> None:
        if ws is None:
            return
        try:
            await ws.send(json.dumps(payload, ensure_ascii=False))
        except ConnectionClosed:
            pass
        except Exception:  # noqa: BLE001 - 对端已死不该影响另一方
            LOG.debug("send_json 失败", exc_info=True)

    def _kicked_left(self, key: str) -> int:
        """还在禁入期就返回剩余秒数；过期顺手清掉。"""
        until = self.kicked.get(max(key, ""))
        if not until:
            return 0
        left = int(until - time.time())
        if left <= 0:
            self.kicked.pop(key, None)
            return 0
        return left

    def _kick_warn(self, key: str, message: str) -> None:
        now = time.time()
        if now - self._kick_warn_at.get(key, 0.0) < 30:
            return
        self._kick_warn_at[key] = now
        LOG.warning(message)

    def _kick(self, key: str, minutes: int) -> None:
        """minutes <= 0 表示解禁。"""
        if minutes <= 0:
            self.kicked.pop(key, None)
            return
        self.kicked[key] = time.time() + minutes * 60

    def check_token(self, path: str) -> bool:
        query = parse_qs(urlparse(path).query)
        supplied = (query.get("token") or [""])[0]
        # 长度不等的比较会泄漏长度，用固定时间比较。
        return len(supplied) == len(self.token) and _const_eq(supplied, self.token)

    def _ensure_client(self, ws: Any, client_id: str, name: str = "", host: str = "") -> Client:
        client = self.clients.get(client_id)
        if client is None:
            client = Client(id=client_id)
            self.clients[client_id] = client
        client.conns.add(ws)
        self.by_ws[ws] = client
        if name and not client.name:
            client.name = name
        if host:
            client.host = host
        # 配对关系比连接长命：Client 对象是随连接建/删的，重连（或 relay 重启）之后
        # 必须从 self.pairs 里把它重新挂回来，否则新开的终端会被当成私有终端。
        if client_id and not client.pair:
            client.pair = self.pair_of_client(client_id)
        return client

    def pair_of_client(self, client_id: str) -> str:
        """这个客户端当前所属的配对 id（没有就空）。

        理论上一个人同时只该有一段配对；历史数据里可能因为换过搭子而有多段，
        取最新的一段 —— 新开的终端跟着最近一次配对走。
        """
        mine = [pair for pair in self.pairs.values() if client_id in pair.members]
        if not mine:
            return ""
        return max(mine, key=lambda pair: pair.created_at).id

    def _ensure_session(self, sid: str) -> Session:
        session = self.sessions.get(sid)
        if session is None:
            session = Session(id=sid)
            self.sessions[sid] = session
        return session

    def _ensure_channel(self, token: str) -> Channel:
        channel = self.channels.get(token)
        if channel is None:
            channel = Channel(token=token)
            self.channels[token] = channel
        return channel

    # ---------------------------------------------------------------- HTTP

    async def process_request(self, *args: Any) -> Any:
        """给 /healthz 一个真正的 HTTP 响应，不动 WebSocket 路径。

        两种签名都认：
          12.x  process_request(path: str, headers) -> (status, headers, body)
          15.x  process_request(connection, request) -> Response（走 connection.respond 那一套）
        """
        first = args[0] if args else ""
        if isinstance(first, str):
            connection = None
            path = first
        else:
            connection = first
            request = args[1] if len(args) > 1 else getattr(connection, "request", None)
            path = ws_path(connection) or str(getattr(request, "path", "") or "")

        route = urlparse(path).path

        # 老协议 agent（Python）请走：它跟同 node 的新 agent 会互相顶掉，
        # 通道每 0.5 秒重建一次，共享终端就没法用了。新 agent 是 Node 的 ws，
        # 默认不发 User-Agent，靠这个就能分清。
        ua = ""
        try:
            if connection is not None:
                hdrs = getattr(getattr(connection, "request", None), "headers", None)
                ua = str(hdrs.get("User-Agent") or "") if hdrs is not None else ""
            else:
                hdrs = args[1] if len(args) > 1 else {}
                ua = str(hdrs.get("User-Agent") or "")
        except Exception:
            ua = ""
        if ua.startswith("Python/") and route not in ("/healthz", ""):
            self._kick_warn(
                f"legacy:{route}",
                f"拒绝老协议 Python agent（{route}）：请升级到客户端内置 agent",
            )
            line = "legacy agent: please upgrade"
            if NEW_WS_API and HTTPResponse is not None:
                return HTTPResponse(
                    403, "Forbidden", Headers({"Content-Type": "text/plain"}), line.encode()
                )
            return (403, [("Content-Type", "text/plain")], line.encode())

        # 禁入名单在这里就拦掉：握手都不给过。
        # 放在 handle() 里拦也行，但那样 websockets 会为每次敲门打一行「connection open」，
        # 一台每秒撞两次的机器能把日志刷爆。
        if route not in ("/healthz", ""):
            query = parse_qs(urlparse(path).query)
            if route == "/ctl":
                key = ((query.get("client") or [""])[0] or "").strip()
                banned = self._kicked_left(key) if key else 0
            elif route == "/agent":
                key = ((query.get("node") or [""])[0] or "default").strip()
                banned = self._kicked_left(f"node:{key}")
            elif route.startswith("/d/"):
                key = ((query.get("node") or [""])[0] or "").strip()
                banned = self._kicked_left(f"node:{key}") if key else 0
            else:
                banned = 0
            if banned:
                line = f"HTTP 403：{route} 还在禁入期（剩 {banned} 秒）"
                if NEW_WS_API and HTTPResponse is not None:
                    return HTTPResponse(
                        403, "Forbidden", Headers({"Content-Type": "text/plain"}), line.encode()
                    )
                return (403, [("Content-Type", "text/plain")], line.encode())

        if route != "/healthz":
            return None

        nodes = {nid: n.summary() for nid, n in self.nodes.items()}
        payload = json.dumps(
            {
                "ok": True,
                "uptime": int(time.time() - self.started_at),
                "agent": any(n.ws is not None for n in self.nodes.values()),
                "ctl": bool(self.by_ws),
                "ctls": len(self.by_ws),
                "nodes": nodes,
                "clients": self.clients_summary(),
                "channels": len(self.channels),
                "viewers": sum(len(c.viewers) for c in self.channels.values()),
                **self.stats,
            },
            ensure_ascii=False,
        ).encode()

        if NEW_WS_API and HTTPResponse is not None:
            return HTTPResponse(
                200,
                "OK",
                Headers({"Content-Type": "application/json"}),
                payload,
            )
        return (200, [("Content-Type", "application/json")], payload)

    # ---------------------------------------------------------------- 入口

    async def handle(self, ws: Any) -> None:
        path = ws_path(ws)
        route = urlparse(path).path

        if not self.check_token(path):
            LOG.warning("鉴权失败 route=%s remote=%s", route, ws.remote_address)
            await ws.close(code=4001, reason="unauthorized")
            return

        if route == "/agent":
            query = parse_qs(urlparse(path).query)
            node_id = ((query.get("node") or [""])[0] or "default").strip()
            await self.handle_agent(ws, node_id)
        elif route == "/ctl":
            await self.handle_ctl(ws)
        elif route.startswith("/d/"):
            token = route[len("/d/"):]
            if not token:
                await ws.close(code=4004, reason="missing token")
                return
            query = parse_qs(urlparse(path).query)
            role = (query.get("role") or ["ctl"])[0]
            node_id = (query.get("node") or [""])[0]
            client_id = (query.get("client") or [""])[0]
            # resume=1：这块屏幕上已经有画面了，只要增量，**不要**重放环形缓冲。
            # 一个正在跑的 TUI（vim / claude / htop）把 256KB 半截转义流重新喂给
            # xterm，画出来就是一坨错位的残帧。
            resume = (query.get("resume") or [""])[0] in ("1", "true", "yes")
            await self.handle_data(ws, token, role, node_id, client_id, resume)
        else:
            await ws.close(code=4004, reason="unknown route")

    # ------------------------------------------------------------ 状态落盘

    def _load_state(self) -> None:
        """启动时把上次的归属、编号、配对与通话态读回来。

        终端本身不落盘：它们属于宿主，宿主重连后会重新上报。
        """
        try:
            with open(self.state_file, "r", encoding="utf-8") as f:
                data = json.load(f)
        except FileNotFoundError:
            return
        except Exception as exc:  # 文件坏了不该拦住 relay 启动
            LOG.warning("状态文件读取失败：%s", exc)
            return

        owners = data.get("owners") or {}
        if isinstance(owners, dict):
            for sid, owner in owners.items():
                if sid and owner:
                    self._ensure_session(str(sid)).owner = str(owner)

        index = data.get("index") or {}
        if isinstance(index, dict):
            for sid, idx in index.items():
                try:
                    value = int(idx)
                except (TypeError, ValueError):
                    continue
                if sid and value > 0:
                    self._ensure_session(str(sid)).index = value

        # 配对关系比通话长命：重启后关系还在、终端父键还能对上。
        pairs = data.get("pairs") or {}
        if isinstance(pairs, dict):
            for pid, raw in pairs.items():
                if not isinstance(raw, dict):
                    continue
                members = [str(x) for x in (raw.get("members") or []) if x]
                if len(members) != 2:
                    continue
                self.pairs[str(pid)] = Pair(
                    id=str(pid),
                    members=members,
                    created_at=float(raw.get("created_at") or 0),
                    name=str(raw.get("name") or ""),
                    # 通话态不跨重启：进程刚起，没人真的"在通话中"。
                    # 恢复成 active 会让在线列表谎报"通话中"，等下一次真实 join 再置位。
                    active=False,
                    state="open",
                )

        for sid, pid in (data.get("session_pair") or {}).items():
            if sid and pid:
                self._ensure_session(str(sid)).pair = str(pid)

        for sid, title in (data.get("titles") or {}).items():
            if sid and isinstance(title, str) and title.strip():
                self._ensure_session(str(sid)).title = title.strip()[:SESSION_TITLE_MAX]

        self._prune_orphan_sessions()

        LOG.info(
            "恢复状态：会话 %d 条、配对 %d 段",
            len(self.sessions),
            len(self.pairs),
        )

    def _save_state(self) -> None:
        """整份写回：只存元数据，不存终端本身（终端属于宿主）。

        配对与终端的父键一起落盘：重启后关系还在、可见性不变。
        """
        tmp = f"{self.state_file}.tmp"
        try:
            os.makedirs(os.path.dirname(self.state_file) or ".", exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "owners": {s.id: s.owner for s in self.sessions.values() if s.owner},
                        "index": {s.id: s.index for s in self.sessions.values() if s.index > 0},
                        "pairs": {
                            p.id: {
                                "members": list(p.members),
                                "created_at": p.created_at,
                                "name": p.name,
                            }
                            for p in self.pairs.values()
                        },
                        "session_pair": {
                            s.id: s.pair for s in self.sessions.values() if s.pair
                        },
                        "titles": {s.id: s.title for s in self.sessions.values() if s.title},
                    },
                    f,
                    ensure_ascii=False,
                )
            os.replace(tmp, self.state_file)
        except Exception as exc:
            LOG.warning("状态保存失败：%s", exc)

    async def _push_session_lists(
        self, client_id: str, ws: Optional[Any] = None
    ) -> None:
        """把这个客户端能看的会话列表推一遍（逐行过滤，绝不整份转手）。

        HELLO 时推一次让客户端认路；房间刚开 / 重连回房间时再推一次 ——
        不然宽限期内别人在房间里开的终端，回来的这一端要等到下次变更才看得见。
        """
        for node in self.nodes.values():
            if node.last_list is None:
                continue
            decorated = self.decorate_sessions(node.last_list)
            rows = [
                row
                for row in (decorated.get("sessions") or [])
                if self._row_visible(client_id, row)
            ]
            payload = {**decorated, "sessions": rows}
            if ws is not None:
                await self.send_json(ws, payload)
            else:
                await self._send_to_client(client_id, payload)

    def _session_visible(self, client_id: str, session: Session) -> bool:
        """一条终端对某个客户端是否可见 —— 「小黑屋」的唯一判据。

        只有两种：

        配对：终端挂着配对号（session.pair），这段配对的成员看得见。
            配对号查不到 = 记录作废，谁都看不见。
        私有：owner 自己，且 owner 确实是这台机器的宿主。
            无主（owner 为空）谁都不给 —— 「判不出来就不发」。

        注意：这里判断的是"服务端发不发"，不是"界面显不显示"。
        """
        if session.pair:
            pair = self.pairs.get(session.pair)
            return bool(pair) and client_id in pair.members
        if not session.owner:
            return False
        if not self._client_hosts(session.owner, session):
            # 脏归属：记在名下的客户端并不是这台机器的宿主（历史认领留下的）。
            # 退化成「无主」，交给这台机器自己的客户端，而不是当成别人的私有终端。
            return self._client_hosts(client_id, session)
        if session.owner != client_id:
            return False
        return self._client_hosts(client_id, session)

    def _client_hosts(self, client_id: str, session: Session) -> bool:
        """这个客户端是不是这台机器的宿主。

        会话的 node 为空（老协议没记）时放行：没有证据就按老行为处理，
        否则升级一次就把所有老终端都藏了。
        """
        if not session.node:
            return True
        client = self.clients.get(client_id)
        if client is None or not client.host:
            return False
        return client.host == session.node

    def _row_visible(self, client_id: str, row: Dict[str, Any]) -> bool:
        """列表里的一行（SESSION_LIST 的 item）是否该发给这个客户端。"""
        sid = str((row or {}).get("session_id") or "")
        session = self.sessions.get(sid) if sid else None
        if session is not None:
            return self._session_visible(client_id, session)
        # 没有会话记录的（老状态、宿主刚重启还没对齐）：只认行上的 owner。
        # 判不出来就不发 —— 宁可少显示一条，不可多泄露一条。
        return str((row or {}).get("owner") or "") == client_id

    # ------------------------------------------------------------ 房间

    def _client_call(self, client_id: str) -> Optional[Pair]:
        """这个客户端当前所在的那通电话（没有就 None）。

        client.room 存的就是 pair id。指针失效（relay 重启、配对被解除）就地清掉，
        否则这个人会被永久判成「通话中」：别人点他显示"对方忙"，他自己建不了新通话，
        而在线列表上他又显示空闲 —— 最难查的一类不一致。
        """
        client = self.clients.get(client_id)
        if client is None or not client.room:
            return None
        pair = self.pairs.get(client.room)
        if pair is None or not pair.active:
            LOG.info("清理失效的通话指针：%s -> %s", client_id[:8], client.room)
            client.room = ""
            return None
        return pair

    async def _send_to_client(self, client_id: str, payload: Dict[str, Any]) -> None:
        client = self.clients.get(client_id)
        if client is None:
            return
        for ws in list(client.conns):
            await self.send_json(ws, payload)

    def _peer_of(self, pair: Pair, client_id: str) -> str:
        for cid in pair.members:
            if cid != client_id:
                return cid
        return ""

    def _peer_of_pair(self, pair_id: str, client_id: str) -> Dict[str, Any]:
        """配对里的另一个人（给本人的卡片用）。查不到就返回空身份。"""
        pair = self.pairs.get(pair_id) if pair_id else None
        if pair is None:
            return {"client": "", "name": "", "host": "", "online": False}
        for cid in pair.members:
            if cid != client_id:
                peer = self.clients.get(cid)
                return {
                    "client": cid,
                    "name": peer.name if peer else "",
                    "host": peer.host if peer else "",
                    "online": bool(peer and peer.online),
                }
        return {"client": "", "name": "", "host": "", "online": False}

    @staticmethod
    def pair_id_of(a: str, b: str) -> str:
        """两个 client id 的确定性配对 id。

        排序后 hash：谁先发起、relay 重启、本地 `~/.rpty/peers/<id>/` 重算都是同一个值，
        两端不需要额外同步就能对上同一条关系。
        """
        key = "|".join(sorted([a, b]))
        return "p" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:12]

    async def _open_call(self, a: str, b: str) -> Pair:
        """双向同意后开始通话：两人各收一份 ROOM_OPEN，带对方的客户端卡片。

        通话态挂在 Pair 上（active/state），不再单独建"房间"对象 ——
        配对是长期关系，通话是它的一种状态。
        """
        pid = self.pair_id_of(a, b)
        pair = self.pairs.get(pid)
        if pair is None:
            pair = Pair(id=pid, members=sorted([a, b]), created_at=time.time())
            self.pairs[pid] = pair
        pair.active = True
        pair.state = "open"
        for cid in (a, b):
            client = self.clients.get(cid)
            if client is not None:
                client.pair = pid
                client.room = pid

        # 父键一次性挂上：这两个人现有的终端（不管什么时候开的）都归到这段配对下。
        # 终端跟着人走，不跟着上一段关系。
        retagged = 0
        for session in self.sessions.values():
            if session.owner in (a, b) and session.pair != pid:
                session.pair = pid
                retagged += 1
        if retagged:
            LOG.info("配对 %s 挂上 %d 条既有终端", pid, retagged)
        self._save_state()

        for cid in (a, b):
            peer_id = self._peer_of(pair, cid)
            peer = self.clients.get(peer_id)
            await self._send_to_client(
                cid,
                {
                    "type": "ROOM_OPEN",
                    "room": pid,
                    "pair": pid,
                    "members": pair.members,
                    "peer": {
                        "client": peer_id,
                        "name": peer.name if peer else "",
                        "host": peer.host if peer else "",
                    },
                },
            )
        for cid in (a, b):
            await self._push_session_lists(cid)
        LOG.info("通话开始 %s：%s <-> %s", pid, a[:8], b[:8])
        await self.broadcast_clients()
        return pair

    async def _close_call(self, room_id: str, reason: str, by: str = "") -> None:
        """结束通话：关系还在（Pair.active=False），终端一个都不动。

        旧语义里房间拥有终端、关房要销毁；现在终端属于宿主，通话只是"谁在看"。
        """
        pair = self.pairs.get(room_id)
        if pair is None or not pair.active:
            return
        pair.active = False
        pair.state = "open"
        timer = self._grace_timers.pop(room_id, None)
        if timer is not None:
            timer.cancel()

        for cid in pair.members:
            client = self.clients.get(cid)
            if client is not None and client.room == room_id:
                client.room = ""
            # by = 谁主动离开的（超时是空）。发起离开的那一端要显示「你已离开通话」，
            # 而不是第三人称的「通话已结束」。
            await self._send_to_client(
                cid,
                {
                    "type": "ROOM_CLOSED",
                    "room": room_id,
                    "pair": room_id,
                    "reason": reason,
                    "by": by,
                },
            )
            await self._push_session_lists(cid)
        LOG.info("通话结束 %s（%s）", room_id, reason)
        self._save_state()
        await self.broadcast_clients()

    async def _handle_unpair(self, ws: Any, client: Client, msg: Dict[str, Any]) -> None:
        """解除配对：配对号作废，挂在上面的终端记录随之作废（PTY 一并关掉）。

        「配对号是终端的父键」—— 父键没了，记录就不该存在。留着一堆没人能连的
        PTY 只是占宿主资源、扩泄漏面，所以这里明确收尾，不是偷偷留着。
        """
        pid = str(msg.get("pair") or client.pair or "")
        pair = self.pairs.get(pid) if pid else None
        if pair is None or client.id not in pair.members:
            await self._error(ws, "no_pair", "你们没有在配对中")
            return

        was_active = pair.active
        self.pairs.pop(pid, None)
        timer = self._grace_timers.pop(pid, None)
        if timer is not None:
            timer.cancel()
        # 父键作废 → 挂在上面的终端全部作废。
        orphans = [s for s in self.sessions.values() if s.pair == pid]
        for session in orphans:
            await self._retire_session(session, "unpaired")

        for cid in pair.members:
            member = self.clients.get(cid)
            if member is not None:
                if member.pair == pid:
                    member.pair = ""
                if member.room == pid:
                    member.room = ""
            # 正在通话中解除配对：先让两端退出通话界面，再关配对桌面。
            if was_active:
                await self._send_to_client(
                    cid,
                    {
                        "type": "ROOM_CLOSED",
                        "room": pid,
                        "pair": pid,
                        "reason": "unpaired",
                        "by": client.id,
                    },
                )
            await self._send_to_client(cid, {"type": "PAIR_CLOSED", "pair": pid, "by": client.id})

        for cid in pair.members:
            await self._push_session_lists(cid)
        LOG.info("配对 %s 解除（by %s），%d 条终端作废", pid, client.id[:8], len(orphans))
        self._save_state()
        await self.broadcast_clients()

    async def _retire_session(self, session: Session, reason: str) -> None:
        """作废一条终端记录：通知宿主关掉 PTY、关数据通道、从所有缓存与表里摘掉。

        父键查不到、宿主连续不报、配对解除，三条路都走这里 —— 语义统一：
        记录没了，PTY 也不该留着（否则宿主上多一个谁都连不上的孤儿进程）。
        """
        sid = session.id
        self.sessions.pop(sid, None)
        node = self.nodes.get(session.node) if session.node else None
        if node is not None and node.ws is not None:
            await self.send_json(
                node.ws, {"type": "SESSION_CLOSE", "session_id": sid, "target": node.id}
            )
        if session.token:
            await self._close_data_channel(session.token, reason)
        self._drop_from_lists(sid)

    def _prune_orphan_sessions(self) -> int:
        """启动时清理父键已经不在的终端记录。

        进程刚起，宿主还没连上来，不能在这里发 SESSION_CLOSE —— 只摘记录；
        宿主下次上报会带着旧 session_id 重新进来，当作新记录处理（没有父键）。
        """
        orphans = [s for s in self.sessions.values() if s.pair and s.pair not in self.pairs]
        for session in orphans:
            self.sessions.pop(session.id, None)
        return len(orphans)

    def _schedule_grace(self, pid: str, grace: Optional[float] = None) -> None:
        """一方断线后开始计时。期间重连就取消，超时才结束通话。"""
        if pid in self._grace_timers:
            return
        # 默认值在调用时取，不在定义时绑定 —— 否则测试改 ROOM_GRACE_SECONDS 不生效。
        delay = ROOM_GRACE_SECONDS if grace is None else grace

        async def _expire() -> None:
            try:
                await asyncio.sleep(delay)
                pair = self.pairs.get(pid)
                if pair is None or not pair.active or pair.state != "half":
                    return
                await self._close_call(pid, "peer_timeout")
            finally:
                self._grace_timers.pop(pid, None)

        self._grace_timers[pid] = asyncio.create_task(_expire())

    async def _room_sweep_once(self) -> None:
        """通话活性巡检：一通电话全靠两条活连接撑着。

        指针丢了、连接半死、relay 重启把通话态丢了而客户端还指着它 ——
        任何一种都会留下"幽灵通话"：实际上没人，别人点他却被回「对方在通话中」。
        这里按"真正还挂着这通电话的在线客户端数"兜底。
        """
        for pair in list(self.pairs.values()):
            if not pair.active:
                continue
            live = [
                cid
                for cid in pair.members
                if (c := self.clients.get(cid)) is not None and c.online and c.room == pair.id
            ]
            if len(live) >= 2:
                continue
            if len(live) == 1:
                # 一端在、一端不在：进入宽限，让在的人看到倒计时。
                if pair.id in self._grace_timers:
                    continue
                pair.state = "half"
                await self._send_to_client(
                    live[0],
                    {"type": "ROOM_PEER_GONE", "room": pair.id, "grace": ROOM_GRACE_SECONDS},
                )
                self._schedule_grace(pair.id)
                await self.broadcast_clients()
                continue
            # 一个人都没有：宽限一次后结束通话（重启恢复/半死连接走这里）。
            if pair.id in self._grace_timers:
                continue
            pair.state = "half"
            self._schedule_grace(pair.id)

    async def _room_sweep(self) -> None:
        while True:
            try:
                await asyncio.sleep(ROOM_SWEEP_SECONDS)
                await self._room_sweep_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # 巡检自己不能把 relay 带崩
                LOG.warning("房间巡检失败：%s", exc)

    async def _resume_room(self, client: Client) -> None:
        """重连回一通还活着的电话：取消宽限计时，通知对方"他回来了"。

        client 对象在最后一条连接断开时会被删掉，所以重连必须靠 pair.members 反查 ——
        这也正是"断网重连不掉线"的实现位置。
        """
        if not client.id:
            return
        for pair in self.pairs.values():
            if not pair.active or client.id not in pair.members:
                continue
            client.room = pair.id
            client.pair = pair.id
            timer = self._grace_timers.pop(pair.id, None)
            if timer is not None:
                timer.cancel()
            peer_id = self._peer_of(pair, client.id)
            peer = self.clients.get(peer_id)
            if pair.state == "half":
                pair.state = "open"
                await self._send_to_client(
                    peer_id, {"type": "ROOM_PEER_BACK", "room": pair.id}
                )
                LOG.info("通话 %s 成员 %s 重连，宽限取消", pair.id, client.id[:8])
            # 回来的这一端也要知道自己还在通话里，否则界面会停在列表上，
            # 而服务端其实已经把它算成成员了 —— 那种错位最难查。
            await self._send_to_client(
                client.id,
                {
                    "type": "ROOM_OPEN",
                    "room": pair.id,
                    "members": pair.members,
                    "pair": pair.id,
                    "peer": {
                        "client": peer_id,
                        "name": peer.name if peer else "",
                        "host": peer.host if peer else "",
                    },
                    "resumed": True,
                },
            )
            await self._push_session_lists(client.id)
            await self.broadcast_clients()
            return

    async def _handle_ctl_password(self, ws: Any, client: Client, msg: Dict[str, Any]) -> None:
        """客户端上报自己的密码**哈希**。relay 不算哈希、不见明文。

        PBKDF2 是故意慢的算法：放在只有 2 vCPU 的 relay 上跑等于给每次配对
        加一次 CPU 尖峰。哈希在客户端算（发的是 target 的 salt），relay 只做定长比较。
        """
        digest = str(msg.get("hash") or "").strip().lower()
        if len(digest) != 64 or any(ch not in "0123456789abcdef" for ch in digest):
            await self._error(ws, "password_bad_hash", "客户端算出的哈希格式不对，请升级客户端")
            return
        client.pw_hash = digest
        client.pw_default = bool(msg.get("default"))
        await self.send_json(ws, {"type": "PASSWORD_SET", "default": client.pw_default})
        # 列表上的「默认密码」标记要跟着变
        await self.broadcast_clients()

    @staticmethod
    def _clean_title(raw: Any) -> str:
        """标签名：去掉控制字符（终端标题里混进 \x1b 会把界面搞乱），截 24 字。"""
        text = "".join(ch for ch in str(raw or "") if ch.isprintable())
        return " ".join(text.split())[:SESSION_TITLE_MAX]

    async def _handle_session_rename(
        self, ws: Any, client: Client, msg: Dict[str, Any]
    ) -> None:
        """给一条终端改名：名字存在 relay 上，再推给所有看得见它的人。

        改的是**会话**不是标签：两端各自有一份标签视图，只有把名字落在
        同一个 Session 上，房间里「构建」才不会一边有一边没有。
        权限用 `_session_visible` —— 跟"能不能看见"同一个判据，
        看不见的终端自然也改不了名。
        """
        sid = str(msg.get("session_id") or "")
        if not sid:
            await self._error(ws, "no_session", "没说要改哪一条终端")
            return
        session = self.sessions.get(sid)
        if session is None:
            await self._error(ws, "no_session", "这条终端已经不在了")
            return
        if not client.id or not self._session_visible(client.id, session):
            await self._error(ws, "forbidden", "这条终端不在你的可见范围里")
            return
        title = self._clean_title(msg.get("title"))
        if not title:
            await self._error(ws, "empty_title", "名字不能为空")
            return
        if title == session.title:
            return
        session.title = title
        self._save_state()
        LOG.info("终端改名 %s -> %s（by %s）", sid[:8], title, (client.id or "-")[:8])
        payload = {"type": "SESSION_RENAME", "session_id": sid, "title": title}
        for other in list(self.clients.values()):
            if other.id and self._session_visible(other.id, session):
                await self._send_to_client(other.id, payload)

    async def _handle_room_join(self, ws: Any, client: Client, msg: Dict[str, Any]) -> None:
        """密码对了就建房 —— 中间不再有"对方同意"这一步。

        对方不需要在场操作，但**必须在线**：通话是两条活连接之间的耦合，
        给一个已经下线的人建通话没有意义。
        """
        target = str(msg.get("to") or "").strip()
        if not client.id:
            await self._error(ws, "need_client", "连接需要客户端身份")
            return
        if not target:
            await self._error(ws, "no_target", "没说要连谁")
            return
        if target == client.id:
            await self._error(ws, "self", "不能连自己")
            return
        if self._client_call(client.id) is not None:
            await self._error(ws, "busy", "你已经在通话中，先离开再说")
            return
        peer = self.clients.get(target)
        if peer is None or not peer.online:
            await self._error(ws, "offline", "对方不在线")
            return
        if peer.room:
            # 不告诉发起者"对方跟谁在一起"，只说忙。
            await self._error(ws, "peer_busy", "对方正在私密会话中")
            return
        if not peer.pw_hash:
            await self._error(ws, "no_password", "对方还没上报密码（对方客户端版本太旧）")
            return
        digest = str(msg.get("hash") or "").strip().lower()
        if len(digest) != 64 or not secrets.compare_digest(digest, peer.pw_hash):
            LOG.info("密码不匹配：%s -> %s", client.id[:8], target[:8])
            await self._error(ws, "bad_password", "密码不对")
            return
        await self._open_call(client.id, target)

    async def _error(self, ws: Any, code: str, message: str) -> None:
        await self.send_json(ws, {"type": "ERROR", "code": code, "message": message})

    # ---------------------------------------------------------------- 信令

    async def broadcast_ctls(self, payload: Dict[str, Any]) -> None:
        """把 agent 的消息分发给控制端 —— **按可见域逐个挑人**。

        以前这里是"所有人一份"：会话列表无差别广播，靠客户端按 owner 自己过滤显示。
        那是客户端自觉，不是隐私边界。房间模型要求服务端根本不发：
        房间外的连接不该收到房间内任何会话的 id、快照、字节。

        三种情形：

        - 带 `sessions` 列表的（SESSION_LIST）：每人一份，只留他能看的行；
        - 带 `session_id` 的（CREATED / CLOSED / 快照类）：看不见的人直接跳过；
        - 其它（NODE_ONLINE / NODES / CLIENTS 这些节点级状态）：广播，在线状态是公共信息。
        """
        if isinstance(payload.get("sessions"), list):
            payload = self.decorate_sessions(payload)

        rows = payload.get("sessions") if isinstance(payload.get("sessions"), list) else None
        sid = str(payload.get("session_id") or "")

        if rows is None and not sid:
            # 没有会话内容要按人裁剪（CLIENTS / NODES / NODE_ONLINE 这类）：
            # 序列化一次复用，别为每个客户端各 dump 一遍 —— 20 个客户端就是 20 次。
            text = json.dumps(payload, ensure_ascii=False)
            for ws in list(self.by_ws):
                await self._send_text(ws, text)
            return

        for ws, client in list(self.by_ws.items()):
            if rows is not None:
                visible = [row for row in rows if self._row_visible(client.id, row)]
                await self.send_json(ws, {**payload, "sessions": visible})
                continue
            if sid:
                session = self.sessions.get(sid)
                if session is not None and not self._session_visible(client.id, session):
                    continue
            await self.send_json(ws, payload)

    def decorate_sessions(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """广播前给每一行补上 owner / title / pair。

        owner：谁开的（客户端用来标「自己共享 / 对方共享」）。
        pair：父键，客户端给配对桌面分桶用。
        这里不再做任何"认领"：归属只来自创建端，不为无主会话编造主人。
        """
        rows = []
        for item in payload.get("sessions") or []:
            if isinstance(item, dict):
                sid = str(item.get("session_id") or "")
                session = self.sessions.get(sid) if sid else None
                rows.append(
                    {
                        **item,
                        "owner": session.owner if session is not None else "",
                        "title": session.title if session is not None else "",
                        "pair": session.pair if session is not None else "",
                    }
                )
            else:
                rows.append(item)
        return {**payload, "sessions": rows}

    async def broadcast_nodes(self) -> None:
        """节点上下线、改名、会话数变化时，把所有节点的概览推给控制端。"""
        await self.broadcast_ctls(
            {"type": "NODES", "nodes": [n.summary() for n in self.nodes.values()]}
        )
        # 客户端列表里的「N 个终端」是算出来的，跟着一起刷新
        await self.broadcast_clients()

    def clients_summary(self) -> List[Dict[str, Any]]:
        """在线客户端列表 —— 用户看到的就是这个，不是节点。

        表里一行就是一个客户端；同一个 client id 的两条连接已经在 Client.conns 里合并。
        匿名连接（不带 client 参数）归在 key="" 的桶里，不进列表。

        `busy` 是"这个人在通话中"，**不含对方是谁**：小黑屋不该在墙上挂牌子。
        第三方只需要知道点不动，不需要知道谁跟谁在聊。
        """
        out: List[Dict[str, Any]] = []
        for client in self.clients.values():
            if not client.id:
                continue
            node = self.nodes.get(client.host) if client.host else None
            # 卡片上写的是「这个客户端自己的终端数」，不是整台机器上有多少。
            alive = (
                {
                    str(row.get("session_id") or "")
                    for row in ((node.last_list or {}).get("sessions") or [])
                    if isinstance(row, dict)
                }
                if node
                else set()
            )
            # 走 _client_call 而不是 self.pairs.get：指针失效时就地清掉，
            # 否则卡片显示空闲、实际却谁也进不来。
            room = self._client_call(client.id)
            out.append(
                {
                    "client": client.id,
                    "name": client.name,
                    "host": client.host,
                    "online": True,
                    "host_name": node.name if node else "",
                    "host_online": bool(node and node.ws is not None),
                    # 宿主是什么系统：卡片上要标「Linux / macOS / Windows」。
                    # 同名机器（一台 Ubuntu、一台 MacBook，名字都是 zhaojian）光看名字会点错。
                    "platform": node.platform if node else "",
                    "busy": room is not None,
                    # 在通话中但一方掉线、正在等重连：列表上要写成「通话中 · 重连中」，
                    # 否则第三方会站在那儿白等一个已经不在的人。
                    "reconnecting": bool(room is not None and room.state == "half"),
                    # 有没有上报密码（没有就是老客户端，点也进不去）；
                    # 以及是否还在用默认弱口令 —— 这两条只描述"能不能进"和"该不该提醒"，
                    # 不泄露密码本身。
                    "password": bool(client.pw_hash),
                    "password_default": bool(client.pw_default),
                    "sessions": sum(
                        1
                        for sid, session in self.sessions.items()
                        if session.owner == client.id and sid in alive
                    ),
                    # 配对是长期关系：外面的人只知道"这家伙有搭子"，不知道是谁。
                    # 本人那一行由客户端按 pair id 自己取对方名字，relay 不漏成员名单。
                    "paired": bool(client.pair),
                }
            )
        return out

    async def broadcast_clients(self) -> None:
        await self.broadcast_ctls({"type": "CLIENTS", "clients": self.clients_summary()})

    def _apply_resize_to_lists(self, sid: str, cols: int, rows: int) -> None:
        """创建端改了窗口：把新尺寸写回缓存列表。

        不然新连上的客户端会拿旧行列去锁 xterm，换行位置和宿主对不上，
        窗口大小不一样时画面还会溢出容器。
        """
        for node in self.nodes.values():
            cached = node.last_list
            if not isinstance(cached, dict):
                continue
            sessions = cached.get("sessions")
            if not isinstance(sessions, list):
                continue
            changed = False
            next_sessions = []
            for item in sessions:
                if str((item or {}).get("session_id") or "") == sid:
                    item = {**item, "cols": cols, "rows": rows}
                    changed = True
                next_sessions.append(item)
            if changed:
                node.last_list = {**cached, "sessions": next_sessions}

    def _drop_from_lists(self, sid: str) -> None:
        """把某个会话从各节点的缓存列表里摘掉。

        不摘的话，后连上的客户端会从缓存里 adopt 一个已经被关掉的会话，
        拿到一块永远没有回显的黑屏。
        """
        for node in self.nodes.values():
            cached = node.last_list
            if not isinstance(cached, dict):
                continue
            sessions = cached.get("sessions")
            if not isinstance(sessions, list):
                continue
            node.last_list = {
                **cached,
                "sessions": [
                    item
                    for item in sessions
                    if str((item or {}).get("session_id") or "") != sid
                ],
            }

    async def handle_agent(self, ws: Any, node_id: str) -> None:
        left = self._kicked_left(f"node:{node_id}")
        if left:
            self._kick_warn(f"n:{node_id}", f"拒绝节点 {node_id}：禁入期还剩 {left} 秒")
            await ws.close(code=4003, reason="kicked")
            return
        node = self.nodes.get(node_id)
        if node is None:
            node = Node(id=node_id, name=node_id)
            self.nodes[node_id] = node

        previous = node.ws
        node.ws = ws
        if previous is not None and previous is not ws:
            LOG.info("节点 %s 重连，顶掉旧连接", node_id)
            await previous.close(code=4002, reason="replaced")

        LOG.info("节点 %s 上线 %s", node_id, ws.remote_address)
        await self.broadcast_ctls(
            {"type": "NODE_ONLINE", "node": node_id, "at": int(time.time())}
        )
        await self.broadcast_nodes()

        try:
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except (TypeError, ValueError):
                    LOG.warning("agent 发来非 JSON，丢弃")
                    continue
                if not isinstance(msg, dict):
                    continue
                kind = msg.get("type")

                if kind == "SESSION_SNAPSHOT":
                    # 快照只补给它要补的那个新 viewer，不能广播，
                    # 否则已经开着画面的端会被历史重画一遍。
                    await self.deliver_snapshot(msg)
                    continue

                if kind == "HOST_EXIT":
                    # 宿主正常退出前主动告别：这台机器上的终端全没了。
                    # 直接让所有控制端清掉，别让他们守着一屏灰标签等超时。
                    LOG.info("节点 %s 主动退出（HOST_EXIT）", node_id)
                    node.last_list = {
                        "type": "SESSION_LIST",
                        "node": node_id,
                        "name": node.name,
                        "sessions": [],
                    }
                    await self.broadcast_ctls(
                        {"type": "NODE_GONE", "node": node_id, "reason": "host_exit"}
                    )
                    await self.broadcast_nodes()
                    continue

                if kind == "HELLO":
                    node.name = str(msg.get("name") or node_id)
                    node.platform = str(msg.get("platform") or "")
                    LOG.info("节点 %s 自报名称 %s / %s", node_id, node.name, node.platform)
                    await self.broadcast_nodes()
                    continue

                # 顺手记住 session 的归属，resize / close 没带 target 时靠它路由。
                if kind == "SESSION_CREATED":
                    sid = str(msg.get("session_id") or "")
                    token = str(msg.get("data_token") or "")
                    if sid and token:
                        session = self._ensure_session(sid)
                        session.token = token
                        session.node = node_id
                elif kind == "SESSION_LIST":
                    dirty = False
                    alive: set = set()
                    for item in msg.get("sessions") or []:
                        if not isinstance(item, dict):
                            continue
                        sid = str(item.get("session_id") or "")
                        token = str(item.get("data_token") or "")
                        if not sid:
                            continue
                        alive.add(sid)
                        session = self._ensure_session(sid)
                        if token:
                            session.token = token
                            session.node = node_id
                        # 编号只认 relay 这一份。每个会话第一次出现时定号，之后不再变；
                        # 宿主自报的编号只在 relay 从没见过它时作为初值（relay 重启后的老会话），
                        # 没有再补一个，免得客户端拿到 0 只能自己数，两端数出不同的号。
                        if not session.index:
                            idx = item.get("index")
                            if isinstance(idx, int) and idx > 0:
                                session.index = idx
                            else:
                                session.index = self._next_index(session)
                            dirty = True
                        item["index"] = session.index
                        LOG.debug("列表定号 sid=%s index=%s", sid[:8], session.index)
                    # 宿主不再报的会话要摘掉：配对域的终端不随房间销毁，没人清就会一直挂在
                    # 两边桌面上，送进去的 SESSION_CREATE 也只会打到空气里。
                    # 只在**连续两次**缺席时才摘 —— agent 重连中途可能先报半份列表。
                    for sid, session in list(self.sessions.items()):
                        if session.node != node_id or sid in alive:
                            node.missing.pop(sid, None)
                            continue
                        misses = node.missing.get(sid, 0) + 1
                        node.missing[sid] = misses
                        if misses < 2:
                            continue
                        node.missing.pop(sid, None)
                        await self._retire_session(session, "stale")
                        LOG.info("宿主不再报会话 %s，作废", sid[:8])
                        dirty = True
                    # 新定下来的编号要落盘，否则 relay 重启后又从 1 数起。
                    if dirty:
                        self._save_state()
                    node.last_list = {
                        **msg,
                        "node": node_id,
                        "name": node.name,
                        "src": "agent",
                    }
                    # 列表变化往往意味着会话数变了，节点概览跟着更新。
                    await self.broadcast_ctls(node.last_list)
                    await self.broadcast_nodes()
                    continue

                await self.broadcast_ctls({**msg, "node": node_id, "src": "agent"})
        except ConnectionClosed:
            pass
        finally:
            if node.ws is ws:
                node.ws = None
                LOG.info("节点 %s 下线", node_id)
                await self.broadcast_ctls({"type": "NODE_OFFLINE", "node": node_id})
                await self.broadcast_nodes()

    async def handle_ctl(self, ws: Any) -> None:
        query = parse_qs(urlparse(ws_path(ws)).query)
        client_id = ((query.get("client") or [""])[0] or "").strip()
        client_name = ((query.get("name") or [""])[0] or "").strip()
        host_hint = ((query.get("host") or [""])[0] or "").strip()

        # 禁入期里就别再登记了：直接拒、直接关，让它安静地待到期满。
        left = self._kicked_left(client_id) if client_id else 0
        if left:
            self._kick_warn(f"c:{client_id}", f"拒绝客户端 {client_id[:8]}：禁入期还剩 {left} 秒")
            await self._error(
                ws, "kicked", f"这台客户端已被服务端暂时下线，约 {max(1, left // 60)} 分钟后可再连"
            )
            await ws.close(code=4003, reason="kicked")
            return

        # 名额检查要在登记之前做：老客户端重连（同一个 client_id）不占新名额，
        # 否则一次断线重连就可能被自己顶掉。
        known = self.clients.get(client_id) if client_id else None
        if known is None or not known.conns:
            live = sum(1 for c in self.clients.values() if c.conns)
            if live >= MAX_CLIENTS:
                LOG.warning(
                    "客户端连接数已达上限 %d，拒绝 %s", MAX_CLIENTS, ws.remote_address
                )
                await self._error(
                    ws,
                    "server_full",
                    f"服务端已满：最多同时 {MAX_CLIENTS} 个客户端，请稍后再试",
                )
                await ws.close(code=4010, reason="full")
                return

        client = self._ensure_client(ws, client_id, client_name, host_hint)

        LOG.info(
            "ctl 上线 %s（当前 %d 条连接，client=%s）",
            ws.remote_address,
            len(self.by_ws),
            client_id[:8] or "-",
        )
        await self.broadcast_clients()

        await self.send_json(
            ws,
            {
                "type": "HELLO",
                "agent_online": any(n.ws is not None for n in self.nodes.values()),
                "nodes": [n.summary() for n in self.nodes.values()],
                "clients": self.clients_summary(),
                # 客户端自己的配对关系：即使这次没在通话，桌面上也要按配对分桶
                # 把标签接回来（终端挂在配对号下，通话只是它的一个状态）。
                "pair": {
                    "id": client.pair,
                    "peer": self._peer_of_pair(client.pair, client.id),
                }
                if client.pair
                else None,
                "server_time": int(time.time()),
                "version": "1.4.0",
            },
        )
        # 先把各节点缓存的会话列表直接甩给新控制端 —— 它要在几百毫秒内知道
        # 每台机器上已经有谁在开终端，才不会急着自己新建一个。
        #
        # 注意这里必须逐行过滤：这是 client 刚连上的时刻，
        # 直接把 node.last_list 原样发出去，等于把别人配对的终端告诉他。
        await self._push_session_lists(client.id, ws)
        # 再让每个节点补发一次权威列表（缓存可能过期：刚关/刚建）。
        for node in self.nodes.values():
            if node.ws is not None:
                await self.send_json(node.ws, {"type": "CTL_ONLINE"})

        # 重连回来的可能正处在一通"等它回来"的电话里 —— 在 HELLO 之后把通话接上，
        # 顺序不能反：客户端要先认识自己是谁、有哪些客户端，再收到"你还在通话里"。
        await self._resume_room(client)

        try:
            async for raw in ws:
                try:
                    msg = json.loads(raw)
                except (TypeError, ValueError):
                    LOG.warning("ctl 发来非 JSON，丢弃")
                    continue
                if not isinstance(msg, dict):
                    continue

                await self._handle_ctl_signal(ws, client, msg)
        except ConnectionClosed:
            pass
        finally:
            await self._detach_client(ws)

    async def _handle_ctl_signal(self, ws: Any, client: Client, msg: Dict[str, Any]) -> None:
        msg_type = msg.get("type")

        if msg_type == "CTL_HOST":
            # 客户端认领了自己的宿主（本机 agent）。列表按客户端展示，
            # 这条归属决定了「进入这个客户端」到底连到哪台机器的终端。
            host = str(msg.get("host") or "").strip()
            if client.host != host:
                client.host = host
                LOG.info("客户端 %s 认领宿主 %s", (client.id or "-")[:8], host or "-")
                await self.broadcast_clients()
            return

        if msg_type == "CTL_PASSWORD":
            await self._handle_ctl_password(ws, client, msg)
            return

        if msg_type == "ROOM_JOIN":
            await self._handle_room_join(ws, client, msg)
            return

        if msg_type == "SESSION_RENAME":
            await self._handle_session_rename(ws, client, msg)
            return

        if msg_type == "ROOM_LEAVE":
            pair = self._client_call(client.id)
            if pair is None:
                await self._error(ws, "no_room", "你不在通话中")
                return
            await self._close_call(pair.id, "left", by=client.id)
            return

        if msg_type == "PAIR_UNPAIR":
            await self._handle_unpair(ws, client, msg)
            return

        if msg_type == "CTL_KICK":
            # 从服务端把某台机器 / 某个客户端「软踢」下去。
            # 关掉它现在的连接，并在 N 分钟（默认 30）内拒绝它重连；minutes<=0 是解禁。
            target_client = str(msg.get("client") or "").strip()
            target_node = str(msg.get("node") or "").strip()
            try:
                minutes = int(msg.get("minutes") or 30)
            except (TypeError, ValueError):
                minutes = 30
            if not target_client and not target_node:
                await self.send_json(
                    ws, {"type": "ERROR", "code": "bad_target", "message": "要给 client 或 node"}
                )
                return
            done = []
            if target_client:
                self._kick(target_client, minutes)
                victim = self.clients.get(target_client)
                for sock in list(victim.conns) if victim else []:
                    await sock.close(code=4003, reason="kicked")
                done.append(f"client={target_client[:8]}")
            if target_node:
                self._kick(f"node:{target_node}", minutes)
                victim_node = self.nodes.get(target_node)
                if victim_node is not None and victim_node.ws is not None:
                    await victim_node.ws.close(code=4003, reason="kicked")
                # 它开着的终端数据通道也要断，不然画面还在流。
                for ch in list(self.channels.values()):
                    if ch.node == target_node and ch.agent is not None:
                        try:
                            await ch.agent.close(code=4003, reason="kicked")
                        except Exception:  # noqa: BLE001
                            pass
                done.append(f"node={target_node}")
            LOG.warning(
                "服务端踢下线 %s：%s %d 分钟",
                ",".join(done),
                "解禁" if minutes <= 0 else "禁入",
                abs(minutes),
            )
            await self.broadcast_clients()
            await self.broadcast_nodes()
            await self.send_json(
                ws,
                {"type": "KICKED", "targets": done, "minutes": minutes},
            )
            return

        if msg_type == "CTL_LEAVE":
            # 客户端主动断开：**不连坐别人**。每个客户端是独立个体，
            # 它走了只是从在线列表里消失，别人照常连着。
            # 名字和宿主先留着 —— 等 ws 真断掉，finally 里连人带记录一起移除，
            # 期间列表不会闪出一条「没有名字、宿主未上线」的僵尸卡。
            LOG.info(
                "客户端 %s 主动断开（%s）",
                str(msg.get("by") or "-")[:8],
                client.name or "-",
            )
            return

        if msg_type not in ("SESSION_CREATE", "SESSION_CLOSE", "SESSION_RESIZE", "PING"):
            # 其它类型直接回显错误，避免静默吞掉。
            await self.send_json(
                ws,
                {"type": "ERROR", "code": "bad_type", "message": f"未知信令 {msg_type}"},
            )
            return

        if msg_type == "PING":
            await self.send_json(ws, {"type": "PONG", "at": int(time.time())})
            return

        node = self.resolve_node(msg)
        if node is None or node.ws is None:
            await self.send_json(
                ws,
                {
                    "type": "ERROR",
                    "code": "node_offline" if msg.get("target") else "no_target",
                    "message": (
                        f"节点 {msg.get('target')} 不在线"
                        if msg.get("target")
                        else "有多个节点在线，需要指定 target"
                    ),
                    "node": msg.get("target"),
                    "ref": msg.get("request_id"),
                },
            )
            return

        sid = str(msg.get("session_id") or "")
        token = str(msg.get("data_token") or "")

        if msg_type == "SESSION_CREATE":
            # 谁建谁定尺寸。attach 来的端只镜像，不改 PTY 大小。
            if token:
                channel = self._ensure_channel(token)
                channel.creator = ws
                channel.node = node.id
            # 编号由 relay 全局分配：多节点各自从 1 数必然撞号。
            # 但只在第一次见到这个会话时发号 —— 客户端重连会把自己建的会话
            # 补发一遍 SESSION_CREATE，重新发号会让同一个终端在两台机器上
            # 显示成两个不同的编号。
            session = self._ensure_session(sid) if sid else None
            if session is not None:
                session.node = node.id
                if token:
                    session.token = token
                # 归属只记「谁开的」；父键挂上这段配对，渲染层按它分桶。
                if client.id and not session.owner:
                    session.owner = client.id
                if client.pair:
                    session.pair = client.pair
            # 编号由创建端给（它自己数自己那批，两端看到的号才对得上）。
            # relay 只在没给/非法时兜底 max+1（要先有 owner/pair，兜底才数得对）。
            if session is not None and session.index:
                msg["index"] = session.index
            else:
                want = msg.get("index")
                if isinstance(want, int) and want > 0:
                    if session is not None:
                        session.index = want
                elif session is not None:
                    session.index = self._next_index(session)
                msg["index"] = session.index if session is not None else 0
            self.stats["sessions_opened"] += 1
            # 新建的会话带上了归属与编号，立刻落盘。
            self._save_state()
        else:
            session = self.sessions.get(sid)
            channel = self.channels.get(session.token) if session and session.token else None
            if (
                msg_type == "SESSION_RESIZE"
                and channel is not None
                and channel.creator is not None
                and channel.creator is not ws
            ):
                # 镜像端不改 PTY 尺寸，否则两端会互相拉扯、画面来回跳。
                LOG.debug("忽略非 owner 的 resize sid=%s", sid[:8])
                return

            if msg_type == "SESSION_RESIZE":
                # 尺寸只由创建端决定。转给宿主的同时广播给其它控制端，
                # 让镜像端立刻换锁，不用等下一份 SESSION_LIST。
                try:
                    new_cols = int(msg.get("cols") or 0)
                    new_rows = int(msg.get("rows") or 0)
                except (TypeError, ValueError):
                    new_cols = new_rows = 0
                if new_cols < 20 or new_rows < 5:
                    # 客户端还没布局时量出的荒唐尺寸，别把 PTY 压坏。
                    LOG.warning("丢弃异常 resize %sx%s sid=%s", new_cols, new_rows, sid[:8])
                    return
                if session is not None:
                    session.cols = new_cols
                    session.rows = new_rows
                self._apply_resize_to_lists(sid, new_cols, new_rows)
                await self.broadcast_ctls(
                    {
                        "type": "SESSION_RESIZED",
                        "session_id": sid,
                        "node": node.id,
                        "cols": new_cols,
                        "rows": new_rows,
                    }
                )

            if msg_type == "SESSION_CLOSE":
                if sid:
                    # 有人主动点了 ×：从缓存里摘掉，并告诉所有控制端"这是关掉的，
                    # 不是断了" —— 他们要把标签留成灰色，而不是继续当活着。
                    self._drop_from_lists(sid)
                    await self.broadcast_ctls(
                        {
                            "type": "SESSION_CLOSED",
                            "session_id": sid,
                            "node": node.id,
                            "reason": "ctl",
                        }
                    )
                    await self.broadcast_nodes()

        await self.send_json(node.ws, {**msg, "src": "ctl"})

    async def _detach_client(self, ws: Any) -> None:
        """一条控制端连接走了：摘掉这条连接；最后一条走了才把这个人从表里删掉。

        在房间里的人走了，不是"我自己下线"这么简单：房间是强耦合的，一方走另一方也完蛋。
        这里只进入 **宽限期**（默认 30 秒）——断网重连接得上就当无事发生，超时才关房。
        这么设计是因为 PTY 会随房间一起销毁，立刻关等于 Wi-Fi 抖一下丢一次工作。
        """
        client = self.by_ws.pop(ws, None)
        if client is None:
            return
        client.conns.discard(ws)
        if client.online:
            await self.broadcast_clients()
            return

        gone = client.id
        room = self._client_call(gone) if gone else None
        self.clients.pop(client.id, None)
        LOG.info("ctl 下线 %s（剩 %d 条连接）", ws.remote_address, len(self.by_ws))
        # 在线列表就是"此刻连着 wss 的客户端"，走了立刻从列表里消失
        await self.broadcast_clients()

        if room is not None:
            room.state = "half"
            peer_id = self._peer_of(room, gone)
            await self._send_to_client(
                peer_id,
                {
                    "type": "ROOM_PEER_GONE",
                    "room": room.id,
                    "grace": ROOM_GRACE_SECONDS,
                },
            )
            self._schedule_grace(room.id)
            await self.broadcast_clients()

        if not self.by_ws:
            for node in self.nodes.values():
                if node.ws is not None:
                    await self.send_json(node.ws, {"type": "CTL_OFFLINE"})

    def _next_index(self, session: Session) -> int:
        """兜底编号：同一段配对（没配对就同一个 owner）里现有最大号 + 1。

        正常路径上编号由创建端给；这里只处理"客户端没给"的边角情况。
        会话数上限 32，扫一遍代价可以忽略，不额外维护计数器。
        """
        peers = [
            other.index
            for other in self.sessions.values()
            if other.index
            and (
                (session.pair and other.pair == session.pair)
                or (not session.pair and other.owner == session.owner)
            )
        ]
        return (max(peers) if peers else 0) + 1

    def resolve_node(self, msg: Dict[str, Any]) -> Optional[Node]:
        """决定这条信令该发给哪个节点。

        优先 target；否则按 session_id 反查（resize/close 常不带 target）；
        再否则：只有一个节点在线就用它 —— 兼容单机时代的老客户端。
        """
        target = str(msg.get("target") or "")
        if target:
            return self.nodes.get(target)

        sid = str(msg.get("session_id") or "")
        if sid:
            session = self.sessions.get(sid)
            if session is not None and session.node:
                return self.nodes.get(session.node)

        online = [n for n in self.nodes.values() if n.ws is not None]
        return online[0] if len(online) == 1 else None

    # ---------------------------------------------------------------- 数据

    def _next_cid(self) -> str:
        self._cid_seq += 1
        return f"v{self._cid_seq}"

    def _drop_channel_if_idle(self, token: str) -> None:
        channel = self.channels.get(token)
        if channel is None:
            return
        if channel.agent is None and not channel.viewers:
            self.channels.pop(token, None)

    def _session_by_token(self, token: str) -> Optional[Session]:
        """按 data_token 反查会话。会话数在几十的量级，线性扫足够。"""
        for session in self.sessions.values():
            if session.token == token:
                return session
        return None

    async def handle_data(
        self,
        ws: Any,
        token: str,
        role: str,
        node_id: str = "",
        client_id: str = "",
        resume: bool = False,
    ) -> None:
        """一个 data_token 下的多播通道。

        role=agent：唯一一条，PTY 宿主。它发来的字节广播给所有 viewer。
        role=ctl  ：观看者。**必须带 client 身份**，且这条会话对它是可见的；
                    否则 4003 —— 拿着 token 直连也进不来，这是小黑屋在数据面的那道门。
        """
        session = self._session_by_token(token)
        if role == "ctl":
            allowed = bool(session) and bool(client_id) and self._session_visible(
                client_id, session
            )
            if not allowed:
                LOG.warning(
                    "数据面拒绝：token=%s client=%s（会话 %s）",
                    token[:8],
                    client_id[:8] or "-",
                    "不存在" if session is None else "不可见",
                )
                await ws.close(code=4003, reason="forbidden")
                return

        channel = self._ensure_channel(token)

        if role == "agent":
            # 数据面同样认禁入名单：只踢控制连接不够，老的 data 通道会自己重连回来，
            # 屏幕上就还是它在动。
            owner = node_id or channel.node or ""
            left = self._kicked_left(f"node:{owner}") if owner else 0
            if left:
                self._kick_warn(
                    f"d:{owner}", f"拒绝数据通道 {token[:8]}：节点 {owner} 禁入期还剩 {left} 秒"
                )
                await ws.close(code=4003, reason="kicked")
                return
            previous = channel.agent
            channel.agent = ws
            # 老版本 agent 的 data_url 不带 node，用通道上记的节点兜底。
            if not node_id:
                node_id = channel.node
                if not node_id:
                    online = [n for n in self.nodes.values() if n.ws is not None]
                    if len(online) == 1:
                        node_id = online[0].id
            if node_id:
                channel.node = node_id
            if previous is not None and previous is not ws:
                LOG.info("数据通道 %s 的 agent 重连，顶掉旧连接", token[:8])
                try:
                    await previous.close(code=4002, reason="replaced")
                except Exception:  # noqa: BLE001
                    pass
            LOG.info("数据通道 %s agent 侧已连（viewer %d 个）", token[:8], len(channel.viewers))
            try:
                async for chunk in ws:
                    if isinstance(chunk, str):
                        chunk = chunk.encode("utf-8")
                    self.stats["bytes_from_agent"] += len(chunk)
                    # 通道可能被重建过（房间关了又开）：每条都按 token 现取，
                    # 否则字节会写进一个已经没人管的旧对象，所有人都收不到。
                    live = self.channels.get(token) or channel
                    for viewer in list(live.viewers.values()):
                        if viewer.ready:
                            await self._send_bytes(viewer.ws, chunk)
                        elif (
                            len(viewer.queue) < VIEWER_QUEUE_MAX
                            and viewer.queue_bytes + len(chunk) <= VIEWER_QUEUE_BYTES
                        ):
                            # 还没拿到快照，先攒着，别和历史串序。
                            viewer.queue.append(chunk)
                            viewer.queue_bytes += len(chunk)
                        else:
                            # 一直不收的人不该占用这台机器的内存：断开，让它重连走快照。
                            LOG.info(
                                "viewer %s 积压 %d 字节，断开（通道 %s）",
                                viewer.cid,
                                viewer.queue_bytes,
                                token[:8],
                            )
                            await self._drop_viewer(live, viewer, 4009, "slow")
            except ConnectionClosed:
                pass
            finally:
                if channel.agent is ws:
                    channel.agent = None
                    LOG.info("数据通道 %s agent 侧断开", token[:8])
                self._drop_channel_if_idle(token)
            return

        # ---- viewer
        cid = self._next_cid()
        viewer = Viewer(cid=cid, ws=ws, token=token)
        channel.viewers[cid] = viewer
        self.viewers[cid] = viewer
        LOG.info("数据通道 %s viewer %s 加入（共 %d）", token[:8], cid, len(channel.viewers))

        # 通道上没记 node（历史状态、或 viewer 比 agent 先到）时，用会话自己记的 node 兜底，
        # 不然后面就发不出 VIEWER_JOINED，新 viewer 永远等不到快照。
        if not channel.node and session is not None and session.node:
            channel.node = session.node
        owner_node = self.nodes.get(channel.node or "")
        if resume:
            # 画面还在屏幕上：不补快照，直接开始收增量。
            # 这一步也是"空闲终端 5 秒一次重连"的病根 —— 没有快照就没有字节，
            # 客户端会以为没连上。
            viewer.ready = True
            LOG.info("数据通道 %s viewer %s 复用画面（不再重放）", token[:8], cid)
        elif owner_node is not None and owner_node.ws is not None:
            # 请 agent 回一份环形缓冲，只补这个新来的。
            # 注意：必须走信令连接 /agent —— 数据通道里的一切字节都会被当成
            # 键盘输入写进 PTY，信令发到那里就会把 JSON 打到终端上。
            await self.send_json(
                owner_node.ws,
                {"type": "VIEWER_JOINED", "data_token": token, "cid": cid, "resume": False},
            )
            # 兜底：agent 那边卡住（信令断、会话没了）也不能让 viewer 一直等，
            # 否则它收到的增量会无限期排队，看起来就是「连上了但没画面」。
            asyncio.get_running_loop().call_later(2.5, self._force_ready, cid)
        else:
            # 没有历史可补，直接开始收（等它重连后自动续上）。
            viewer.ready = True

        try:
            async for chunk in ws:
                if isinstance(chunk, str):
                    chunk = chunk.encode("utf-8")

                # 客户端偶尔会发一条控制帧（目前只有 RESYNC）：它发现收到的序号
                # 跳了号，说明中间漏了字节，要求重新对齐一次起点。
                # 数据通道里其它字节一律当键盘输入，所以必须先认出来再转发。
                if chunk[:1] == b"{":
                    try:
                        ctl = json.loads(chunk.decode("utf-8"))
                    except (UnicodeDecodeError, ValueError):
                        ctl = None
                    if isinstance(ctl, dict) and ctl.get("type") == "RESYNC":
                        await self._resync_viewer(channel, viewer)
                        continue

                self.stats["bytes_from_ctl"] += len(chunk)
                agent_ws = channel.agent
                if agent_ws is not None:
                    try:
                        await agent_ws.send(chunk)
                    except Exception:  # noqa: BLE001
                        LOG.debug("转发按键到 agent 失败", exc_info=True)
        except ConnectionClosed:
            pass
        finally:
            channel.viewers.pop(cid, None)
            self.viewers.pop(cid, None)
            LOG.info("数据通道 %s viewer %s 离开（剩 %d）", token[:8], cid, len(channel.viewers))
            self._drop_channel_if_idle(token)

    async def _drop_viewer(
        self, channel: "Channel", viewer: "Viewer", code: int, reason: str
    ) -> None:
        """踢掉单个观看者：通道和别的观看者不受影响。"""
        channel.viewers.pop(viewer.cid, None)
        self.viewers.pop(viewer.cid, None)
        try:
            await viewer.ws.close(code=code, reason=reason)
        except Exception:  # noqa: BLE001 - 对端可能已经断了
            pass

    async def _detach_viewers(self, token: str, reason: str) -> None:
        """只关观看者，保留通道本身（agent 连接 + node 归属）。

        用于「借来的终端」散场：PTY 还在、通道还得能被人重新挂上来。
        """
        channel = self.channels.get(token)
        if channel is None:
            return
        for viewer in list(channel.viewers.values()):
            self.viewers.pop(viewer.cid, None)
            try:
                await viewer.ws.close(code=4008, reason=reason)
            except Exception:  # noqa: BLE001 - 对端可能已经断了
                pass
        channel.viewers.clear()
        self._drop_channel_if_idle(token)

    async def _close_data_channel(self, token: str, reason: str) -> None:
        """关掉一条数据通道上的所有 viewer 并摘掉通道。

        会话被销毁时必须走这里：否则 viewer 连接还挂着，画面冻在最后一帧，
        用户完全看不出后台已经没了。
        """
        channel = self.channels.pop(token, None)
        if channel is None:
            return
        for viewer in list(channel.viewers.values()):
            self.viewers.pop(viewer.cid, None)
            try:
                await viewer.ws.close(code=4008, reason=reason)
            except Exception:  # noqa: BLE001 - 对端可能已经断了
                pass
        channel.viewers.clear()

    async def _send_text(self, ws: Any, text: str) -> None:
        """已经是 JSON 字符串了，直接发，不再序列化。"""
        try:
            await ws.send(text)
        except ConnectionClosed:
            pass
        except Exception:  # noqa: BLE001
            LOG.debug("send_text 失败", exc_info=True)

    async def _send_bytes(self, ws: Any, chunk: bytes) -> None:
        try:
            await ws.send(chunk)
        except ConnectionClosed:
            pass
        except Exception:  # noqa: BLE001
            LOG.debug("推送字节失败", exc_info=True)

    async def _resync_viewer(self, channel: "Channel", viewer: "Viewer") -> None:
        """客户端要求重新对齐：倒掉排队的增量，重新问 agent 要一份起点。

        倒掉是对的 —— 那些增量属于「漏掉字节之前的那段画面」，
        留着重放只会继续错位。
        """
        viewer.ready = False
        viewer.queue = []
        viewer.queue_bytes = 0
        if channel.agent is None or channel.agent.closed:
            LOG.info("viewer %s 要求重同步，但通道没有 agent", viewer.cid)
            return
        LOG.info("viewer %s 要求重同步（通道 %s）", viewer.cid, viewer.token[:8])
        await self.send_json(
            channel.agent,
            {"type": "VIEWER_JOINED", "data_token": viewer.token, "cid": viewer.cid, "resume": False},
        )
        asyncio.get_running_loop().call_later(2.5, self._force_ready, viewer.cid)

    def _force_ready(self, cid: str) -> None:
        viewer = self.viewers.get(cid)
        if viewer is None:
            return
        if viewer.ready:
            return
        LOG.warning("viewer %s 等快照超时，直接放开增量", cid)
        # 复用 deliver_snapshot 的收尾逻辑：先把排队的增量按序放出去，再置 ready。
        asyncio.get_running_loop().create_task(self.deliver_snapshot({"cid": cid}))

    async def deliver_snapshot(self, msg: Dict[str, Any]) -> None:
        """agent 的「起点」元信息按 cid 定向投递，并把它排队中的增量放行。

        不再转发任何历史字节：环形缓冲是原始字节的尾巴，起点会落在半条转义序列
        中间，写进一个空白终端就是错位残帧。现在只告诉客户端「你的起点序号是多少」，
        agent 那边同时抖动一次窗口尺寸，让应用自己重画一屏。
        """
        cid = str(msg.get("cid") or "")
        viewer = self.viewers.get(cid)
        if viewer is None:
            return

        meta = {
            "type": "SNAPSHOT",
            "seq": int(msg.get("seq") or 0),
            "cols": int(msg.get("cols") or 0),
            "rows": int(msg.get("rows") or 0),
        }
        try:
            await viewer.ws.send(json.dumps(meta))
        except ConnectionClosed:
            return
        except Exception:  # noqa: BLE001
            LOG.debug("发快照元信息失败", exc_info=True)
            return

        # 历史先到，随后放开排队中的增量：这些增量的 seq 一定 >= 元信息里的起点，
        # 客户端按序号消费，重叠的会被自己裁掉。
        viewer.ready = True
        queued = viewer.queue
        viewer.queue = []
        viewer.queue_bytes = 0
        for chunk in queued:
            await self._send_bytes(viewer.ws, chunk)
        LOG.debug("快照元信息已投递 cid=%s seq=%s（放行 %d 条增量）", cid, meta["seq"], len(queued))

def _const_eq(a: str, b: str) -> bool:
    """固定时间字符串比较，避免通过响应时间猜 token。"""
    if len(a) != len(b):
        return False
    diff = 0
    for x, y in zip(a.encode(), b.encode()):
        diff |= x ^ y
    return diff == 0


async def main() -> None:
    token = os.environ.get("RPty_TOKEN", "").strip()
    if not token:
        sys.exit("启动失败：环境变量 RPty_TOKEN 未设置")

    host = os.environ.get("RPty_HOST", "127.0.0.1")
    port = int(os.environ.get("RPty_PORT", "8765"))

    logging.basicConfig(
        level=os.environ.get("RPty_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    # websockets 自己的连接日志对排查没用，而被踢下线的机器会不停敲门，
    # 每秒好几行「connection rejected」。真正有用的事件 relay 都单独 LOG 了。
    logging.getLogger("websockets.server").setLevel(logging.WARNING)

    relay = Relay(token)

    async with ws_serve(
        relay.handle,
        host,
        port,
        max_size=MAX_MESSAGE,
        ping_interval=20,
        ping_timeout=20,
        process_request=relay.process_request,
    ):
        LOG.info("relay 监听 ws://%s:%d", host, port)
        sweep = asyncio.get_running_loop().create_task(relay._room_sweep())
        stop = asyncio.get_running_loop().create_future()

        def _graceful() -> None:
            if not stop.done():
                stop.set_result(None)

        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                asyncio.get_running_loop().add_signal_handler(sig, _graceful)
            except NotImplementedError:
                pass

        await stop
        sweep.cancel()
        LOG.info("收到退出信号，正在关闭")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
