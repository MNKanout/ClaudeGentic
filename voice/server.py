"""The voice process's local HTTP server.

It listens on 127.0.0.1 only and serves WebRTC signalling for Pipecat's JS
client: POST /api/offer (SDP offer in, answer out) and PATCH /api/offer (ICE
candidates), plus the control WebSocket for Electron main at /ws. Every request needs the per-launch secret that Electron main
generated, as `Authorization: Bearer <secret>`. Electron passes it in the
environment, never on the command line.

The renderer calls from another origin (the Vite dev server, or file://), so
the server answers CORS preflights for exactly that origin. Preflights carry no
secret by design and grant nothing on their own. In a packaged build the
origin is "null", which any sandboxed page can also claim, so there the secret
is the only gate; it is 256 bits and never leaves the app.

WebRTC media also stays on this machine: the voice process offers only a
127.0.0.1 ICE candidate (aioice would otherwise open UDP sockets on every LAN
and IPv6 address), and no STUN or TURN servers are used.
"""

import asyncio
import hmac
from collections.abc import Awaitable, Callable

import aioice.ice
from aiohttp import web
from aiortc.jitterbuffer import JitterBuffer
from aiortc.sdp import candidate_from_sdp
from loguru import logger
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection

OnConnection = Callable[[SmallWebRTCConnection], Awaitable[None]]
WebSocketHandler = Callable[[web.Request], Awaitable[web.StreamResponse]]

MAX_BODY_BYTES = 256 * 1024


def loopback_only(use_ipv4: bool, use_ipv6: bool) -> list[str]:
    return ["127.0.0.1"]


# aioice looks this up each time it gathers candidates.
aioice.ice.get_host_addresses = loopback_only

_add_remote_candidate = aioice.ice.Connection.add_remote_candidate


async def add_loopback_candidate_only(self, remote_candidate):
    """Ignore the window's candidates that are not 127.0.0.1.

    The window also offers LAN addresses and mDNS names; mDNS names would make
    aioice open a UDP socket on every interface to resolve them. The window
    still reaches us on loopback, directly or as a peer-reflexive candidate.
    End-of-candidates is ignored too: arriving before any loopback candidate,
    it would end ICE before it started and leave a dead session behind.
    """
    if remote_candidate is None or remote_candidate.host != "127.0.0.1":
        return
    await _add_remote_candidate(self, remote_candidate)


aioice.ice.Connection.add_remote_candidate = add_loopback_candidate_only


def low_latency_audio(connection: SmallWebRTCConnection) -> None:
    """Decode incoming audio as soon as each packet is complete.

    aiortc holds 4 audio packets (80 ms) to smooth out network jitter. Over
    loopback there is none, and those 80 ms would delay noticing that the user
    started talking over the app. Pipecat swaps this same buffer for video.
    """
    for receiver in connection.pc.getReceivers():
        if getattr(receiver.track, "kind", None) == "audio":
            receiver._RTCRtpReceiver__jitter_buffer = JitterBuffer(capacity=16, prefetch=1)


def is_authorized(header: str | None, secret: str) -> bool:
    """True when the Authorization header carries exactly the secret."""
    if not header or not header.startswith("Bearer "):
        return False
    # surrogateescape: aiohttp decodes header bytes that are not UTF-8 that way.
    token = header[len("Bearer ") :].encode("utf-8", "surrogateescape")
    return hmac.compare_digest(token, secret.encode())


def cors_headers(origin: str) -> dict[str, str]:
    return {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST, PATCH",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Max-Age": "600",
        "Vary": "Origin",
    }


def make_guard(secret: str, allowed_origin: str):
    """Middleware: the secret on every request, CORS for the app's origin only."""

    @web.middleware
    async def guard(request: web.Request, handler):
        origin = request.headers.get("Origin")
        # A browser page from any other origin is refused outright, even if it
        # somehow had the secret. Electron main sends no Origin at all.
        if origin is not None and origin != allowed_origin:
            return web.Response(status=403)
        cors = cors_headers(origin) if origin else {}
        if request.method == "OPTIONS":
            return web.Response(status=204, headers=cors)
        if not is_authorized(request.headers.get("Authorization"), secret):
            return web.Response(status=401, headers=cors)
        try:
            response = await handler(request)
        except web.HTTPException as error:
            # Let the renderer read error statuses instead of a CORS failure.
            error.headers.update(cors)
            raise
        response.headers.update(cors)
        return response

    return guard


