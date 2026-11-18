import asyncio
from types import SimpleNamespace

import aioice.ice
import pytest
from aiohttp.test_utils import TestClient, TestServer
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.jitterbuffer import JitterBuffer
from aiortc.rtcicetransport import RTCIceGatherer
from aiortc.rtp import RtpPacket

import server
from server import create_app, is_authorized, loopback_only, low_latency_audio

SECRET = "s" * 64
ORIGIN = "http://localhost:5173"
AUTH = {"Authorization": f"Bearer {SECRET}"}


@pytest.fixture(autouse=True)
def no_default_stun(monkeypatch):
    """aiortc falls back to Google's public STUN server when a peer connection
    has no ICE configuration. Nothing here (server or test peer) may use it."""

    def refuse(cls):
        raise AssertionError("a peer connection asked for the default STUN server")

    monkeypatch.setattr(RTCIceGatherer, "getDefaultIceServers", classmethod(refuse))


def local_peer() -> RTCPeerConnection:
    """The browser's side of the call, without STUN (so the tests stay offline)."""
    return RTCPeerConnection(RTCConfiguration(iceServers=[]))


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
        peer = local_peer()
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
        peer = local_peer()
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
        peer = local_peer()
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


# --- Round 2: loopback-only ICE, the low-latency audio buffer, CORS on errors --


def test_ice_gathering_is_limited_to_loopback():
    # aioice looks the function up in its own module on every gather, so the
    # replacement must be installed there (by importing server).
    assert aioice.ice.get_host_addresses is loopback_only
    for use_ipv4, use_ipv6 in ((True, True), (True, False), (False, True)):
        assert loopback_only(use_ipv4, use_ipv6) == ["127.0.0.1"]


def test_aiortc_still_has_the_audio_buffer_that_gets_replaced():
    # low_latency_audio sets a private, name-mangled attribute. If aiortc
    # renamed it, the assignment would silently create an unused attribute and
    # the existing test (which reads back what was written) would still pass.
    async def main():
        peer = local_peer()
        audio = peer.addTransceiver("audio").receiver
        video = peer.addTransceiver("video").receiver
        default = vars(audio)["_RTCRtpReceiver__jitter_buffer"]
        assert default._prefetch == 4 and default.capacity == 16
        assert "_RTCRtpReceiver__jitter_buffer" in vars(video)
        await peer.close()

    asyncio.run(main())


def rtp(sequence: int) -> RtpPacket:
    packet = RtpPacket(payload_type=111, sequence_number=sequence, timestamp=960 * sequence)
    packet._data = b"opus"  # what the receiver sets after depayloading
    return packet


def frames_released(buffer: JitterBuffer, packets: int) -> list[int]:
    """For each packet added in turn, whether a frame came out (1) or not (0)."""
    return [int(buffer.add(rtp(n))[1] is not None) for n in range(packets)]


def test_low_latency_buffer_releases_each_frame_one_packet_later():
    # aiortc's default holds 4 frames (80 ms of audio) before the first comes
    # out; the replacement lets each frame out as soon as the next packet shows
    # it is complete (20 ms).
    assert frames_released(JitterBuffer(capacity=16, prefetch=4), 6) == [0, 0, 0, 0, 1, 1]
    assert frames_released(JitterBuffer(capacity=16, prefetch=1), 6) == [0, 1, 1, 1, 1, 1]


class FakeReceiver:
    def __init__(self, kind):
        self.track = SimpleNamespace(kind=kind) if kind else None
        self._RTCRtpReceiver__jitter_buffer = "original"


def receivers(*kinds):
    return [FakeReceiver(kind) for kind in kinds]


def buffer_of(receiver):
    return receiver._RTCRtpReceiver__jitter_buffer


