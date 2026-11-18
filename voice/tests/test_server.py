import asyncio
from types import SimpleNamespace

import pytest
from aiohttp.test_utils import TestClient, TestServer
from aiortc import RTCPeerConnection

from server import create_app, is_authorized

SECRET = "s" * 64
ORIGIN = "http://localhost:5173"
AUTH = {"Authorization": f"Bearer {SECRET}"}


def run_with_client(test, on_connection=None):
    async def no_connection(_connection):
        pass

    async def main():
        app = create_app(SECRET, ORIGIN, on_connection or no_connection)
        async with TestClient(TestServer(app, host="127.0.0.1")) as client:
            await test(client)

    asyncio.run(main())


def test_is_authorized():
    assert is_authorized(f"Bearer {SECRET}", SECRET)
    assert not is_authorized(None, SECRET)
    assert not is_authorized(SECRET, SECRET)
    assert not is_authorized("Bearer wrong", SECRET)
    assert not is_authorized(f"Bearer {SECRET}x", SECRET)


def test_rejects_short_secret():
    async def nothing(_):
        pass

    with pytest.raises(ValueError):
        create_app("short", ORIGIN, nothing)


def test_requires_the_secret():
    async def test(client):
        for headers in ({}, {"Authorization": "Bearer nope"}):
            response = await client.post("/api/offer", json={}, headers=headers)
            assert response.status == 401
            response = await client.patch("/api/offer", json={}, headers=headers)
            assert response.status == 401

    run_with_client(test)


def test_preflight_only_for_the_app_origin():
    async def test(client):
        response = await client.options("/api/offer", headers={"Origin": ORIGIN})
        assert response.status == 204
        assert response.headers["Access-Control-Allow-Origin"] == ORIGIN
        assert "Authorization" in response.headers["Access-Control-Allow-Headers"]

        response = await client.options(
            "/api/offer", headers={"Origin": "https://evil.example"}
        )
        assert response.status == 403
        assert "Access-Control-Allow-Origin" not in response.headers

    run_with_client(test)


def test_foreign_origin_refused_even_with_the_secret():
    async def test(client):
        response = await client.post(
            "/api/offer", json={}, headers={**AUTH, "Origin": "https://evil.example"}
        )
        assert response.status == 403

    run_with_client(test)


def test_bad_requests():
    async def test(client):
        response = await client.post("/api/offer", data="not json", headers=AUTH)
        assert response.status == 400
        response = await client.post("/api/offer", json={"sdp": 1}, headers=AUTH)
        assert response.status == 400
        response = await client.patch(
            "/api/offer", json={"pc_id": "unknown", "candidates": []}, headers=AUTH
        )
        assert response.status == 404

    run_with_client(test)


def test_offer_creates_one_connection_and_answers():
    connections = []

    async def on_connection(connection):
        connections.append(connection)

    async def test(client):
        peer = RTCPeerConnection()
        peer.addTransceiver("audio", direction="sendrecv")
        await peer.setLocalDescription(await peer.createOffer())
        offer = {"sdp": peer.localDescription.sdp, "type": "offer"}

        response = await client.post(
            "/api/offer", json=offer, headers={**AUTH, "Origin": ORIGIN}
        )
        assert response.status == 200
        assert response.headers["Access-Control-Allow-Origin"] == ORIGIN
        answer = await response.json()
        assert answer["type"] == "answer" and answer["pc_id"]
        assert len(connections) == 1

        # ICE candidates for the live connection are accepted.
        response = await client.patch(
            "/api/offer",
            json={"pc_id": answer["pc_id"], "candidates": [{"candidate": ""}]},
            headers=AUTH,
        )
        assert response.status == 200

        # A fresh offer replaces the previous connection.
        response = await client.post("/api/offer", json=offer, headers=AUTH)
        assert response.status == 200
        assert len(connections) == 2
        assert (await response.json())["pc_id"] != answer["pc_id"]
        await peer.close()

    run_with_client(test, on_connection)


# --- Edge cases, with a fake connection where WebRTC itself is not the point --


