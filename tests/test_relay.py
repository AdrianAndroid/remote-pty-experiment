"""
relay 状态机的集成测 —— 用假 ws 直接驱动 handle_agent / handle_ctl / handle_data。

不起服务、不占端口：`Relay.handle(ws)` 拿到什么 ws 就用什么 ws，所以给一个
鸭子类型的假连接（有 path / send / close / 异步迭代）就能跑完整条链路。

跑法：
    cd ~/rpty && python3.12 -m unittest discover -s tests -v
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import sys
import tempfile
import unittest
from typing import Optional

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server"))

import relay  # noqa: E402

TOKEN = "tok-123"


_STOP = object()  # 塞进队列表示连接关闭


class FakeWS:
    """够用的假 WebSocket：只为 relay 用到的四个能力。"""

    def __init__(self, path: str) -> None:
        self.path = path
        self.remote_address = ("127.0.0.1", 5000)
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.sent: list = []
        self.closed: tuple | None = None

    # ---- relay 用到的东西

    async def send(self, payload) -> None:
        self.sent.append(payload)

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed = (code, reason)
        self.inbox.put_nowait(_STOP)

    def __aiter__(self) -> "FakeWS":
        return self

    async def __anext__(self):
        item = await self.inbox.get()
        if item is _STOP:
            raise StopAsyncIteration
        return item

    # ---- 测试侧

    def feed(self, payload) -> None:
        self.inbox.put_nowait(payload)

    def end(self) -> None:
        self.inbox.put_nowait(_STOP)

    def events(self) -> list:
        out = []
        for item in self.sent:
            if isinstance(item, str):
                try:
                    out.append(json.loads(item))
                except ValueError:
                    continue
        return out

    def of_type(self, kind: str) -> list:
        return [e for e in self.events() if e.get("type") == kind]

    def last(self, kind: str):
        found = self.of_type(kind)
        return found[-1] if found else None

    def binary(self) -> list:
        return [item for item in self.sent if isinstance(item, bytes)]


class RelayTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["RPTY_STATE_FILE"] = os.path.join(self.tmp.name, "relay-state.json")
        self.relay = relay.Relay(TOKEN)
        self.wss: list[FakeWS] = []
        self.tasks: list[asyncio.Task] = []

    async def asyncTearDown(self) -> None:
        for ws in self.wss:
            ws.end()
        await asyncio.sleep(0.02)
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        self.tmp.cleanup()

    # ---------------------------------------------------------------- 工具

    def spawn(self, path: str) -> FakeWS:
        ws = FakeWS(path)
        self.wss.append(ws)
        self.tasks.append(asyncio.create_task(self.relay.handle(ws)))
        return ws

    async def settle(self, times: int = 4) -> None:
        for _ in range(times):
            await asyncio.sleep(0.005)

    async def feed(self, ws: FakeWS, payload) -> None:
        if isinstance(payload, (str, bytes)):
            ws.feed(payload)
        else:
            ws.feed(json.dumps(payload))
        await self.settle()

    async def agent(self, node: str = "n1", name: str = "mini") -> FakeWS:
        ws = self.spawn(f"/agent?node={node}&token={TOKEN}")
        await self.settle()
        await self.feed(ws, {"type": "HELLO", "node_id": node, "name": name, "platform": "darwin"})
        return ws

    async def client(
        self,
        cid: str,
        name: str = "",
        host: str = "",
        primary: bool = False,
        password: Optional[str] = "admin123",
    ) -> FakeWS:
        query = f"?client={cid}&token={TOKEN}"
        if name:
            query += f"&name={name}"
        if host:
            query += f"&host={host}"
        if primary:
            query += "&primary=1"
        ws = self.spawn("/ctl" + query)
        await self.settle()
        if password is not None:
            # 真实客户端连上就上报自己的密码**哈希**（salt = 自己的 client id）。
            await self.feed(
                ws,
                {
                    "type": "CTL_PASSWORD",
                    "hash": self.digest(password, cid),
                    "default": password == relay.DEFAULT_PASSWORD,
                },
            )
        return ws

    @staticmethod
    def digest(password: str, client_id: str) -> str:
        """客户端侧算的配对口令哈希（salt = 目标/自己的 client id）。"""
        return hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), client_id.encode("utf-8"), relay.PASSWORD_ROUNDS
        ).hex()

    async def create(
        self,
        ctl: FakeWS,
        sid: str = "s1",
        token: str = "t1",
        target: str = "n1",
        scope: str = "pair",
    ) -> None:
        """新建一条会话。

        scope="pair" = 新客户端：终端属于宿主，但两个人共看同一批（编号按配对统一，
        关房不销毁）。scope="" = 老客户端：沿用房间/私有桌面那套语义。
        """
        await self.feed(
            ctl,
            {
                "type": "SESSION_CREATE",
                "session_id": sid,
                "data_token": token,
                "cols": 100,
                "rows": 30,
                "target": target,
                "scope": scope or None,
            },
        )

    async def open_agent_data(self, token: str = "t1", node: str = "n1") -> FakeWS:
        ws = self.spawn(f"/d/{token}?role=agent&node={node}&token={TOKEN}")
        await self.settle()
        return ws

    async def open_viewer(
        self, token: str = "t1", client_id: str = "c1", resume: bool = False
    ) -> FakeWS:
        """数据面必须带 client 身份：relay 会按会话可见域校验。"""
        suffix = "&resume=1" if resume else ""
        ws = self.spawn(f"/d/{token}?role=ctl&client={client_id}{suffix}&token={TOKEN}")
        await self.settle()
        return ws

    async def answer_snapshots(self, agent_ws: FakeWS, data: bytes = b"") -> None:
        """把 relay 发的 VIEWER_JOINED 逐条回应成 SESSION_SNAPSHOT。"""
        for event in agent_ws.of_type("VIEWER_JOINED"):
            await self.feed(
                agent_ws,
                {
                    "type": "SESSION_SNAPSHOT",
                    "cid": event["cid"],
                    "data_token": event["data_token"],
                    "data": base64.b64encode(data).decode() if data else "",
                },
            )

    # ---------------------------------------------------------------- 鉴权与握手

    async def test_bad_token_closed(self) -> None:
        ws = self.spawn("/ctl?client=c1&token=wrong")
        await self.settle()
        self.assertEqual(ws.closed[0], 4001)
        self.assertEqual(ws.events(), [])

    async def test_client_cap_rejects_eleventh(self) -> None:
        """最多 10 个客户端身份，第 11 个被拒；同名重连不受影响。"""
        await self.agent("n1")
        for i in range(relay.MAX_CLIENTS):
            await self.client(f"c{i}")
        self.assertEqual(len([c for c in self.relay.clients.values() if c.conns]), 10)

        extra = self.spawn("/ctl?client=c-extra&token=" + TOKEN)
        await self.settle()
        self.assertEqual(extra.closed[0], 4010, "名额满了要按 4010 关掉")
        self.assertEqual(extra.last("ERROR")["code"], "server_full")

        # 已经在场的人重连（同一个 client_id）不该被自己的名额挡住。
        again = await self.client("c0")
        self.assertIsNone(again.closed)

    async def test_client_hello_carries_nodes(self) -> None:
        await self.agent("n1", "mini")
        ctl = await self.client("c1", "mini-aaaa", "n1")
        hello = ctl.last("HELLO")
        self.assertIsNotNone(hello)
        self.assertTrue(hello["agent_online"])
        self.assertEqual(hello["nodes"][0]["node"], "n1")
        self.assertEqual(hello["nodes"][0]["name"], "mini")
        # 上线时广播过一次 CLIENTS，自己那条要能认出来
        clients = ctl.last("CLIENTS")["clients"]
        self.assertEqual([c["client"] for c in clients], ["c1"])
        self.assertEqual(clients[0]["host"], "n1")

    # ---------------------------------------------------------------- 编号与归属

    async def test_session_list_assigns_global_index(self) -> None:
        """宿主自报的编号是初值；没有归属的会话 relay 也只记账，不发给任何人。"""
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.feed(
            agent,
            {
                "type": "SESSION_LIST",
                "sessions": [
                    {"session_id": "s1", "data_token": "t1", "cols": 80, "rows": 24, "index": 5},
                    {"session_id": "s2", "data_token": "t2", "cols": 80, "rows": 24},
                ],
            },
        )
        self.assertEqual(self.relay.sessions["s1"].index, 5)
        self.assertEqual(self.relay.sessions["s2"].index, 6)
        self.assertEqual(ctl.last("SESSION_LIST")["sessions"], [], "无主会话谁都不给")

    async def test_session_create_sets_owner_and_forwards(self) -> None:
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1")
        forwarded = agent.last("SESSION_CREATE")
        self.assertIsNotNone(forwarded)
        self.assertEqual(forwarded["index"], 1)
        self.assertEqual(forwarded["src"], "ctl")
        self.assertEqual(self.relay.sessions["s1"].owner, "c1")
        self.assertEqual(self.relay.sessions["s1"].node, "n1")

    async def open_room(
        self, a: FakeWS, a_id: str, b: FakeWS, b_id: str, password: str = "admin123"
    ) -> None:
        """走一遍真实的配对：发起端按键 → 直接开始通话（没有对方同意这一步）。"""
        await self.feed(
            a, {"type": "ROOM_JOIN", "to": b_id, "hash": self.digest(password, b_id)}
        )
        await self.settle()

    async def test_create_inside_room_belongs_to_host(self) -> None:
        """房间只是「通话态」：终端归宿主，不挂房间；配着对的两个人共看同一批。

        relay 不存"这条终端属于哪段配对"——可见性按 owner 现在和谁配着算。
        """
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s9", token="t9")

        pair_id = self.relay.pair_id_of("c1", "c2")
        session = self.relay.sessions["s9"]
        self.assertEqual(self.relay.clients["c1"].pair, pair_id)
        self.assertEqual(session.pair, pair_id, "终端挂在配对号下")
        self.assertEqual(session.owner, "c1", "归属只记谁开的")
        self.assertTrue(self.relay._session_visible("c2", session), "配着对就互看得到")

    async def test_room_open_pushes_lists_to_both_members(self) -> None:
        """开房就把房间里的终端推给两个人。

        不推的话，宽限期内别人在房间里开的终端，回来的那一端要等到下次变更才看见 ——
        用户看到的是一个空房间，而对面明明有终端在跑。
        """
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s1", token="t1")

        # 宿主把这块 PTY 报进列表（真实链路里 agent 建完就上报）
        await self.feed(
            agent,
            {
                "type": "SESSION_LIST",
                "sessions": [
                    {"session_id": "s1", "data_token": "t1", "cols": 80, "rows": 24, "index": 1}
                ],
            },
        )

        # 一方掉线再回来（宽限内）：回来的这一端要立刻拿到房间里的终端
        b.end()
        await self.settle()
        again = await self.client("c2", host="n1")
        await self.settle()
        self.assertTrue(again.last("ROOM_OPEN")["resumed"])
        rows = again.last("SESSION_LIST")["sessions"]
        self.assertEqual([row["session_id"] for row in rows], ["s1"])

    async def test_pair_numbering_continues_from_private(self) -> None:
        """配对之后编号接着往下数：同一个终端在两端显示成一个号，不会重复。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        # 配对之前先开两个（私有桌面 1、2）
        await self.create(a, sid="p1", token="tp1", scope="")
        await self.create(a, sid="p2", token="tp2", scope="")
        self.assertEqual(self.relay.sessions["p1"].index, 1)
        self.assertEqual(self.relay.sessions["p2"].index, 2)

        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="r1", token="t1")
        self.assertEqual(self.relay.sessions["r1"].index, 3, "配对作用域接着已有的号往下数")
        self.assertEqual(self.relay.sessions["p1"].index, 1, "配对不改已有终端的编号")

    async def test_pair_sessions_are_shared_by_both_sides(self) -> None:
        """配对期间开的终端一律双方共享：两端列表与顺序完全一致，private 字段被忽略。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")

        await self.create(a, sid="r1", token="t1")
        # 老客户端还会带 private：新语义下一律忽略，仍然进配对域。
        await self.feed(
            a,
            {
                "type": "SESSION_CREATE",
                "session_id": "r2",
                "data_token": "t2",
                "cols": 100,
                "rows": 30,
                "target": "n1",
                "private": True,
                "scope": "pair",
            },
        )

        for sid in ("r1", "r2"):
            session = self.relay.sessions[sid]
            self.assertEqual(session.owner, "c1", "归属只记谁开的")
            self.assertEqual(session.pair, self.relay.pair_id_of("c1", "c2"))
            self.assertTrue(self.relay._session_visible("c2", session))

        await self.feed(
            agent,
            {
                "type": "SESSION_LIST",
                "sessions": [
                    {"session_id": "r1", "data_token": "t1", "cols": 80, "rows": 24},
                    {"session_id": "r2", "data_token": "t2", "cols": 80, "rows": 24},
                ],
            },
        )
        rows_a = [r["session_id"] for r in a.last("SESSION_LIST")["sessions"]]
        rows_b = [r["session_id"] for r in b.last("SESSION_LIST")["sessions"]]
        self.assertEqual(rows_a, ["r1", "r2"], "我这侧的列表")
        self.assertEqual(rows_b, ["r1", "r2"], "对面必须拿到同一份列表、同一个顺序")
        self.assertEqual(self.relay.sessions["r2"].index, 2, "配对编号连续")

    async def test_pair_open_makes_existing_terminals_visible(self) -> None:
        """配完对，对面原来开着的终端立刻可见 —— 不用"搬"，也不改归属。

        用户要的是「这两个客户端的所有终端」，不是"从这次配对开始才算"。
        """
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.create(a, sid="s1", token="t1", scope="")
        await self.feed(
            self.relay.nodes["n1"].ws,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "s1", "data_token": "t1"}]},
        )
        # 配对之前，c2 一行都看不到
        self.assertEqual(b.last("SESSION_LIST")["sessions"], [])

        await self.open_room(a, "c1", b, "c2")

        session = self.relay.sessions["s1"]
        self.assertEqual(session.owner, "c1", "配对不改归属")
        self.assertIn("s1", [row["session_id"] for row in b.last("SESSION_LIST")["sessions"]])

    async def test_room_close_does_not_kill_pair_sessions(self) -> None:
        """关房不杀配对域的终端：关系还在，两台桌面都该继续看到它。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s9", token="t9")
        await self.feed(
            agent, {"type": "SESSION_LIST", "sessions": [{"session_id": "s9", "data_token": "t9"}]}
        )
        agent.sent.clear()

        await self.feed(b, {"type": "ROOM_LEAVE"})
        await self.settle()

        self.assertEqual(agent.of_type("SESSION_CLOSE"), [], "关房不该杀任何终端")
        self.assertEqual(self.relay.clients["c1"].pair, self.relay.pair_id_of("c1", "c2"), "关房不清配对")
        for who in (a, b):
            self.assertEqual(
                [row["session_id"] for row in who.last("SESSION_LIST")["sessions"]], ["s9"]
            )

    async def test_unpair_retires_sessions_under_that_pair(self) -> None:
        """配对号是终端的父键：父键没了，挂在上面的终端记录作废、PTY 关掉。

        「找不到就视为没有记录」—— 不是偷偷留成无主，也不是变成别人的私有终端。
        """
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s9", token="t9")
        await self.feed(
            agent, {"type": "SESSION_LIST", "sessions": [{"session_id": "s9", "data_token": "t9"}]}
        )
        pair_id = self.relay.pair_id_of("c1", "c2")
        self.assertEqual(self.relay.sessions["s9"].pair, pair_id)
        agent.sent.clear()

        await self.feed(b, {"type": "PAIR_UNPAIR", "pair": pair_id})
        await self.settle()

        self.assertNotIn("s9", self.relay.sessions, "父键作废，记录一起作废")
        self.assertEqual(
            [e["session_id"] for e in agent.of_type("SESSION_CLOSE")],
            ["s9"],
            "宿主上的 PTY 也要收掉，不能留孤儿进程",
        )
        self.assertEqual(self.relay.pairs, {})
        self.assertEqual(self.relay.clients["c1"].pair, "")
        self.assertEqual(self.relay.clients["c2"].pair, "")
        self.assertEqual(a.last("PAIR_CLOSED")["by"], "c2")
        self.assertEqual(a.last("SESSION_LIST")["sessions"], [])
        self.assertEqual(b.last("SESSION_LIST")["sessions"], [])

    async def test_unpair_by_outsider_is_rejected(self) -> None:
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        c = await self.client("c3", host="n1")
        await self.open_room(a, "c1", b, "c2")
        pair_id = self.relay.pair_id_of("c1", "c2")

        await self.feed(c, {"type": "PAIR_UNPAIR", "pair": pair_id})
        self.assertEqual(c.last("ERROR")["code"], "no_pair")
        self.assertIn(pair_id, self.relay.pairs)

    # ---------------------------------------------------------------- 尺寸仲裁

    async def test_resize_only_from_creator(self) -> None:
        agent = await self.agent("n1")
        creator = await self.client("c1", host="n1")
        mirror = await self.client("c2", host="n1")
        # 镜像端必须和创建者在同一个房间，否则它连这条会话都收不到 —— 见可见性测试。
        await self.open_room(creator, "c1", mirror, "c2")
        await self.create(creator, sid="s1", token="t1")
        agent.sent.clear()

        # 镜像端改尺寸：丢掉，不发宿主也不广播
        await self.feed(mirror, {"type": "SESSION_RESIZE", "session_id": "s1", "cols": 90, "rows": 20})
        self.assertEqual(agent.of_type("SESSION_RESIZE"), [])
        self.assertEqual(self.relay.sessions["s1"].cols, 0)

        # 创建端改尺寸：转发 + 广播
        await self.feed(creator, {"type": "SESSION_RESIZE", "session_id": "s1", "cols": 120, "rows": 32})
        self.assertEqual(agent.last("SESSION_RESIZE")["cols"], 120)
        self.assertEqual(mirror.last("SESSION_RESIZED")["rows"], 32)
        self.assertEqual(self.relay.sessions["s1"].cols, 120)

        # 荒唐尺寸（布局还没量出来）：丢掉
        agent.sent.clear()
        await self.feed(creator, {"type": "SESSION_RESIZE", "session_id": "s1", "cols": 10, "rows": 3})
        self.assertEqual(agent.of_type("SESSION_RESIZE"), [])

    # ---------------------------------------------------------------- 广播

    async def test_session_list_is_filtered_by_visibility(self) -> None:
        """隐私红线：会话列表按可见域分发，别人收不到不属于他的行。

        这是整个房间模型的地基 —— 以前是"所有人一份、客户端自己过滤显示"，
        那是自觉，不是边界。
        """
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        c = await self.client("c3", host="n1")
        await self.create(a, sid="s1", token="t1")
        await self.feed(
            agent,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "s1", "data_token": "t1"}]},
        )

        self.assertEqual(a.last("SESSION_LIST")["sessions"][0]["session_id"], "s1")
        for other in (b, c):
            rows = other.last("SESSION_LIST")["sessions"]
            self.assertEqual(rows, [], "不是主人、也不在房间里的人不该收到这条会话")

    # ---------------------------------------------------------------- 数据面

    async def test_data_multicast_and_keys_go_to_pty(self) -> None:
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1")
        agent_data = await self.open_agent_data("t1")
        v1 = await self.open_viewer("t1", "c1")
        v2 = await self.open_viewer("t1", "c1")
        await self.answer_snapshots(agent)

        await self.feed(agent_data, b"OUTPUT")
        self.assertEqual(v1.binary(), [b"OUTPUT"])
        self.assertEqual(v2.binary(), [b"OUTPUT"])

        v1.feed(b"KEY")
        await self.settle()
        self.assertEqual(agent_data.binary(), [b"KEY"])

    async def test_snapshot_arrives_before_queued_increment(self) -> None:
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1")
        agent_data = await self.open_agent_data("t1")
        viewer = await self.open_viewer("t1")

        # 快照还没回来时先到的增量必须排队，不能抢在历史前面
        await self.feed(agent_data, b"LIVE")
        self.assertEqual(viewer.binary(), [])

        await self.answer_snapshots(agent, b"HISTORY")
        self.assertEqual(viewer.binary(), [b"HISTORY", b"LIVE"])

    async def test_viewer_without_snapshot_still_gets_bytes(self) -> None:
        """agent 卡住不回快照时，2.5s 兜底放行（这里直接调 _force_ready 验证收尾）。"""
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1")
        agent_data = await self.open_agent_data("t1")
        viewer = await self.open_viewer("t1")
        cid = agent.last("VIEWER_JOINED")["cid"]

        await self.feed(agent_data, b"QUEUED")
        self.relay._force_ready(cid)
        await self.settle()
        self.assertEqual(viewer.binary(), [b"QUEUED"])

    # ---------------------------------------------------------------- 关闭

    async def test_session_close_drops_from_cache(self) -> None:
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1", scope="")
        await self.feed(
            agent,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "s1", "data_token": "t1"}]},
        )
        await self.feed(ctl, {"type": "SESSION_CLOSE", "session_id": "s1"})
        self.assertIsNotNone(ctl.last("SESSION_CLOSED"))
        self.assertEqual(self.relay.nodes["n1"].last_list["sessions"], [])
        self.assertIsNotNone(agent.last("SESSION_CLOSE"))

    # ---------------------------------------------------------------- 客户端个体性

    async def test_room_is_private_and_both_sides_see_same_sessions(self) -> None:
        """房间：双向同意才成立，房间内共享，房间外连 sid 都收不到。"""
        await self.agent("n1")
        a = await self.client("c1", "mini-aaaa", "n1")
        b = await self.client("c2", "mbp-bbbb", "n1")
        c = await self.client("c3", "other-cccc", "n1")

        # 单向配对已经下线：老信令不再有专门解释，统一回 bad_type
        await self.feed(a, {"type": "CTL_PAIR", "client": "c2", "node": "n1"})
        self.assertEqual(a.last("ERROR")["code"], "bad_type")

        await self.open_room(a, "c1", b, "c2")
        self.assertEqual(a.last("ROOM_OPEN")["peer"]["client"], "c2")
        self.assertEqual(b.last("ROOM_OPEN")["peer"]["client"], "c1")

        # 第三方只知道"有人在通话"，不知道跟谁
        card = [x for x in c.last("CLIENTS")["clients"] if x["client"] == "c1"][0]
        self.assertTrue(card["busy"])
        self.assertNotIn("to", card)

        # 房间里的终端：两个人都在列表里看得见，第三方一行都收不到
        await self.create(a, sid="s1", token="t1")
        await self.feed(
            self.relay.nodes["n1"].ws,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "s1", "data_token": "t1"}]},
        )
        self.assertEqual(b.last("SESSION_LIST")["sessions"][0]["session_id"], "s1")
        self.assertEqual(c.last("SESSION_LIST")["sessions"], [])

    async def test_room_closes_for_both_when_one_leaves(self) -> None:
        """一方离开：另一方立刻收到 ROOM_CLOSED，两人一起回列表；配对与终端都还在。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s1", token="t1")
        agent.sent.clear()

        await self.feed(b, {"type": "ROOM_LEAVE"})
        pid = self.relay.pair_id_of("c1", "c2")
        self.assertEqual(a.last("ROOM_CLOSED")["reason"], "left")
        self.assertFalse(self.relay.pairs[pid].active, "通话结束，配对还在")
        self.assertEqual(self.relay.clients["c1"].room, "")
        self.assertIn("s1", self.relay.sessions, "终端属于宿主，不随通话销毁")
        self.assertEqual(agent.of_type("SESSION_CLOSE"), [], "关房不该杀任何终端")
        self.assertTrue(self.relay._session_visible("c2", self.relay.sessions["s1"]))

    async def test_room_grace_allows_reconnect(self) -> None:
        """断网重连：宽限期内回来，房间继续，对方收到 ROOM_PEER_BACK。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")

        b.end()
        await self.settle()
        self.assertEqual(a.last("ROOM_PEER_GONE")["room"], self.relay.clients["c1"].room)
        self.assertEqual(self.relay.pairs[self.relay.clients["c1"].room].state, "half")

        again = await self.client("c2", host="n1")
        await self.settle()
        room = self.relay.pairs[self.relay.clients["c1"].room]
        self.assertEqual(room.state, "open")
        self.assertIsNotNone(a.last("ROOM_PEER_BACK"))
        # 回来的这一端也要收到 ROOM_OPEN，否则它的界面会停在列表上
        self.assertTrue(again.last("ROOM_OPEN")["resumed"])

    async def test_session_rename_is_shared_in_room(self) -> None:
        """房间里改名：名字落在 relay 的会话上，两端拿到同一个标题。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="r1", token="t1")
        await self.feed(
            agent,
            {
                "type": "SESSION_LIST",
                "sessions": [{"session_id": "r1", "data_token": "t1", "cols": 80, "rows": 24}],
            },
        )

        # 前后空白会被清掉：名字是要显示在 240px 左栏里的
        await self.feed(a, {"type": "SESSION_RENAME", "session_id": "r1", "title": "  构建  "})

        self.assertEqual(self.relay.sessions["r1"].title, "构建")
        self.assertEqual(a.last("SESSION_RENAME")["title"], "构建", "改的人自己也要收到回执")
        self.assertEqual(b.last("SESSION_RENAME")["title"], "构建", "对方必须同步")
        # 下一次列表里也要带着名字，重连/新挂上来的端才显示得对
        await self.feed(
            agent,
            {
                "type": "SESSION_LIST",
                "sessions": [{"session_id": "r1", "data_token": "t1", "cols": 80, "rows": 24}],
            },
        )
        titles = {row["session_id"]: row["title"] for row in a.last("SESSION_LIST")["sessions"]}
        self.assertEqual(titles["r1"], "构建")

    async def test_session_rename_outside_visibility_is_forbidden(self) -> None:
        """看不见的终端也改不了名：可见性是唯一判据。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        outsider = await self.client("c3", host="")
        await self.create(a, sid="p1", token="t1")
        await self.feed(
            agent,
            {
                "type": "SESSION_LIST",
                "sessions": [{"session_id": "p1", "data_token": "t1", "cols": 80, "rows": 24}],
            },
        )

        await self.feed(outsider, {"type": "SESSION_RENAME", "session_id": "p1", "title": "偷改"})
        self.assertEqual(outsider.last("ERROR")["code"], "forbidden")
        self.assertEqual(self.relay.sessions["p1"].title, "")

        # 空名字/纯空白不允许
        await self.feed(a, {"type": "SESSION_RENAME", "session_id": "p1", "title": "   "})
        self.assertEqual(a.last("ERROR")["code"], "empty_title")

    async def test_session_rename_survives_restart(self) -> None:
        """名字落盘：relay 重启后标签不打回「终端 N」。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        await self.create(a, sid="p1", token="t1")
        await self.feed(
            agent,
            {
                "type": "SESSION_LIST",
                "sessions": [{"session_id": "p1", "data_token": "t1", "cols": 80, "rows": 24}],
            },
        )
        await self.feed(a, {"type": "SESSION_RENAME", "session_id": "p1", "title": "日志"})
        self.assertEqual(self.relay.sessions["p1"].title, "日志")

        again = relay.Relay(TOKEN)  # 同一个状态文件（RPTY_STATE_FILE）
        self.assertEqual(again.sessions["p1"].title, "日志")

    async def test_stale_room_pointer_does_not_block_join(self) -> None:
        """指针指向一间已经不在的房间：不能被判成「对方在通话中」。

        这是真机上遇到过的：relay 重启把房间从内存里丢了，客户端那边的 room 指针
        还留着旧房间 id。结果卡片显示空闲，点进去却永远回「对方正在私密会话中」。
        """
        await self.agent("n1")
        c1 = await self.client("c1", host="n1")
        await self.client("c2", host="n1")
        self.relay.clients["c2"].room = "r9999"  # 幽灵指针

        busy = {row["client"]: row["busy"] for row in self.relay.clients_summary()}
        self.assertFalse(busy["c2"], "房间不存在就不该显示通话中")

        await self.feed(
            c1, {"type": "ROOM_JOIN", "to": "c2", "hash": self.digest("admin123", "c2")}
        )
        self.assertIsNotNone(c1.last("ROOM_OPEN"), "失效指针不该挡住新建通话")
        self.assertEqual(self.relay.clients["c2"].room, self.relay.clients["c1"].room)

    async def test_room_sweep_closes_orphan_room(self) -> None:
        """两个人都不在了、但房间还挂在内存里：巡检要把它收掉，宽限后再关。"""
        relay.ROOM_GRACE_SECONDS = 0.05
        try:
            a = await self.client("c1", host="n1")
            b = await self.client("c2", host="n1")
            await self.open_room(a, "c1", b, "c2")
            room_id = self.relay.clients["c1"].room
            # 模拟"连接没了但清理没跑到"：把 client 对象直接拿掉，房间留着。
            self.relay.clients.pop("c1", None)
            self.relay.clients.pop("c2", None)

            await self.relay._room_sweep_once()
            self.assertEqual(self.relay.pairs[room_id].state, "half", "没人先转宽限")
            await asyncio.sleep(0.12)
            self.assertFalse(self.relay.pairs.get(room_id).active, "宽限过了就结束通话")
            self.assertIsNotNone(self.relay.pairs.get(room_id), "配对关系本身还在")
        finally:
            relay.ROOM_GRACE_SECONDS = 30.0

    async def test_room_sweep_flags_half_when_one_side_missing(self) -> None:
        """一端还在、另一端只剩指针：巡检补一条 ROOM_PEER_GONE，在的人能看到倒计时。"""
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        room = self.relay.pairs[self.relay.clients["c1"].room]
        self.relay.clients.pop("c2", None)  # 对端没了但房间还开着

        await self.relay._room_sweep_once()
        self.assertEqual(room.state, "half")
        gone = a.last("ROOM_PEER_GONE")
        self.assertIsNotNone(gone)
        self.assertEqual(gone["grace"], relay.ROOM_GRACE_SECONDS)

    async def test_room_grace_timeout_tears_down(self) -> None:
        """宽限期过了还没回来：房间关闭，另一方回列表。"""
        relay.ROOM_GRACE_SECONDS = 0.05
        try:
            await self.agent("n1")
            a = await self.client("c1", host="n1")
            b = await self.client("c2", host="n1")
            await self.open_room(a, "c1", b, "c2")
            b.end()
            await asyncio.sleep(0.12)
            self.assertEqual(a.last("ROOM_CLOSED")["reason"], "peer_timeout")
            self.assertFalse(any(p.active for p in self.relay.pairs.values()))
        finally:
            relay.ROOM_GRACE_SECONDS = 30.0

    async def test_password_correct_opens_room_without_consent(self) -> None:
        """密码对就直接建房：对方不需要点任何东西，两个人都收到 ROOM_OPEN。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")

        await self.open_room(a, "c1", b, "c2")

        self.assertIsNotNone(a.last("ROOM_OPEN"))
        self.assertIsNotNone(b.last("ROOM_OPEN"), "被连的那一端也应当直接进房间")
        active = [p for p in self.relay.pairs.values() if p.active]
        self.assertEqual(len(active), 1)
        self.assertEqual(active[0].members, ["c1", "c2"])

    async def test_wrong_password_opens_nothing(self) -> None:
        """密码错：只有发起端收到 bad_password，另一端什么都不知道、也没房间。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")

        await self.feed(a, {"type": "ROOM_JOIN", "to": "c2", "password": "nope-nope"})

        self.assertEqual(a.last("ERROR")["code"], "bad_password")
        self.assertEqual(self.relay.pairs, {})
        self.assertIsNone(b.last("ROOM_OPEN"))
        self.assertIsNone(b.last("ROOM_JOINED"), "错误的尝试不该惊动对方")

    async def test_join_is_exclusive_for_both_sides(self) -> None:
        """已经在通话里的人：既不能被别人连，也不能去连别人。只说忙，不说跟谁。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        c = await self.client("c3", host="n1")
        await self.open_room(a, "c1", b, "c2")

        await self.feed(c, {"type": "ROOM_JOIN", "to": "c1", "password": "admin123"})
        self.assertEqual(c.last("ERROR")["code"], "peer_busy")
        self.assertNotIn("c2", json.dumps(c.last("ERROR")), "忙的理由里不该出现对方是谁")

        await self.feed(a, {"type": "ROOM_JOIN", "to": "c3", "password": "admin123"})
        self.assertEqual(a.last("ERROR")["code"], "busy")
        self.assertEqual(sum(1 for p in self.relay.pairs.values() if p.active), 1)

    async def test_client_without_password_cannot_be_joined(self) -> None:
        """老客户端没上报密码：谁也没法匹配进来，回 no_password。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        await self.client("c2", host="n1", password=None)

        await self.feed(a, {"type": "ROOM_JOIN", "to": "c2", "password": "admin123"})
        self.assertEqual(a.last("ERROR")["code"], "no_password")
        self.assertEqual(self.relay.pairs, {})

    async def test_password_is_hashed_and_default_is_flagged(self) -> None:
        """relay 只存哈希；还在用 admin123 的客户端要被打上标记。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1", password="admin123")
        await self.client("c2", host="n1", password="s3cret-pw")

        wire = "".join(m for m in a.sent if isinstance(m, str))
        self.assertNotIn("admin123", wire, "密码明文不能出现在 relay 发给任何人的消息里")
        self.assertNotIn("admin123", json.dumps(self.relay._save_state()))
        self.assertTrue(self.relay.clients["c1"].pw_default)
        self.assertFalse(self.relay.clients["c2"].pw_default)
        rows = {row["client"]: row for row in self.relay.clients_summary()}
        self.assertTrue(rows["c1"]["password_default"])
        self.assertFalse(rows["c2"]["password_default"])
        self.assertTrue(rows["c2"]["password"])

    async def test_password_change_takes_effect_immediately(self) -> None:
        """改完密码，旧密码立刻失效、新密码立刻可用。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.feed(
            b,
            {
                "type": "CTL_PASSWORD",
                "hash": self.digest("new-pass-9", "c2"),
                "default": False,
            },
        )
        self.assertEqual(b.last("PASSWORD_SET")["default"], False)

        await self.feed(
            a, {"type": "ROOM_JOIN", "to": "c2", "hash": self.digest("admin123", "c2")}
        )
        self.assertEqual(a.last("ERROR")["code"], "bad_password")
        await self.open_room(a, "c1", b, "c2", password="new-pass-9")
        self.assertEqual(sum(1 for p in self.relay.pairs.values() if p.active), 1)

    async def test_bad_password_hash_rejected(self) -> None:
        """relay 只接受客户端算好的 64 位 hex 哈希；明文/缺字段一律拒。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1", password=None)
        await self.feed(a, {"type": "CTL_PASSWORD", "password": "123"})
        self.assertEqual(a.last("ERROR")["code"], "password_bad_hash")
        self.assertFalse(self.relay.clients["c1"].pw_hash)

    async def test_old_invite_signal_is_dropped(self) -> None:
        """老信令一律 bad_type：不再有专门解释，也不会悄悄退回旧行为。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        await self.client("c2", host="n1")
        await self.feed(a, {"type": "ROOM_INVITE", "to": "c2"})
        self.assertEqual(a.last("ERROR")["code"], "bad_type")
        self.assertEqual(self.relay.pairs, {})

    async def test_one_client_leaving_does_not_touch_another(self) -> None:
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        a.end()
        await self.settle()
        remaining = [c["client"] for c in self.relay.clients_summary()]
        self.assertEqual(remaining, ["c2"])
        self.assertIsNotNone(b.last("CLIENTS"))

    async def test_second_connection_same_client_is_same_entity(self) -> None:
        """同一个 client id 的两条连接 = 一个客户端，不是两个。"""
        await self.agent("n1")
        first = await self.client("c1", "mini-aaaa", "n1")
        second = await self.client("c1", "mini-aaaa", "n1")
        self.assertEqual(len(self.relay.clients_summary()), 1)
        first.end()
        await self.settle()
        self.assertEqual(len(self.relay.clients_summary()), 1)
        second.end()
        await self.settle()
        self.assertEqual(self.relay.clients_summary(), [])

    async def test_host_exit_clears_labels(self) -> None:
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1")
        await self.feed(agent, {"type": "HOST_EXIT", "node": "n1"})
        self.assertEqual(ctl.last("NODE_GONE")["node"], "n1")
        self.assertEqual(self.relay.nodes["n1"].last_list["sessions"], [])

    # ---------------------------------------------------------------- 落盘与恢复

    async def test_state_survives_restart(self) -> None:
        await self.agent("n1")
        ctl = await self.client("c1", host="n1", primary=True)
        await self.create(ctl, sid="s1", token="t1")

        reborn = relay.Relay(TOKEN)
        self.assertEqual(reborn.sessions["s1"].owner, "c1")
        self.assertEqual(reborn.sessions["s1"].index, 1)
        # 新会话不会和老会话撞号：兜底 max+1
        self.assertEqual(reborn._next_index(reborn.sessions["s1"]), 2)

    async def test_pair_state_survives_restart(self) -> None:
        """配对关系与配对域终端要活过 relay 重启：重启一次不能让人重新认路。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s1", token="t1")
        pair_id = self.relay.pair_id_of("c1", "c2")

        reborn = relay.Relay(TOKEN)
        self.assertIn(pair_id, reborn.pairs)
        self.assertEqual(reborn.pairs[pair_id].members, ["c1", "c2"])
        session = reborn.sessions["s1"]
        self.assertEqual(session.owner, "c1", "终端归属也落盘（只是不挂配对）")
        # 重连的客户端要能从 self.pairs 重新挂上配对，否则新开的终端会变成私有域。
        self.assertEqual(reborn.pair_of_client("c1"), pair_id)
        self.assertEqual(reborn._session_visible("c2", session), True)

    async def test_pair_session_is_pruned_after_two_missing_lists(self) -> None:
        """宿主不再报的配对终端要摘掉；只缺席一次不算（重连可能只报半份）。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s1", token="t1")
        await self.feed(
            agent, {"type": "SESSION_LIST", "sessions": [{"session_id": "s1", "data_token": "t1"}]}
        )

        await self.feed(agent, {"type": "SESSION_LIST", "sessions": []})
        self.assertIn("s1", self.relay.sessions, "只缺席一次先别急着摘")

        await self.feed(agent, {"type": "SESSION_LIST", "sessions": []})
        self.assertNotIn("s1", self.relay.sessions, "两次都不报 = 宿主上真没了")

    async def test_owner_on_another_machine_is_not_visible(self) -> None:
        """历史脏数据：A 机器的客户端名下有 B 机器的终端 —— 不能发给它。"""
        await self.agent("n1")
        other = await self.agent("n2")
        ctl = await self.client("c1", host="n1", primary=True)
        await self.client("c2", host="n2")
        await self.feed(
            other,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "s9", "data_token": "t9"}]},
        )
        self.relay.sessions["s9"].owner = "c1"  # 脏归属：c1 其实是 n1 的宿主
        await self.relay._push_session_lists("c1")
        self.assertEqual(
            ctl.last("SESSION_LIST")["sessions"], [], "别人机器上的终端不该出现在我的桌面"
        )

    async def test_orphan_on_another_machine_is_not_visible(self) -> None:
        """无主终端不归任何人：不为它编造主人，也不发给别的机器。"""
        other = await self.agent("n1")
        await self.agent("n2")
        ctl = await self.client("c1", host="n2", primary=True)
        await self.feed(
            other,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "alien", "data_token": "ta"}]},
        )
        self.assertEqual(self.relay.sessions["alien"].owner, "", "没有主人就是没有")
        self.assertFalse(self.relay._session_visible("c1", self.relay.sessions["alien"]))
        self.assertEqual(ctl.last("SESSION_LIST")["sessions"], [])

    async def test_orphan_session_is_not_adopted(self) -> None:
        """无主会话不再被"主窗口认领"收编 —— 归属只来自创建端。"""
        agent = await self.agent("n1")
        ctl = await self.client("c1", host="n1", primary=True)
        await self.feed(
            agent,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "old", "data_token": "t0"}]},
        )
        self.assertEqual(self.relay.sessions["old"].owner, "")
        self.assertEqual(ctl.last("SESSION_LIST")["sessions"], [])

    # ---------------------------------------------------------------- HTTP / 版本兼容

    async def test_healthz_old_signature(self) -> None:
        """websockets 12.x 的调用方式：process_request(path, headers)。"""
        result = await self.relay.process_request("/healthz", {})
        if relay.NEW_WS_API:
            # 15.x 里就算调用方传的是字符串，也要回 Response（serve 只认这个）
            self.assertEqual(result.status_code, 200)
            body = result.body
        else:
            status, headers, body = result
            self.assertEqual(status, 200)
            self.assertEqual(dict(headers)["Content-Type"], "application/json")
        self.assertTrue(json.loads(body)["ok"])

    async def test_healthz_new_signature(self) -> None:
        """websockets 15.x 的调用方式：process_request(connection, request)，路径在 connection.request.path。"""

        class Req:
            path = "/healthz"

        class Conn:
            request = Req()

        result = await self.relay.process_request(Conn(), Req())
        if relay.NEW_WS_API:
            # 新实现要的是 Response 对象，不是三元组
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.headers["Content-Type"], "application/json")
            body = result.body
        else:
            status, _, body = result
            self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])

    async def test_process_request_leaves_ws_paths_alone(self) -> None:
        """只接管 /healthz，WebSocket 端点原样放行（返回 None）。"""
        self.assertIsNone(await self.relay.process_request("/ctl?token=x"))
        self.assertIsNone(await self.relay.process_request("/agent?node=n1"))

        class Req:
            path = "/d/tok?role=ctl"

        class Conn:
            request = Req()

        self.assertIsNone(await self.relay.process_request(Conn(), Req()))

    async def test_ws_path_reads_both_layouts(self) -> None:
        """老实现 ws.path、新实现 ws.request.path 都取得到。"""

        class Old:
            path = "/ctl?token=x"

        class New:
            class request:
                path = "/ctl?token=x"

        self.assertEqual(relay.ws_path(Old()), "/ctl?token=x")
        self.assertEqual(relay.ws_path(New()), "/ctl?token=x")

    async def test_handle_routes_using_request_path(self) -> None:
        """新实现下 handle() 也能靠 ws.request.path 找到 /ctl 路由。"""

        class NewWS(FakeWS):
            def __init__(self, path: str) -> None:
                super().__init__(path)
                del self.path  # 只留 request.path，模拟 15.x
                self.request = type("Req", (), {"path": path})()

        ctl = NewWS("/ctl?token=tok-123&client=c9&name=新实现")
        task = asyncio.create_task(self.relay.handle(ctl))
        await asyncio.sleep(0)
        await self.settle()
        self.assertIsNotNone(ctl.last("HELLO"))
        self.assertIn("c9", self.relay.clients)
        task.cancel()

    # ---------------------------------------------------------------- 节点重连

    async def test_agent_reconnect_replaces_old_socket(self) -> None:
        first = await self.agent("n1")
        second = await self.agent("n1")
        await self.settle()
        self.assertEqual(first.closed[0], 4002)
        self.assertIs(self.relay.nodes["n1"].ws, second)

    async def test_new_connection_does_not_receive_room_sessions(self) -> None:
        """刚连上的客户端拿到的缓存列表也必须是过滤过的。

        这条是上面隐私红线的补丁：`handle_ctl` 里那条"把 node.last_list 直接甩给新连接"
        的快路径不经过 broadcast_ctls，漏了过滤就等于把房间里的终端编号报给别人。
        """
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="secret", token="t9")
        await self.feed(
            agent, {"type": "SESSION_LIST", "sessions": [{"session_id": "secret", "data_token": "t9"}]}
        )

        late = await self.client("c3", host="n1")
        lists = late.of_type("SESSION_LIST")
        self.assertTrue(lists, "新连接应该收到缓存列表（可能是空表）")
        for event in lists:
            ids = [row.get("session_id") for row in (event.get("sessions") or [])]
            self.assertNotIn("secret", ids)

    async def test_decorated_rows_carry_pair_and_keep_owner(self) -> None:
        """列表行要带 pair（客户端靠它分桶），owner 不能被"无主认领"改掉。"""
        await self.agent("n1")
        a = await self.client("c1", host="n1", primary=True)
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="secret", token="t9")
        await self.feed(
            self.relay.nodes["n1"].ws,
            {"type": "SESSION_LIST", "sessions": [{"session_id": "secret", "data_token": "t9"}]},
        )

        self.assertEqual(self.relay.sessions["secret"].owner, "c1")
        rows = self.relay.decorate_sessions(
            {"type": "SESSION_LIST", "sessions": [{"session_id": "secret"}]}
        )["sessions"]
        self.assertEqual(rows[0]["owner"], "c1")
        self.assertEqual(rows[0]["pair"], self.relay.pair_id_of("c1", "c2"))
        self.assertEqual(self.relay.sessions["secret"].owner, "c1", "归属不该被认领改掉")

        # 第三方（哪怕也是主窗口）连上看不到它。
        other = await self.client("c3", host="n1", primary=True)
        for event in other.of_type("SESSION_LIST"):
            ids = [row.get("session_id") for row in (event.get("sessions") or [])]
            self.assertNotIn("secret", ids)

    async def test_resume_viewer_gets_no_snapshot(self) -> None:
        """resume=1 的观看者不重放环形缓冲，直接开始收增量。

        重放给一个正在跑的 TUI 等于往屏幕上糊半截转义流，画出来全是错位残帧。
        """
        await self.agent("n1")
        ctl = await self.client("c1", host="n1", password=None)
        await self.create(ctl, sid="s1", token="t1", scope="")
        agent_ws = await self.open_agent_data("t1")
        agent_ws.sent.clear()

        viewer = await self.open_viewer("t1", "c1", resume=True)
        await self.settle()
        self.assertEqual(agent_ws.of_type("VIEWER_JOINED"), [], "resume 不该向宿主讨快照")
        self.assertIsNone(viewer.last("SESSION_SNAPSHOT"))
        self.assertTrue(self.relay.channels["t1"].viewers, "viewer 仍然挂上了")
        self.assertFalse(viewer.closed, "resume 不该被踢")

    async def test_room_close_keeps_data_channel_open(self) -> None:
        """关房不掐数据通道：终端的画面要继续活着，用户回桌面还能接着看。

        配对域的终端不随房间销毁，通道跟着终端走；只有「解除配对」才把对方请出去。
        """
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s1", token="t1")
        await self.open_agent_data("t1")
        viewer = await self.open_viewer("t1", "c1")
        await self.answer_snapshots(agent)

        await self.feed(a, {"type": "ROOM_LEAVE"})
        self.assertIn("t1", self.relay.channels, "关房不该摘通道")
        self.assertIsNone(viewer.closed, "关房不该把 viewer 踢掉")

        # 解除配对才收尾：对方的数据通道立刻断开。
        await self.feed(a, {"type": "PAIR_UNPAIR"})
        await self.settle()
        self.assertEqual(viewer.closed[0], 4008)

    async def test_slow_viewer_is_dropped_not_buffered_forever(self) -> None:
        """等快照期间一直不回的 viewer：攒到字节上限就断开，别替它吃内存。

        relay 那台机器只有 1.6GiB、无 swap。队列只按条数限流时，一条 8MB 的帧
        重复 512 次就是 4GB —— 一个卡死的客户端足以把整台服务拖死。
        """
        await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1")
        agent_data = await self.open_agent_data("t1")
        viewer = await self.open_viewer("t1")
        self.assertFalse(self.relay.viewers[next(iter(self.relay.viewers))].ready)

        big = b"z" * (1024 * 1024)
        for _ in range(9):  # 9MB > VIEWER_QUEUE_BYTES
            await self.feed(agent_data, big)

        self.assertEqual(viewer.closed[0], 4009, "积压超限的 viewer 要被断开")
        self.assertEqual(self.relay.viewers, {}, "断开后不该再留着它的队列")

    async def test_data_plane_rejects_viewer_without_identity(self) -> None:
        """拿着 data_token 直连、不说自己是谁 —— 拒。"""
        await self.agent("n1")
        ctl = await self.client("c1", host="n1")
        await self.create(ctl, sid="s1", token="t1")
        ws = self.spawn(f"/d/t1?role=ctl&token={TOKEN}")
        await self.settle()
        self.assertEqual(ws.closed[0], 4003)
        self.assertEqual(self.relay.channels["t1"].viewers, {})

    async def test_data_plane_rejects_other_peoples_session(self) -> None:
        """别人的 token 拿到手也没用：可见域在数据面再判一次。"""
        await self.agent("n1")
        c1 = await self.client("c1", host="n1")
        await self.client("c2", host="n1")
        await self.create(c1, sid="s1", token="t1")
        ws = await self.open_viewer("t1", "c2")
        self.assertEqual(ws.closed[0], 4003)
        self.assertEqual(self.relay.channels["t1"].viewers, {})

    async def test_data_plane_admits_both_room_members(self) -> None:
        """房间里的终端，两个成员都进得来；房间外的人进不来。"""
        agent = await self.agent("n1")
        a = await self.client("c1", host="n1")
        b = await self.client("c2", host="n1")
        await self.client("c3", host="n1")
        await self.open_room(a, "c1", b, "c2")
        await self.create(a, sid="s1", token="t1")
        await self.open_agent_data("t1")

        outside = await self.open_viewer("t1", "c3")
        self.assertEqual(outside.closed[0], 4003)

        for cid in ("c1", "c2"):
            viewer = await self.open_viewer("t1", cid)
            await self.answer_snapshots(agent)
            self.assertFalse(viewer.closed)
        self.assertEqual(len(self.relay.channels["t1"].viewers), 2)


if __name__ == "__main__":
    unittest.main()
