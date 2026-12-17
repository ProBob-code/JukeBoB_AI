"""Tests for the platform API: accounts, the live party relay and the coin rules.

Run from backend/:  python -m pytest test_platform.py -q
"""
import os
import tempfile

os.environ["JUKEBOB_DATA"] = os.path.join(tempfile.mkdtemp(), "platform.json")
for k in ("YOUTUBE_API_KEY", "SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET", "ACRCLOUD_HOST", "AUDD_API_TOKEN", "GOOGLE_CLIENT_ID"):
    os.environ.pop(k, None)

import asyncio
import json
import socket
import subprocess
import sys
import time

import pytest
import requests
import websockets
from fastapi import FastAPI
from fastapi.testclient import TestClient

import platform_api

app = FastAPI()
app.include_router(platform_api.router)
c = TestClient(app)


def signup(name):
    r = c.post("/api/v1/auth/pass", json={"name": name})
    assert r.status_code == 200, r.text
    return r.json()["token"]


def auth(t):
    return {"Authorization": "Bearer " + t}


def me(t):
    return c.get("/api/v1/me", headers=auth(t)).json()["user"]


def test_party_pass_gift_and_key_login():
    r = c.post("/api/v1/auth/pass", json={"name": "Asha", "color": "#2EE6FF"})
    assert r.status_code == 200, r.text
    j = r.json()
    key, t = j["key"], j["token"]
    assert len(key.split("-")) == 5 and key.split("-")[-1].isdigit()
    u = me(t)
    assert u["wallet"] == {"free": 500, "paid": 0, "hold": 0}
    assert u["name"] == "Asha" and u["color"] == "#2EE6FF" and u["email"] == "" and u["pass"] and not u["google"]
    assert c.post("/api/v1/auth/pass", json={"name": "  "}).status_code == 400

    # the key signs in on another device, typed with any case and spacing
    typed = "  " + key.upper().replace("-", " ") + " "
    r2 = c.post("/api/v1/auth/key", json={"key": typed})
    assert r2.status_code == 200 and r2.json()["user"]["id"] == u["id"]
    assert c.post("/api/v1/auth/key", json={"key": ""}).status_code == 401

    # a new key replaces the old one
    k2 = c.post("/api/v1/me/key", headers=auth(t)).json()["key"]
    assert k2 != key
    assert c.post("/api/v1/auth/key", json={"key": key}).status_code == 401
    assert c.post("/api/v1/auth/key", json={"key": k2}).status_code == 200

    # email sign-up is gone; Google needs its client id
    assert c.post("/api/v1/auth/signup", json={"name": "A", "email": "a@test.dev", "password": "password123"}).status_code in (404, 405)
    assert c.post("/api/v1/me/google", headers=auth(t), json={"credential": "x"}).status_code == 503
    assert c.get("/api/v1/me").status_code == 401


def test_key_login_is_rate_limited():
    hdr = {"X-Forwarded-For": "203.0.113.9"}
    codes = [c.post("/api/v1/auth/key", headers=hdr, json={"key": "wrong-wrong-wrong-wrong-%04d" % i}).status_code for i in range(11)]
    assert codes[:10] == [401] * 10 and codes[10] == 429


def test_link_google_later(monkeypatch):
    monkeypatch.setattr(platform_api, "verify_google", lambda cred: {"sub": "g-" + cred, "email": cred + "@gmail.test", "picture": ""})
    t = signup("Ravi")
    u = c.post("/api/v1/me/google", headers=auth(t), json={"credential": "ravi"}).json()["user"]
    assert u["google"] and u["email"] == "ravi@gmail.test"
    # signing in with that Google account opens the same account
    r = c.post("/api/v1/auth/google", json={"credential": "ravi"}).json()
    assert r["user"]["id"] == u["id"] and r["user"]["wallet"]["free"] == 500
    # a Google account that already belongs to someone else can't be attached
    t2 = signup("Mira")
    assert c.post("/api/v1/me/google", headers=auth(t2), json={"credential": "ravi"}).status_code == 409


def test_features_off_without_keys():
    cfg = c.get("/api/v1/config").json()
    assert cfg["youtube"] is False and cfg["recognition"] is None and cfg["payments"] is False
    assert c.get("/api/v1/music/search?q=hello").status_code == 503
    t = signup("Kim")
    assert c.post("/api/v1/wallet/topup", headers=auth(t)).status_code == 501


# The live-party tests run against a real uvicorn server: TestClient gives every socket its own
# event loop, so a message one socket's handler sends to another socket would never arrive.
@pytest.fixture(scope="module")
def live():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    app_src = "from fastapi import FastAPI\nimport platform_api\napp = FastAPI()\napp.include_router(platform_api.router)\n"
    env = dict(os.environ, JUKEBOB_DATA=os.path.join(tempfile.mkdtemp(), "live.json"), PYTHONPATH=os.path.dirname(os.path.abspath(__file__)))
    d = tempfile.mkdtemp()
    with open(os.path.join(d, "live_app.py"), "w") as f:
        f.write(app_src)
    proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "live_app:app", "--port", str(port), "--log-level", "warning"],
                            cwd=d, env=dict(env, PYTHONPATH=env["PYTHONPATH"] + os.pathsep + d))
    base = "http://127.0.0.1:%d" % port
    for _ in range(100):
        try:
            requests.get(base + "/api/v1/config", timeout=1)
            break
        except requests.RequestException:
            time.sleep(0.1)
    yield base
    proc.terminate()
    proc.wait(10)