class FakeConnection:
    """Stands in for SmallWebRTCConnection: records what the server asks of it."""

    def __init__(self, made: list, ice_servers):
        self.ice_servers = ice_servers
        self.pc_id = f"pc-{len(made)}"
        self.calls: list[tuple] = []
        self.handlers = {}
        self.answer = {"sdp": "v=0", "type": "answer", "pc_id": self.pc_id}
        self.pc = SimpleNamespace(getReceivers=lambda: [])
        made.append(self)

    async def initialize(self, sdp, type):
        self.calls.append(("initialize", sdp, type))

    async def renegotiate(self, sdp, type, restart_pc=False):
        self.calls.append(("renegotiate", sdp, type, restart_pc))

    async def disconnect(self):
        self.calls.append(("disconnect",))

    async def add_ice_candidate(self, candidate):
        self.calls.append(("candidate", candidate))

    def get_answer(self):
        return self.answer

    def event_handler(self, name):
        def register(handler):
            self.handlers[name] = handler
            return handler

        return register


@pytest.fixture
def fake_connections(monkeypatch):
    import server

    made: list[FakeConnection] = []
    monkeypatch.setattr(
        server,
        "SmallWebRTCConnection",
        lambda ice_servers: FakeConnection(made, ice_servers),
    )
    return made


OFFER = {"sdp": "v=0", "type": "offer"}


def test_is_authorized_rejects_undecodable_headers():
    # aiohttp decodes header bytes that are not UTF-8 with surrogateescape.
    assert not is_authorized("Bearer \udcff\udcfe", SECRET)
    assert not is_authorized("bearer " + SECRET, SECRET)


def test_production_origin_null():
    # Packaged builds load the page from file://, whose origin is "null".
    async def nothing(_):
        pass

    async def main():
        app = create_app(SECRET, "null", nothing)
        async with TestClient(TestServer(app, host="127.0.0.1")) as client:
            response = await client.options("/api/offer", headers={"Origin": "null"})
            assert response.status == 204
            assert response.headers["Access-Control-Allow-Origin"] == "null"

            response = await client.post("/api/offer", json=OFFER, headers={"Origin": "null"})
            assert response.status == 401
            assert response.headers["Access-Control-Allow-Origin"] == "null"

            response = await client.post(
                "/api/offer", json={}, headers={**AUTH, "Origin": "null"}
            )
            assert response.status == 400  # past the guard

            # The dev server's origin is foreign to a packaged build.
            response = await client.post(
                "/api/offer", json=OFFER, headers={**AUTH, "Origin": ORIGIN}
            )
            assert response.status == 403

    asyncio.run(main())


def test_more_bad_requests():
    async def test(client):
        too_big = b"x" * (300 * 1024)
        response = await client.post("/api/offer", data=too_big)
        assert response.status == 401  # the secret is checked first
        response = await client.post("/api/offer", data=too_big, headers=AUTH)
        assert response.status == 413
        response = await client.post("/api/offer", json=[OFFER], headers=AUTH)
        assert response.status == 400
        response = await client.post(
            "/api/offer", json={"sdp": "v=0", "type": "answer"}, headers=AUTH
        )
        assert response.status == 400
        response = await client.get("/api/offer", headers=AUTH)
        assert response.status == 405
        response = await client.get("/", headers={})
        assert response.status == 401

    run_with_client(test)


def test_offer_without_ice_servers_and_renegotiation(fake_connections):
    connected = []

    async def on_connection(connection):
        connected.append(connection)

    async def test(client):
        response = await client.post("/api/offer", json=OFFER, headers=AUTH)
        assert response.status == 200
        first = fake_connections[0]
        # No STUN or TURN servers: nothing leaves this machine.
        assert first.ice_servers == []
        assert first.calls == [("initialize", "v=0", "offer")]
        assert connected == [first]
        assert await response.json() == first.answer

        # The same peer connection renegotiates instead of starting over.
        response = await client.post(
            "/api/offer",
            json={**OFFER, "pc_id": first.pc_id, "restart_pc": True},
            headers=AUTH,
        )
        assert response.status == 200
        assert first.calls[-1] == ("renegotiate", "v=0", "offer", True)
        assert len(fake_connections) == 1 and connected == [first]

        # An offer for some other pc_id replaces the live connection.
        response = await client.post(
            "/api/offer", json={**OFFER, "pc_id": "stale"}, headers=AUTH
        )
        assert response.status == 200
        assert first.calls[-1] == ("disconnect",)
        assert len(fake_connections) == 2 and connected[-1] is fake_connections[1]

    run_with_client(test, on_connection)