def test_low_latency_audio_swaps_only_audio_buffers():
    audio, video, no_track = receivers("audio", "video", None)
    pc = SimpleNamespace(getReceivers=lambda: [audio, video, no_track])
    low_latency_audio(SimpleNamespace(pc=pc))
    assert isinstance(buffer_of(audio), JitterBuffer)
    assert (buffer_of(audio)._prefetch, buffer_of(audio).capacity) == (1, 16)
    assert buffer_of(video) == "original"
    assert buffer_of(no_track) == "original"


def test_low_latency_audio_after_every_offer_and_renegotiation(fake_connections):
    async def test(client):
        response = await client.post("/api/offer", json=OFFER, headers=AUTH)
        assert response.status == 200
        connection = fake_connections[0]
        # (FakeConnection has no receivers until this test gives it some.)

        # A reconnect from the window (restart_pc) brings a new peer
        # connection with new receivers; they must be fast too.
        new_audio, new_video = receivers("audio", "video")
        connection.pc = SimpleNamespace(getReceivers=lambda: [new_audio, new_video])
        response = await client.post(
            "/api/offer",
            json={**OFFER, "pc_id": connection.pc_id, "restart_pc": True},
            headers=AUTH,
        )
        assert response.status == 200
        assert connection.calls[-1][0] == "renegotiate"
        assert buffer_of(new_audio)._prefetch == 1
        assert buffer_of(new_video) == "original"

    run_with_client(test)


def test_first_offer_gets_the_low_latency_buffer(monkeypatch, fake_connections):
    audio, video = receivers("audio", "video")
    seen_at_connection = []
    real_init = FakeConnection.initialize

    async def initialize(self, sdp, type):
        await real_init(self, sdp, type)
        self.pc = SimpleNamespace(getReceivers=lambda: [audio, video])

    monkeypatch.setattr(FakeConnection, "initialize", initialize)

    async def on_connection(_connection):
        # The swap happens before the pipeline starts reading audio.
        seen_at_connection.append(buffer_of(audio))

    async def test(client):
        response = await client.post("/api/offer", json=OFFER, headers=AUTH)
        assert response.status == 200

    run_with_client(test, on_connection)
    assert isinstance(seen_at_connection[0], JitterBuffer)
    assert seen_at_connection[0]._prefetch == 1
    assert buffer_of(video) == "original"


def test_cors_headers_on_every_error_status(fake_connections):
    async def test(client):
        headers = {**AUTH, "Origin": ORIGIN}
        too_big = await client.post("/api/offer", data=b"x" * (300 * 1024), headers=headers)
        unknown = await client.patch(
            "/api/offer", json={"pc_id": "unknown", "candidates": []}, headers=headers
        )
        await client.post("/api/offer", json=OFFER, headers=AUTH)
        bad_candidate = await client.patch(
            "/api/offer",
            json={"pc_id": fake_connections[0].pc_id, "candidates": [{"candidate": "1 1 udp"}]},
            headers=headers,
        )
        no_secret = await client.post("/api/offer", json=OFFER, headers={"Origin": ORIGIN})
        for response, status in (
            (too_big, 413),
            (unknown, 404),
            (bad_candidate, 400),
            (no_secret, 401),
        ):
            assert response.status == status
            assert response.headers.get("Access-Control-Allow-Origin") == ORIGIN, status

    run_with_client(test)


def test_only_loopback_remote_candidates_reach_aioice(monkeypatch):
    from aioice import Candidate

    import server

    added = []

    async def record(_self, candidate):
        added.append(candidate)

    monkeypatch.setattr(server, "_add_remote_candidate", record)

    def candidate(host):
        return Candidate(
            foundation="1", component=1, transport="udp", priority=1, host=host,
            port=5000, type="host",
        )

    async def main():
        for host in ("192.168.0.4", "abcd-1234.local", "2a02::1", "127.0.0.1"):
            await server.add_loopback_candidate_only(None, candidate(host))
        await server.add_loopback_candidate_only(None, None)

    asyncio.run(main())
    assert [c.host if c else None for c in added] == ["127.0.0.1"]  # end marker dropped too