def live_signup(base, name):
    r = requests.post(base + "/api/v1/auth/pass", json={"name": name})
    assert r.status_code == 200, r.text
    return r.json()["token"]


def live_me(base, t):
    return requests.get(base + "/api/v1/me", headers=auth(t)).json()["user"]


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, 20))


async def recv(ws):
    return json.loads(await asyncio.wait_for(ws.recv(), 5))


async def put(ws, m):
    await ws.send(json.dumps(m))


def wsurl(base, code, tok):
    return base.replace("http", "ws") + "/ws/v1/party/%s?token=%s" % (code, tok)


def test_party_relay_holds_and_charges(live):
    ht, gt, ot = live_signup(live, "Host"), live_signup(live, "Guest"), live_signup(live, "Other")
    code = requests.post(live + "/api/v1/parties", headers=auth(ht), json={"title": "Night"}).json()["party"]["code"]

    async def flow():
        async with websockets.connect(wsurl(live, code, ht)) as host:
            assert (await recv(host))["role"] == "host"
            async with websockets.connect(wsurl(live, code, gt)) as guest:
                gh = await recv(guest)
                assert gh["role"] == "guest" and gh["me"] == "Guest"
                j = await recv(host)
                assert j["t"] == "join" and j["who"] == "Guest" and j["wallet"] == {"free": 500, "paid": 0, "hold": 0}

                # the server stamps who sent an action: a guest cannot act as someone else
                await put(guest, {"t": "act", "name": "vote", "a": {"sid": "yt:abc", "who": "Host"}})
                assert (await recv(host))["a"]["who"] == "Guest"

                # a bid is held against the guest's balance before the host hears about it
                await put(guest, {"t": "act", "name": "bid", "a": {"sid": "yt:abc", "amt": 40, "round": 1}})
                assert await recv(guest) == {"t": "wallet", "wallet": {"free": 500, "paid": 0, "hold": 40}}
                assert (await recv(host))["name"] == "bid"

                # more than the balance is refused
                await put(guest, {"t": "act", "name": "bid", "a": {"sid": "yt:abc", "amt": 9999, "round": 2}})
                assert (await recv(guest))["t"] == "error"

                # the host can't charge more than was held, and can't charge someone who isn't in the party
                await put(host, {"t": "charge", "who": "Guest", "amt": 400, "song": "Song", "round": 1})
                assert await recv(guest) == {"t": "wallet", "wallet": {"free": 460, "paid": 0, "hold": 0}}
                await put(host, {"t": "charge", "who": "Other", "amt": 50, "round": 1})

                # state from the host reaches guests
                await put(host, {"t": "state", "s": {"phase": "live"}})
                assert await recv(guest) == {"t": "state", "s": {"phase": "live"}}

    run(flow())
    assert live_me(live, ot)["wallet"]["free"] == 500
    h = live_me(live, ht)
    assert h["cred_free"] == 40 and h["earn_free"] == 40 and h["earn_paid"] == 0


def test_release_refunds_and_end_party_clears_holds(live):
    ht, gt = live_signup(live, "H2"), live_signup(live, "G2")
    code = requests.post(live + "/api/v1/parties", headers=auth(ht), json={"title": "N2"}).json()["party"]["code"]

    async def flow():
        async with websockets.connect(wsurl(live, code, ht)) as host:
            await recv(host)
            async with websockets.connect(wsurl(live, code, gt)) as guest:
                await recv(guest)
                await recv(host)
                await put(guest, {"t": "act", "name": "bid", "a": {"sid": "yt:x", "amt": 25, "round": 1}})
                await recv(guest)
                await recv(host)
                await put(guest, {"t": "act", "name": "bid", "a": {"sid": "yt:y", "amt": 30, "round": 2}})
                assert (await recv(guest))["wallet"]["hold"] == 55
                await recv(host)
                await put(host, {"t": "release", "who": "G2", "amt": 25, "round": 1})
                assert (await recv(guest))["wallet"] == {"free": 500, "paid": 0, "hold": 30}

    run(flow())
    assert requests.post(live + "/api/v1/parties/%s/end" % code, headers=auth(gt)).status_code == 403
    assert requests.post(live + "/api/v1/parties/%s/end" % code, headers=auth(ht)).status_code == 200
    assert live_me(live, gt)["wallet"] == {"free": 500, "paid": 0, "hold": 0}
    assert requests.get(live + "/api/v1/parties/%s" % code).status_code == 404


def test_bad_token_and_unknown_party_are_rejected():
    with c.websocket_connect("/ws/v1/party/ZZZZZZ?token=nope") as ws:
        assert ws.receive_json()["t"] == "error"