def test_closed_connections_are_forgotten(fake_connections):
    async def test(client):
        await client.post("/api/offer", json=OFFER, headers=AUTH)
        await client.post("/api/offer", json=OFFER, headers=AUTH)
        old, new = fake_connections
        # A late "closed" from the replaced connection leaves the new one alone.
        await old.handlers["closed"](old)
        candidates = {"pc_id": new.pc_id, "candidates": []}
        response = await client.patch("/api/offer", json=candidates, headers=AUTH)
        assert response.status == 200

        await new.handlers["closed"](new)
        response = await client.patch("/api/offer", json=candidates, headers=AUTH)
        assert response.status == 404

    run_with_client(test)


def test_no_answer_is_a_server_error(fake_connections):
    async def on_connection(connection):
        connection.answer = None

    async def test(client):
        response = await client.post("/api/offer", json=OFFER, headers=AUTH)
        assert response.status == 500

    run_with_client(test, on_connection)


def test_ice_candidates(fake_connections):
    async def test(client):
        await client.post("/api/offer", json=OFFER, headers=AUTH)
        connection = fake_connections[0]

        async def patch(candidates):
            body = {"pc_id": connection.pc_id, "candidates": candidates}
            return (await client.patch("/api/offer", json=body, headers=AUTH)).status

        assert await patch("not a list") == 400
        assert await patch(["not an object"]) == 400
        assert await patch([{"candidate": "garbage"}]) == 400
        assert await patch([{"candidate": "1 1 udp"}]) == 400
        assert not [c for c in connection.calls if c[0] == "candidate"]

        line = "candidate:1 1 udp 2122260223 127.0.0.1 54321 typ host"
        good = {"candidate": line, "sdp_mid": "0", "sdp_mline_index": 0}
        assert await patch([good, {}]) == 200
        (_, parsed), (_, end) = [c for c in connection.calls if c[0] == "candidate"]
        assert (parsed.ip, parsed.port, parsed.type) == ("127.0.0.1", 54321, "host")
        assert (parsed.sdpMid, parsed.sdpMLineIndex) == ("0", 0)
        assert end is None  # end-of-candidates marker

    run_with_client(test)


def test_shutdown_closes_the_live_connection(fake_connections):
    async def test(client):
        await client.post("/api/offer", json=OFFER, headers=AUTH)

    run_with_client(test)
    assert fake_connections[0].calls[-1] == ("disconnect",)


def test_answer_offers_only_a_loopback_candidate():
    async def test(client):
        peer = RTCPeerConnection()
        peer.addTransceiver("audio", direction="sendrecv")
        await peer.setLocalDescription(await peer.createOffer())
        response = await client.post(
            "/api/offer",
            json={"sdp": peer.localDescription.sdp, "type": "offer"},
            headers=AUTH,
        )
        sdp = (await response.json())["sdp"]
        candidates = [line for line in sdp.splitlines() if line.startswith("a=candidate:")]
        assert candidates, sdp
        for line in candidates:
            assert line.split()[4] == "127.0.0.1", line
        await peer.close()

    run_with_client(test)


def test_error_responses_carry_cors_headers():
    async def test(client):
        response = await client.post(
            "/api/offer", data="not json", headers={**AUTH, "Origin": ORIGIN}
        )
        assert response.status == 400
        assert response.headers["Access-Control-Allow-Origin"] == ORIGIN

    run_with_client(test)


def test_incoming_audio_is_not_held_back():
    connections = []

    async def on_connection(connection):
        connections.append(connection)

    async def test(client):
        peer = RTCPeerConnection()
        peer.addTransceiver("audio", direction="sendrecv")
        await peer.setLocalDescription(await peer.createOffer())
        await client.post(
            "/api/offer",
            json={"sdp": peer.localDescription.sdp, "type": "offer"},
            headers=AUTH,
        )
        audio = [
            r for r in connections[0].pc.getReceivers() if r.track and r.track.kind == "audio"
        ]
        assert audio
        for receiver in audio:
            assert receiver._RTCRtpReceiver__jitter_buffer._prefetch == 1
        await peer.close()

    run_with_client(test, on_connection)