def test_offers_are_negotiated_one_at_a_time(fake_connections, monkeypatch):
    active = []
    overlaps = []

    async def slow_initialize(self, sdp, type):
        active.append(self)
        if len(active) > 1:
            overlaps.append(len(active))
        await asyncio.sleep(0.05)
        active.remove(self)

    monkeypatch.setattr(FakeConnection, "initialize", slow_initialize)

    async def test(client):
        responses = await asyncio.gather(
            *[client.post("/api/offer", json=OFFER, headers=AUTH) for _ in range(3)]
        )
        assert [r.status for r in responses] == [200, 200, 200]

    run_with_client(test)
    assert overlaps == []
    assert len(fake_connections) == 3


# --- Round 3: real ICE through the candidate filter, the offer lock -----------

# What Chromium offers besides (or instead of) loopback: a LAN address (here
# TEST-NET-1, which is never routed) and an mDNS name.
FOREIGN_CANDIDATES = [
    "candidate:2 1 udp 2130706431 192.0.2.7 50000 typ host",
    "candidate:3 1 udp 2130706431 0f6a3f1e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.local 50001 typ host",
]


def with_candidates(sdp: str, keep_own: bool, extra: list[str], end: bool) -> str:
    """The peer's offer with its candidate lines changed."""
    lines = []
    for line in sdp.splitlines():
        if line.startswith("a=candidate:"):
            if keep_own:
                lines.append(line)
        elif line == "a=end-of-candidates":
            lines += [f"a={candidate}" for candidate in extra]
            if end:
                lines.append(line)
        else:
            lines.append(line)
    return "\r\n".join(lines) + "\r\n"


@pytest.fixture
def reaching_aioice(monkeypatch):
    """The hosts of the remote candidates the filter lets through to the voice
    process's aioice (the test peer's own side is patched too, being in the
    same process; the voice process answers, so its side is the controlled one).

    Only loopback ones are passed on, so even if the filter broke, nothing
    here would send a packet off this machine or resolve an mDNS name.
    """
    reached = []
    original = server._add_remote_candidate

    async def record(self, candidate):
        if not self.ice_controlling:
            reached.append(candidate.host if candidate else None)
        if candidate is None or candidate.host == "127.0.0.1":
            await original(self, candidate)

    async def no_mdns(_subscriber):
        raise AssertionError("an mDNS name was resolved (that binds UDP port 5353)")

    monkeypatch.setattr(server, "_add_remote_candidate", record)
    monkeypatch.setattr(aioice.ice, "get_or_create_mdns_protocol", no_mdns)
    return reached


async def settled(*pcs, timeout=10) -> list[str]:
    """Wait until every peer connection is connected, or one has failed."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        states = [pc.connectionState for pc in pcs]
        if "failed" in states or all(state == "connected" for state in states):
            return states
        await asyncio.sleep(0.02)
    return [pc.connectionState for pc in pcs]


def call_through_the_filter(offer_sdp, after_answer=None):
    """Offer to the server, answer the peer, and report both sides' states."""
    connections = []

    async def on_connection(connection):
        connections.append(connection)

    result = {}

    async def test(client):
        peer = local_peer()
        peer.addTransceiver("audio", direction="sendrecv")
        await peer.setLocalDescription(await peer.createOffer())
        response = await client.post(
            "/api/offer",
            json={"sdp": offer_sdp(peer.localDescription.sdp), "type": "offer"},
            headers=AUTH,
        )
        assert response.status == 200
        answer = await response.json()
        if after_answer:
            await after_answer(client, answer)
        await peer.setRemoteDescription(
            RTCSessionDescription(sdp=answer["sdp"], type="answer")
        )
        result["states"] = await settled(peer, connections[0].pc)
        await peer.close()

    run_with_client(test, on_connection)
    return result["states"]


def test_the_filter_is_what_aioice_calls():
    assert aioice.ice.Connection.add_remote_candidate is server.add_loopback_candidate_only


