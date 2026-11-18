import asyncio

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