class Signalling:
    """Keeps the one WebRTC connection the app uses. A new offer replaces it."""

    def __init__(self, on_connection: OnConnection):
        self._on_connection = on_connection
        self.connection: SmallWebRTCConnection | None = None
        # The window may send several offers at once while reconnecting; aiortc
        # can only negotiate one at a time.
        self._lock = asyncio.Lock()

    async def offer(self, request: web.Request) -> web.Response:
        body = await read_json(request)
        async with self._lock:
            return await self._offer(body)

    async def _offer(self, body: dict) -> web.Response:
        sdp, kind = body.get("sdp"), body.get("type")
        if not isinstance(sdp, str) or kind != "offer":
            raise web.HTTPBadRequest(text="Expected an SDP offer")
        pc_id = body.get("pc_id")
        current = self.connection

        if current and pc_id and pc_id == current.pc_id:
            await current.renegotiate(sdp=sdp, type=kind, restart_pc=bool(body.get("restart_pc")))
            low_latency_audio(current)
        else:
            if current:
                logger.info("New offer: replacing the previous connection")
                await current.disconnect()
            # No ICE servers: nothing leaves this machine (no STUN or TURN).
            connection = SmallWebRTCConnection(ice_servers=[])
            await connection.initialize(sdp=sdp, type=kind)
            low_latency_audio(connection)
            self.connection = connection

            @connection.event_handler("closed")
            async def on_closed(closed: SmallWebRTCConnection):
                if self.connection is closed:
                    self.connection = None

            await self._on_connection(connection)

        answer = self.connection.get_answer() if self.connection else None
        if answer is None:
            raise web.HTTPInternalServerError(text="No SDP answer")
        return web.json_response(answer)

    async def ice_candidates(self, request: web.Request) -> web.Response:
        body = await read_json(request)
        connection = self.connection
        if not connection or body.get("pc_id") != connection.pc_id:
            raise web.HTTPNotFound(text="Unknown peer connection")
        candidates = body.get("candidates")
        if not isinstance(candidates, list):
            raise web.HTTPBadRequest(text="Expected a list of candidates")
        for c in candidates:
            if not isinstance(c, dict):
                raise web.HTTPBadRequest(text="Bad candidate")
            if c.get("candidate"):
                try:
                    candidate = candidate_from_sdp(str(c["candidate"]))
                except (AssertionError, ValueError, IndexError) as e:
                    raise web.HTTPBadRequest(text="Bad candidate") from e
                candidate.sdpMid = c.get("sdp_mid")
                candidate.sdpMLineIndex = c.get("sdp_mline_index")
            else:
                candidate = None  # end-of-candidates marker
            await connection.add_ice_candidate(candidate)
        return web.json_response({"status": "success"})

    async def close(self) -> None:
        if self.connection:
            await self.connection.disconnect()
            self.connection = None


async def read_json(request: web.Request) -> dict:
    try:
        body = await request.json()
    except ValueError as e:
        raise web.HTTPBadRequest(text="Expected JSON") from e
    if not isinstance(body, dict):
        raise web.HTTPBadRequest(text="Expected a JSON object")
    return body


def create_app(
    secret: str,
    allowed_origin: str,
    on_connection: OnConnection,
    control: WebSocketHandler | None = None,
) -> web.Application:
    if len(secret) < 32:
        raise ValueError("The secret is too short")
    signalling = Signalling(on_connection)
    app = web.Application(
        middlewares=[make_guard(secret, allowed_origin)],
        client_max_size=MAX_BODY_BYTES,
    )
    app.router.add_post("/api/offer", signalling.offer)
    app.router.add_patch("/api/offer", signalling.ice_candidates)

    # Preflights reach the middleware only if a route matches the method.
    async def preflight(_request: web.Request) -> web.Response:
        return web.Response(status=204)

    app.router.add_route("OPTIONS", "/api/offer", preflight)
    if control is not None:
        # The control channel to Electron main (see electron_bridge.py).
        app.router.add_get("/ws", control)

    async def on_shutdown(_app: web.Application) -> None:
        await signalling.close()

    app.on_shutdown.append(on_shutdown)
    return app