def test_real_call_connects_on_loopback_and_drops_lan_and_mdns_candidates(reaching_aioice):
    states = call_through_the_filter(
        lambda sdp: with_candidates(sdp, keep_own=True, extra=FOREIGN_CANDIDATES, end=True)
    )
    assert states == ["connected", "connected"]
    # Only the peer's own 127.0.0.1 candidate got through; the LAN address,
    # the mDNS name and the end-of-candidates marker never reached aioice.
    assert set(reaching_aioice) == {"127.0.0.1"}


def test_real_call_connects_when_the_window_trickles_no_loopback_candidate(reaching_aioice):
    # Like Chromium through Pipecat's JS client: the offer carries no
    # candidates, they come by PATCH, and none of them is 127.0.0.1. The
    # voice process learns the window's loopback address from its first
    # connectivity check (a peer-reflexive candidate).
    async def trickle(client, answer):
        body = {
            "pc_id": answer["pc_id"],
            "candidates": [
                {"candidate": c, "sdp_mid": "0", "sdp_mline_index": 0}
                for c in FOREIGN_CANDIDATES
            ],
        }
        response = await client.patch("/api/offer", json=body, headers=AUTH)
        assert response.status == 200

    states = call_through_the_filter(
        lambda sdp: with_candidates(sdp, keep_own=False, extra=[], end=False),
        after_answer=trickle,
    )
    assert states == ["connected", "connected"]
    assert reaching_aioice == []


def test_real_call_connects_when_end_of_candidates_comes_before_any_loopback(
    reaching_aioice,
):
    # Every candidate the window offers is dropped and it says it has no more.
    # Passed on, that marker made aioice give up (with an empty check list)
    # before the window's first check could arrive; the server reached ICE
    # failure within milliseconds. Dropped, the call connects peer-reflexively.
    states = call_through_the_filter(
        lambda sdp: with_candidates(sdp, keep_own=False, extra=FOREIGN_CANDIDATES, end=True)
    )
    assert states == ["connected", "connected"]
    assert reaching_aioice == []


def test_a_failed_offer_releases_the_lock(fake_connections, monkeypatch):
    async def initialize(self, sdp, type):
        self.calls.append(("initialize", sdp, type))
        if sdp == "broken":
            raise ValueError("aiortc refused the offer")

    monkeypatch.setattr(FakeConnection, "initialize", initialize)

    async def test(client):
        response = await client.post(
            "/api/offer", json={**OFFER, "sdp": "broken"}, headers=AUTH
        )
        assert response.status == 500
        # The next offer (the window's retry) is not stuck behind the lock.
        response = await asyncio.wait_for(
            client.post("/api/offer", json=OFFER, headers=AUTH), timeout=5
        )
        assert response.status == 200
        assert (await response.json())["pc_id"] == fake_connections[-1].pc_id

    run_with_client(test)


def test_offers_wait_their_turn_in_order(fake_connections, monkeypatch):
    # While one offer is negotiated the next waits; the last one wins.
    order = []

    async def initialize(self, sdp, type):
        order.append(("start", self.pc_id))
        await asyncio.sleep(0.02)
        order.append(("end", self.pc_id))

    monkeypatch.setattr(FakeConnection, "initialize", initialize)

    async def test(client):
        responses = await asyncio.gather(
            *[client.post("/api/offer", json=OFFER, headers=AUTH) for _ in range(3)]
        )
        answers = [await r.json() for r in responses]
        assert sorted(a["pc_id"] for a in answers) == ["pc-0", "pc-1", "pc-2"]
        # Each new connection closed the one before it.
        assert fake_connections[0].calls[-1] == ("disconnect",)
        assert fake_connections[1].calls[-1] == ("disconnect",)
        assert ("disconnect",) not in fake_connections[2].calls

    run_with_client(test)
    starts_and_ends = [kind for kind, _ in order]
    assert starts_and_ends == ["start", "end"] * 3
