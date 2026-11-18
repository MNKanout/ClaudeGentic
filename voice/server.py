"""The voice process's local HTTP server.

It listens on 127.0.0.1 only and serves WebRTC signalling for Pipecat's JS
client: POST /api/offer (SDP offer in, answer out) and PATCH /api/offer (ICE
candidates). Every request needs the per-launch secret that Electron main
generated, as `Authorization: Bearer <secret>`. Electron passes it in the
environment, never on the command line.

The renderer calls from another origin (the Vite dev server, or file://), so
the server answers CORS preflights for exactly that origin. Preflights carry no
secret by design and grant nothing on their own.
"""

import hmac
from collections.abc import Awaitable, Callable

from aiohttp import web
from aiortc.sdp import candidate_from_sdp
from loguru import logger
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection

OnConnection = Callable[[SmallWebRTCConnection], Awaitable[None]]

MAX_BODY_BYTES = 256 * 1024


def is_authorized(header: str | None, secret: str) -> bool:
    """True when the Authorization header carries exactly the secret."""
    if not header or not header.startswith("Bearer "):
        return False
    return hmac.compare_digest(header[len("Bearer ") :].encode(), secret.encode())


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
        response = await handler(request)
        response.headers.update(cors)
        return response

    return guard


class Signalling:
    """Keeps the one WebRTC connection the app uses. A new offer replaces it."""

    def __init__(self, on_connection: OnConnection):
        self._on_connection = on_connection
        self.connection: SmallWebRTCConnection | None = None

    async def offer(self, request: web.Request) -> web.Response:
        body = await read_json(request)
        sdp, kind = body.get("sdp"), body.get("type")
        if not isinstance(sdp, str) or kind != "offer":
            raise web.HTTPBadRequest(text="Expected an SDP offer")
        pc_id = body.get("pc_id")
        current = self.connection

        if current and pc_id and pc_id == current.pc_id:
            await current.renegotiate(sdp=sdp, type=kind, restart_pc=bool(body.get("restart_pc")))
        else:
            if current:
                logger.info("New offer: replacing the previous connection")
                await current.disconnect()
            # No ICE servers: nothing leaves this machine (no STUN or TURN).
            connection = SmallWebRTCConnection(ice_servers=[])
            await connection.initialize(sdp=sdp, type=kind)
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
                candidate = candidate_from_sdp(str(c["candidate"]))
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


def create_app(secret: str, allowed_origin: str, on_connection: OnConnection) -> web.Application:
    if len(secret) < 32:
        raise ValueError("The secret is too short")
    signalling = Signalling(on_connection)
    app = web.Application(
        middlewares=[make_guard(secret, allowed_origin)],
        client_max_size=MAX_BODY_BYTES,
    )
    app["signalling"] = signalling
    app.router.add_post("/api/offer", signalling.offer)
    app.router.add_patch("/api/offer", signalling.ice_candidates)
    # Preflights reach the middleware only if a route matches the method.
    async def preflight(_request: web.Request) -> web.Response:
        return web.Response(status=204)

    app.router.add_route("OPTIONS", "/api/offer", preflight)

    async def on_shutdown(_app: web.Application) -> None:
        await signalling.close()

    app.on_shutdown.append(on_shutdown)
    return app
