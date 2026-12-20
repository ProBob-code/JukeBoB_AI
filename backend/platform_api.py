"""
JukeBoBs platform API (v1): accounts, wallets, live parties, music search and song recognition.

Mounted by main.py under /api/v1 and /ws/v1. Everything external is configured with environment
variables (see .env.example); a feature whose keys are missing reports itself as off in
GET /api/v1/config instead of failing.

Live parties
------------
The host's device runs the party state machine (the same one the design prototype uses). Guests
send actions over the party WebSocket; the server stamps who sent each action, so nobody can act
as someone else, and relays it to the host. The host broadcasts the party state, which the server
keeps for anyone who joins later.

Coins
-----
The server is the only place a balance changes. A guest's bid is a *hold* the guest authorises
(checked against their balance when the bid goes out). The host can only *release* a hold or
*charge* it once the song has been verified, and never for more than the guest held at that
party. Free coins are spent before paid coins and are tracked separately everywhere.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests
from fastapi import APIRouter, File, Header, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

DATA_FILE = Path(os.getenv("JUKEBOB_DATA") or (Path(__file__).parent / "data" / "platform.json"))
SIGNUP_GIFT = 500
TOKEN_DAYS = 30
CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

router = APIRouter()
log = logging.getLogger("jukebob.platform")


def env(name: str, default: str = "") -> str:
    return (os.getenv(name) or default).strip()


# ---------------------------------------------------------------- storage
class Store:
    """Small JSON-file store. Swap for Postgres (docs/06) before scaling past one server."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.RLock()
        self.data: Dict[str, Any] = {"users": {}, "emails": {}, "google": {}, "tokens": {}, "parties": {}}
        if path.exists():
            try:
                self.data.update(json.loads(path.read_text(encoding="utf-8")))
            except Exception:
                pass

    def save(self) -> None:
        with self.lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            text = json.dumps(self.data, ensure_ascii=False)
            tmp.write_text(text, encoding="utf-8")
            # Windows: antivirus or a sync client (OneDrive) can hold the file for a moment
            for attempt in range(8):
                try:
                    os.replace(tmp, self.path)
                    return
                except PermissionError:
                    time.sleep(0.05 * (attempt + 1))
            self.path.write_text(text, encoding="utf-8")
            try:
                tmp.unlink()
            except OSError:
                pass


db = Store(DATA_FILE)


# ---------------------------------------------------------------- accounts
def staff_emails() -> List[str]:
    return [e.strip().lower() for e in env("ADMIN_EMAILS").split(",") if e.strip()]


def new_user(name: str, email: str) -> Dict[str, Any]:
    uid = "u_" + secrets.token_hex(8)
    now = int(time.time())
    return {
        "id": uid, "name": name.strip()[:24] or "Guest", "email": email.lower(), "color": "#FF2E88",
        "city": "Bangalore", "tastes": [], "upi": "", "created": now, "setup": False,
        "free": SIGNUP_GIFT, "paid": 0, "holds": {},
        "ledger": [{"t": now, "text": "Welcome gift from JukeBoBs", "amt": "+%d free" % SIGNUP_GIFT, "kind": "free"}],
        "stats": {"hosted": 0, "joined": 0, "requests": 0, "bids_won": 0},
        "cred_free": 0, "earn_free": 0, "earn_paid": 0, "parties": [],
    }


def public_user(u: Dict[str, Any]) -> Dict[str, Any]:
    held = sum(u.get("holds", {}).values())
    return {
        "id": u["id"], "name": u["name"], "email": u["email"], "color": u.get("color", "#FF2E88"),
        "city": u.get("city", "Bangalore"), "tastes": u.get("tastes", []), "upi": u.get("upi", ""),
        "setup": u.get("setup", False), "since": u.get("created", 0),
        "wallet": {"free": u["free"], "paid": u["paid"], "hold": held},
        "ledger": u.get("ledger", [])[:30], "stats": u.get("stats", {}),
        "cred_free": u.get("cred_free", 0), "earn_free": u.get("earn_free", 0), "earn_paid": u.get("earn_paid", 0),
        "parties": u.get("parties", [])[:10], "staff": bool(u["email"]) and u["email"] in staff_emails(), "google": bool(u.get("google")), "pass": bool(u.get("keyh")),
    }


def issue_token(uid: str) -> str:
    tok = secrets.token_urlsafe(32)
    with db.lock:
        db.data["tokens"][tok] = {"uid": uid, "exp": int(time.time()) + TOKEN_DAYS * 86400}
        db.save()
    return tok


def user_for(token: Optional[str]) -> Optional[Dict[str, Any]]:
    if not token:
        return None
    if token.lower().startswith("bearer "):
        token = token[7:]
    t = db.data["tokens"].get(token)
    if not t or t["exp"] < time.time():
        return None
    return db.data["users"].get(t["uid"])


def need_user(authorization: Optional[str]) -> Dict[str, Any]:
    u = user_for(authorization)
    if not u:
        raise HTTPException(401, "Please sign in again.")
    return u


def add_ledger(u: Dict[str, Any], text: str, amt: str, kind: str) -> None:
    u.setdefault("ledger", []).insert(0, {"t": int(time.time()), "text": text, "amt": amt, "kind": kind})
    del u["ledger"][60:]


# ---------------------------------------------------------------- Party Pass
# Sign-up with no email or password: a name and a colour make the account, and the server
# hands back a Party Key (four words and four digits, about 45 bits) for signing in on
# another device. Only a hash of the key is stored. Google can be connected later to sync.
KEY_WORDS = (
    "amber anthem arcade atlas aura bass beacon beat bingo bloom blaze bongo boom bounce brass breeze "
    "bubble cactus candy canyon cedar chant charm chorus cider cinema citrus clap cloud clover cobalt "
    "comet coral cosmic crown crystal cymbal dance dash delta disco drift drum dune echo ember encore "
    "fable falcon fiesta flame flare flash flute fog forest fox frost funk galaxy gecko giant ginger "
    "glide glitter glow gold groove guitar harbor harp haze hero honey hoop horizon hype indigo iris "
    "island ivory jade jazz jelly jet jingle jolly jungle karma kite koala lagoon lantern laser lava "
    "lemon lilac lime lotus lucky lunar lyric magic mango maple marble meadow melody meteor mint mirror "
    "mocha moon mosaic motion nebula neon nova oasis ocean olive onyx opal orbit orchid otter panda "
    "papaya party pearl pepper piano pixel planet plum pulse quartz quest radio rain rapid raven reggae "
    "remix rhythm ripple river robin rocket rumba saffron salsa samba sapphire scarlet shadow shimmer "
    "siren sky solar sonic spark spice spiral splash spring star stereo storm strobe summer sunset "
    "swing tabla taco tango tempo thunder tiger topaz track treble tribe tulip tune turbo twist ukulele "
    "unity vapor velvet venus vinyl viola violet vista vivid voice volt waltz wave willow wind wonder "
    "yodel zebra zen zephyr zigzag zinc zing zoom"
).split()
_key_fails: Dict[str, List[float]] = {}


def new_party_key() -> str:
    words = [secrets.choice(KEY_WORDS) for _ in range(4)]
    return "-".join(words) + "-%04d" % secrets.randbelow(10000)


def norm_key(key: str) -> str:
    return "-".join(re.findall(r"[a-z]+|[0-9]+", (key or "").lower()))


def key_hash(key: str) -> str:
    return hashlib.sha256(("jukebob-party-key:" + norm_key(key)).encode()).hexdigest()


def set_party_key(u: Dict[str, Any]) -> str:
    """Give the user a fresh Party Key (the old one stops working). Call with db.lock held."""
    keys = db.data.setdefault("keys", {})
    if u.get("keyh"):
        keys.pop(u["keyh"], None)
    while True:
        key = new_party_key()
        h = key_hash(key)
        if h not in keys:
            break
    keys[h] = u["id"]
    u["keyh"] = h
    return key


def client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    return fwd.split(",")[0].strip() if fwd else (request.client.host if request.client else "?")


def key_limited(ip: str) -> bool:
    now = time.time()
    fails = [t for t in _key_fails.get(ip, []) if now - t < 600]
    _key_fails[ip] = fails
    return len(fails) >= 10


class PassIn(BaseModel):
    name: str
    color: Optional[str] = None


class KeyIn(BaseModel):
    key: str


class GoogleIn(BaseModel):
    credential: str


class ProfileIn(BaseModel):
    name: Optional[str] = None
    color: Optional[str] = None
    city: Optional[str] = None
    tastes: Optional[List[str]] = None
    upi: Optional[str] = None
    setup: Optional[bool] = None


@router.get("/api/v1/config")
def config():
    return {
        "google_client_id": env("GOOGLE_CLIENT_ID"),
        "youtube": bool(env("YOUTUBE_API_KEY")),
        "spotify": bool(env("SPOTIFY_CLIENT_ID") and env("SPOTIFY_CLIENT_SECRET")),
        "recognition": recognizer(),
        "payments": False,
        "public_url": env("PUBLIC_BASE_URL"),
    }


@router.post("/api/v1/auth/pass")
def party_pass(body: PassIn):
    name = body.name.strip()[:24]
    if not name:
        raise HTTPException(400, "Tell us the name guests should see.")
    with db.lock:
        u = new_user(name, "")
        if body.color and re.match(r"^#[0-9A-Fa-f]{6}$", body.color):
            u["color"] = body.color
        db.data["users"][u["id"]] = u
        key = set_party_key(u)
        db.save()
    return {"token": issue_token(u["id"]), "user": public_user(u), "new": True, "key": key}


@router.post("/api/v1/auth/key")
def key_login(body: KeyIn, request: Request):
    ip = client_ip(request)
    if key_limited(ip):
        raise HTTPException(429, "Too many tries. Wait 10 minutes and try again.")
    uid = db.data.get("keys", {}).get(key_hash(body.key)) if norm_key(body.key) else None
    u = db.data["users"].get(uid) if uid else None
    if not u:
        _key_fails.setdefault(ip, []).append(time.time())
        raise HTTPException(401, "That Party Key doesn't match an account. Check the words and the number.")
    return {"token": issue_token(u["id"]), "user": public_user(u), "new": False}


@router.post("/api/v1/me/key")
def new_key(authorization: Optional[str] = Header(None)):
    u = need_user(authorization)
    with db.lock:
        key = set_party_key(u)
        db.save()
    return {"key": key, "user": public_user(u)}


def verify_google(credential: str) -> Dict[str, Any]:
    cid = env("GOOGLE_CLIENT_ID")
    if not cid:
        raise HTTPException(503, "Google sign-in is not set up yet.")
    try:
        r = requests.get("https://oauth2.googleapis.com/tokeninfo", params={"id_token": credential}, timeout=10)
        info = r.json()
    except Exception:
        raise HTTPException(502, "Could not reach Google. Try again.")
    if r.status_code != 200 or info.get("aud") != cid or info.get("iss") not in ("accounts.google.com", "https://accounts.google.com"):
        raise HTTPException(401, "Google sign-in failed.")
    if str(info.get("email_verified")).lower() != "true":
        raise HTTPException(401, "Verify your Google email first.")
    return info


@router.post("/api/v1/me/google")
def link_google(body: GoogleIn, authorization: Optional[str] = Header(None)):
    u = need_user(authorization)
    info = verify_google(body.credential)
    sub, email = info["sub"], info.get("email", "").lower()
    with db.lock:
        other = db.data["google"].get(sub) or (db.data["emails"].get(email) if email else None)
        if other and other != u["id"]:
            raise HTTPException(409, "That Google account already has its own JukeBoBs account. Sign out and use Continue with Google to open it.")
        if u.get("google") and u["google"] != sub:
            raise HTTPException(409, "This account is already connected to a different Google account.")
        u["google"] = sub
        u["picture"] = info.get("picture", "")
        if email:
            if u.get("email") and u["email"] != email:
                db.data["emails"].pop(u["email"], None)
            u["email"] = email
            db.data["emails"][email] = u["id"]
        db.data["google"][sub] = u["id"]
        db.save()
    return {"user": public_user(u)}


@router.post("/api/v1/auth/google")
def google_login(body: GoogleIn):
    info = verify_google(body.credential)
    sub, email = info["sub"], info.get("email", "").lower()
    new = False
    with db.lock:
        uid = db.data["google"].get(sub) or db.data["emails"].get(email)
        u = db.data["users"].get(uid) if uid else None
        if not u:
            u = new_user(info.get("given_name") or info.get("name") or email.split("@")[0], email)
            db.data["users"][u["id"]] = u
            db.data["emails"][email] = u["id"]
            new = True
        u["google"] = sub
        u["picture"] = info.get("picture", "")
        db.data["google"][sub] = u["id"]
        db.save()
    return {"token": issue_token(u["id"]), "user": public_user(u), "new": new or not u.get("setup")}


@router.post("/api/v1/auth/logout")
def logout(authorization: Optional[str] = Header(None)):
    tok = (authorization or "")[7:] if (authorization or "").lower().startswith("bearer ") else authorization
    with db.lock:
        db.data["tokens"].pop(tok or "", None)
        db.save()
    return {"ok": True}


@router.get("/api/v1/me")
def me(authorization: Optional[str] = Header(None)):
    return {"user": public_user(need_user(authorization))}


@router.patch("/api/v1/me")
def update_me(body: ProfileIn, authorization: Optional[str] = Header(None)):
    u = need_user(authorization)
    with db.lock:
        if body.name is not None and body.name.strip():
            u["name"] = body.name.strip()[:24]
        if body.color and re.match(r"^#[0-9A-Fa-f]{6}$", body.color):
            u["color"] = body.color
        if body.city is not None:
            u["city"] = body.city[:40]
        if body.tastes is not None:
            u["tastes"] = [t[:30] for t in body.tastes][:20]
        if body.upi is not None:
            u["upi"] = body.upi.strip()[:60]
        if body.setup is not None:
            u["setup"] = bool(body.setup)
        db.save()
    return {"user": public_user(u)}


@router.post("/api/v1/wallet/topup")
def topup(authorization: Optional[str] = Header(None)):
    need_user(authorization)
    # Paid coins are real money: they are only ever added by a verified payment-gateway webhook.
    raise HTTPException(501, "Buying coins opens once payments are set up.")


# ---------------------------------------------------------------- music search
_spotify = {"token": "", "exp": 0.0}
COLORS = ["#FF2E88", "#2EE6FF", "#7A3CFF", "#FF6A1A", "#FFDE59", "#2563FF", "#A3E635"]


def color_for(key: str) -> str:
    return COLORS[int(hashlib.md5(key.encode()).hexdigest(), 16) % len(COLORS)]


def iso_dur(s: str) -> int:
    m = re.match(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", s or "")
    if not m:
        return 0
    h, mi, se = (int(x) if x else 0 for x in m.groups())
    return h * 3600 + mi * 60 + se


def yt_search(q: str, n: int) -> List[Dict[str, Any]]:
    key = env("YOUTUBE_API_KEY")
    r = requests.get("https://www.googleapis.com/youtube/v3/search", timeout=10, params={
        "part": "snippet", "q": q, "type": "video", "videoCategoryId": "10", "maxResults": n,
        "safeSearch": "moderate", "regionCode": env("YOUTUBE_REGION", "IN"), "key": key})
    r.raise_for_status()
    items = r.json().get("items", [])
    ids = [i["id"]["videoId"] for i in items if i.get("id", {}).get("videoId")]
    durs: Dict[str, int] = {}
    if ids:
        v = requests.get("https://www.googleapis.com/youtube/v3/videos", timeout=10,
                         params={"part": "contentDetails", "id": ",".join(ids), "key": key})
        if v.ok:
            durs = {x["id"]: iso_dur(x["contentDetails"]["duration"]) for x in v.json().get("items", [])}
    out = []
    for i in items:
        vid = i.get("id", {}).get("videoId")
        if not vid:
            continue
        sn = i["snippet"]
        title = re.sub(r"&#39;", "'", re.sub(r"&quot;", '"', re.sub(r"&amp;", "&", sn.get("title", ""))))
        artist = re.sub(r"\s*-\s*Topic$|VEVO$", "", sn.get("channelTitle", "")).strip()
        out.append({"id": "yt:" + vid, "t": title, "a": artist, "d": durs.get(vid, 0) or 210, "c": color_for(vid),
                    "thumb": (sn.get("thumbnails", {}).get("medium") or {}).get("url", ""),
                    "url": "https://music.youtube.com/watch?v=" + vid, "src": "youtube"})
    return out


def spotify_token() -> str:
    if _spotify["token"] and _spotify["exp"] > time.time() + 30:
        return _spotify["token"]
    basic = base64.b64encode((env("SPOTIFY_CLIENT_ID") + ":" + env("SPOTIFY_CLIENT_SECRET")).encode()).decode()
    r = requests.post("https://accounts.spotify.com/api/token", data={"grant_type": "client_credentials"},
                      headers={"Authorization": "Basic " + basic}, timeout=10)
    r.raise_for_status()
    j = r.json()
    _spotify.update(token=j["access_token"], exp=time.time() + j.get("expires_in", 3600))
    return _spotify["token"]


def sp_search(q: str, n: int) -> List[Dict[str, Any]]:
    r = requests.get("https://api.spotify.com/v1/search", timeout=10, params={"q": q, "type": "track", "limit": n, "market": env("SPOTIFY_MARKET", "IN")},
                     headers={"Authorization": "Bearer " + spotify_token()})
    r.raise_for_status()
    out = []
    for t in r.json().get("tracks", {}).get("items", []):
        imgs = t.get("album", {}).get("images", [])
        out.append({"id": "sp:" + t["id"], "t": t["name"], "a": ", ".join(a["name"] for a in t.get("artists", [])),
                    "d": round(t.get("duration_ms", 0) / 1000) or 210, "c": color_for(t["id"]),
                    "thumb": imgs[-1]["url"] if imgs else "", "url": t.get("external_urls", {}).get("spotify", ""),
                    "album": t.get("album", {}).get("name", ""), "src": "spotify"})
    return out


@router.get("/api/v1/music/search")
async def music_search(q: str = Query("", max_length=100), source: str = "auto", n: int = Query(8, ge=1, le=15)):
    q = q.strip()
    if not q:
        return {"items": [], "source": None}
    use_yt, use_sp = bool(env("YOUTUBE_API_KEY")), bool(env("SPOTIFY_CLIENT_ID") and env("SPOTIFY_CLIENT_SECRET"))
    if source == "spotify" and not use_sp:
        raise HTTPException(503, "Spotify search is not set up yet.")
    if source == "youtube" and not use_yt:
        raise HTTPException(503, "YouTube Music search is not set up yet.")
    if not use_yt and not use_sp:
        raise HTTPException(503, "Song search is not set up yet.")
    src = "spotify" if source == "spotify" or (source == "auto" and not use_yt) else "youtube"
    try:
        items = await asyncio.to_thread(sp_search if src == "spotify" else yt_search, q, n)
    except requests.HTTPError as e:
        raise HTTPException(502, "Search failed (%s). Check the API key and quota." % e.response.status_code)
    except requests.RequestException:
        raise HTTPException(502, "Search is unreachable right now.")
    return {"items": items, "source": src}


# ---------------------------------------------------------------- song recognition (audio fingerprint)
def recognizer() -> Optional[str]:
    if env("ACRCLOUD_HOST") and env("ACRCLOUD_ACCESS_KEY") and env("ACRCLOUD_ACCESS_SECRET"):
        return "acrcloud"
    if env("AUDD_API_TOKEN"):
        return "audd"
    return None


def acr_identify(audio: bytes) -> Optional[Dict[str, Any]]:
    host, key, secret = env("ACRCLOUD_HOST"), env("ACRCLOUD_ACCESS_KEY"), env("ACRCLOUD_ACCESS_SECRET")
    ts = str(int(time.time()))
    to_sign = "\n".join(["POST", "/v1/identify", key, "audio", "1", ts])
    sig = base64.b64encode(hmac.new(secret.encode(), to_sign.encode(), hashlib.sha1).digest()).decode()
    r = requests.post("https://%s/v1/identify" % host, timeout=20, files={"sample": ("clip", audio)}, data={
        "access_key": key, "data_type": "audio", "signature_version": "1", "signature": sig,
        "sample_bytes": str(len(audio)), "timestamp": ts})
    j = r.json()
    if j.get("status", {}).get("code") != 0:
        return None
    m = (j.get("metadata", {}).get("music") or [None])[0] or (j.get("metadata", {}).get("humming") or [None])[0]
    if not m:
        return None
    ext = m.get("external_metadata", {})
    return {"title": m.get("title", ""), "artist": ", ".join(a["name"] for a in m.get("artists", [])), "album": (m.get("album") or {}).get("name", ""),
            "score": int(m.get("score", 0)), "offset_ms": m.get("play_offset_ms", 0), "duration_ms": m.get("duration_ms", 0),
            "youtube": (ext.get("youtube") or {}).get("vid", ""), "spotify": ((ext.get("spotify") or {}).get("track") or {}).get("id", ""),
            "genre": ", ".join(g["name"] for g in m.get("genres", [])), "year": (m.get("release_date") or "")[:4]}


def audd_identify(audio: bytes) -> Optional[Dict[str, Any]]:
    r = requests.post("https://api.audd.io/", timeout=20, files={"file": ("clip", audio)},
                      data={"api_token": env("AUDD_API_TOKEN"), "return": "spotify"})
    j = r.json()
    res = j.get("result")
    if j.get("status") != "success" or not res:
        return None
    off = res.get("timecode", "0:00")
    mm, ss = (off.split(":") + ["0"])[:2]
    return {"title": res.get("title", ""), "artist": res.get("artist", ""), "album": res.get("album", ""), "score": 100,
            "offset_ms": (int(mm or 0) * 60 + int(ss or 0)) * 1000, "duration_ms": ((res.get("spotify") or {}).get("duration_ms") or 0),
            "youtube": "", "spotify": (res.get("spotify") or {}).get("id", ""), "genre": "", "year": (res.get("release_date") or "")[:4]}


@router.post("/api/v1/recognize")
async def recognize(audio: UploadFile = File(...), authorization: Optional[str] = Header(None)):
    need_user(authorization)
    which = recognizer()
    if not which:
        raise HTTPException(503, "Song recognition is not set up yet.")
    data = await audio.read()
    if len(data) > 5 * 1024 * 1024:
        raise HTTPException(413, "Clip too long.")
    t0 = time.time()
    try:
        match = await asyncio.to_thread(acr_identify if which == "acrcloud" else audd_identify, data)
    except requests.RequestException:
        raise HTTPException(502, "Recognition service is unreachable.")
    return {"match": match, "provider": which, "took": round(time.time() - t0, 2)}


# ---------------------------------------------------------------- live parties
class PartyIn(BaseModel):
    title: str
    mode: str = "jukebox"
    approve: bool = True
    bids: bool = True


class Room:
    def __init__(self, code: str):
        self.code = code
        self.host: Optional[WebSocket] = None
        self.guests: Dict[WebSocket, Dict[str, str]] = {}
        self.state: Optional[Dict[str, Any]] = None


rooms: Dict[str, Room] = {}


def room(code: str) -> Room:
    if code not in rooms:
        rooms[code] = Room(code)
    return rooms[code]


def party_or_404(code: str) -> Dict[str, Any]:
    p = db.data["parties"].get(code.upper())
    if not p or p.get("ended"):
        raise HTTPException(404, "No live party with that code.")
    return p


def wallet_of(u: Dict[str, Any]) -> Dict[str, int]:
    return {"free": u["free"], "paid": u["paid"], "hold": sum(u.get("holds", {}).values())}


@router.post("/api/v1/parties")
def create_party(body: PartyIn, authorization: Optional[str] = Header(None)):
    u = need_user(authorization)
    title = body.title.strip()[:40] or (u["name"] + "'s party")
    with db.lock:
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(6))
        while code in db.data["parties"]:
            code = "".join(secrets.choice(CODE_CHARS) for _ in range(6))
        db.data["parties"][code] = {"code": code, "title": title, "host": u["id"], "host_name": u["name"], "mode": body.mode,
                                    "approve": body.approve, "bids": body.bids, "created": int(time.time()), "members": {}, "ended": False}
        u["stats"]["hosted"] = u["stats"].get("hosted", 0) + 1
        u.setdefault("parties", []).insert(0, {"code": code, "t": title, "role": "host", "at": int(time.time())})
        db.save()
    return {"party": public_party(db.data["parties"][code])}


def public_party(p: Dict[str, Any]) -> Dict[str, Any]:
    return {"code": p["code"], "title": p["title"], "host_name": p["host_name"], "mode": p.get("mode", "jukebox"),
            "approve": p.get("approve", True), "bids": p.get("bids", True), "guests": len(p.get("members", {})),
            "live": bool(rooms.get(p["code"]) and rooms[p["code"]].host)}


@router.get("/api/v1/parties/{code}")
def get_party(code: str):
    return {"party": public_party(party_or_404(code))}


@router.post("/api/v1/parties/{code}/end")
async def end_party(code: str, authorization: Optional[str] = Header(None)):
    u = need_user(authorization)
    p = party_or_404(code)
    if p["host"] != u["id"]:
        raise HTTPException(403, "Only the host can end the party.")
    with db.lock:
        p["ended"] = True
        for uid in list(p.get("members", {}).values()):
            m = db.data["users"].get(uid)
            if not m:
                continue
            keys = [k for k in m.get("holds", {}) if k.split(":")[0] == p["code"]]
            for k in keys:
                m["holds"].pop(k, None)
            if keys:
                add_ledger(m, "Party ended · hold released", "0 spent", "refund")
        db.save()
    r = rooms.pop(p["code"], None)
    if r:
        for ws in list(r.guests):
            try:
                await ws.send_json({"t": "ended"})
            except Exception:
                pass
    return {"ok": True}


def hold_key(p: Dict[str, Any], rnd: Any) -> str:
    """Holds are per party and bid round: a guest can hold a won slot and bid again next round."""
    try:
        return "%s:%d" % (p["code"], int(rnd))
    except (TypeError, ValueError):
        return "%s:0" % p["code"]


async def send(ws: Optional[WebSocket], msg: Dict[str, Any]) -> None:
    if ws is None:
        return
    try:
        await ws.send_json(msg)
    except Exception:
        pass


async def push_wallet(r: Room, uid: str) -> None:
    u = db.data["users"].get(uid)
    if not u:
        return
    for ws, info in list(r.guests.items()):
        if info["uid"] == uid:
            await send(ws, {"t": "wallet", "wallet": wallet_of(u)})


@router.websocket("/ws/v1/party/{code}")
async def party_socket(ws: WebSocket, code: str, token: str = ""):
    await ws.accept()
    u = user_for(token)
    p = db.data["parties"].get(code.upper())
    if not u or not p or p.get("ended"):
        await ws.send_json({"t": "error", "msg": "Sign in again." if not u else "No live party with that code."})
        await ws.close()
        return
    r = room(p["code"])
    is_host = p["host"] == u["id"]
    if is_host:
        old = r.host
        r.host = ws
        if old and old is not ws:
            await send(old, {"t": "replaced"})
        members = []
        for handle, uid in p.get("members", {}).items():
            m = db.data["users"].get(uid)
            if m:
                members.append({"who": handle, "wallet": wallet_of(m), "color": m.get("color")})
        await ws.send_json({"t": "hello", "role": "host", "me": p["host_name"], "party": public_party(p), "members": members, "state": r.state})
    else:
        with db.lock:
            handle = next((h for h, uid in p["members"].items() if uid == u["id"]), None)
            if not handle:
                base, handle, i = u["name"], u["name"], 2
                taken = set(p["members"]) | {p["host_name"], "Host", "AI", "JukeBoBs", "JukeBoB", "*"}
                while handle in taken:
                    handle = "%s %d" % (base, i)
                    i += 1
                p["members"][handle] = u["id"]
                u["stats"]["joined"] = u["stats"].get("joined", 0) + 1
                u.setdefault("parties", []).insert(0, {"code": p["code"], "t": p["title"], "role": "guest", "at": int(time.time()), "host": p["host_name"]})
                db.save()
        r.guests[ws] = {"uid": u["id"], "who": handle}
        await ws.send_json({"t": "hello", "role": "guest", "me": handle, "party": public_party(p), "wallet": wallet_of(u), "state": r.state})
        await send(r.host, {"t": "join", "who": handle, "wallet": wallet_of(u), "color": u.get("color")})
    try:
        while True:
            try:
                m = await ws.receive_json()
            except (ValueError, TypeError):
                continue  # not JSON: ignore it
            if not isinstance(m, dict):
                continue
            t = m.get("t")
            try:
                if is_host:
                    if t == "state" and isinstance(m.get("s"), dict):
                        r.state = m["s"]
                        for g in list(r.guests):
                            await send(g, {"t": "state", "s": r.state})
                    elif t in ("release", "charge"):
                        await host_coins(r, p, u, m)
                elif t == "act":
                    await guest_act(r, p, u, ws, m)
            except WebSocketDisconnect:
                raise
            except Exception:
                log.exception("party %s: could not handle %r", p["code"], t)
    except WebSocketDisconnect:
        pass
    except RuntimeError:
        pass  # socket already closed
    finally:
        if is_host and r.host is ws:
            r.host = None
        r.guests.pop(ws, None)


async def guest_act(r: Room, p: Dict[str, Any], u: Dict[str, Any], ws: WebSocket, m: Dict[str, Any]) -> None:
    name = str(m.get("name", ""))[:20]
    a = m.get("a") if isinstance(m.get("a"), dict) else {}
    who = r.guests.get(ws, {}).get("who")
    if not who or not re.match(r"^[a-zA-Z]+$", name):
        return
    if r.host is None:
        await send(ws, {"t": "error", "msg": "The host is offline. Try again in a moment."})
        return
    a["who"] = who  # the server decides who sent it
    if name == "bid":
        try:
            amt = int(a.get("amt", 0))
        except (TypeError, ValueError):
            return
        key = hold_key(p, a.get("round"))
        with db.lock:
            holds = u.setdefault("holds", {})
            other = sum(v for k, v in holds.items() if k != key)
            ok = 0 < amt <= u["free"] + u["paid"] - other
            if ok:
                holds[key] = amt
                add_ledger(u, "Bid at %s · held, not spent" % p["title"], "%d on hold" % amt, "hold")
                db.save()
        if not ok:
            await send(ws, {"t": "error", "msg": "Not enough coins for that bid."})
            return
        await push_wallet(r, u["id"])
    elif name == "refill":
        await send(ws, {"t": "error", "msg": "Buying coins opens once payments are set up."})
        return
    await send(r.host, {"t": "act", "name": name, "a": a})


async def host_coins(r: Room, p: Dict[str, Any], host: Dict[str, Any], m: Dict[str, Any]) -> None:
    uid = p.get("members", {}).get(str(m.get("who", "")))
    g = db.data["users"].get(uid) if uid else None
    if not g:
        return
    try:
        amt = max(0, int(m.get("amt", 0)))
    except (TypeError, ValueError):
        return
    song = str(m.get("song", ""))[:80]
    key = hold_key(p, m.get("round"))
    with db.lock:
        held = g.setdefault("holds", {}).get(key, 0)
        if m["t"] == "release":
            left = max(0, held - amt)
            if left:
                g["holds"][key] = left
            else:
                g["holds"].pop(key, None)
            if held:
                add_ledger(g, "Refund · %s" % (song or p["title"]), "+%d back" % min(held, amt), "refund")
        else:
            amt = min(amt, held)
            if not amt:
                return
            use_free = min(g["free"], amt)
            use_paid = amt - use_free
            g["free"] -= use_free
            g["paid"] -= use_paid
            left = held - amt
            if left:
                g["holds"][key] = left
            else:
                g["holds"].pop(key, None)
            g["stats"]["bids_won"] = g["stats"].get("bids_won", 0) + 1
            add_ledger(g, "Played: %s · AI heard 30 s" % song, "−%d free%s" % (use_free, " −%d paid" % use_paid if use_paid else ""), "spent")
            host["cred_free"] = host.get("cred_free", 0) + use_free
            host["earn_free"] = host.get("earn_free", 0) + use_free
            host["earn_paid"] = host.get("earn_paid", 0) + use_paid
        db.save()
    await push_wallet(r, g["id"])


# ---------------------------------------------------------------- admin
@router.get("/api/v1/admin/overview")
def admin_overview(authorization: Optional[str] = Header(None)):
    u = need_user(authorization)
    if u["email"] not in staff_emails():
        raise HTTPException(403, "Staff only.")
    live = [c for c, r in rooms.items() if r.host]
    parties = [public_party(db.data["parties"][c]) for c in live if c in db.data["parties"]]
    return {"live_parties": len(live), "guests_online": sum(len(rooms[c].guests) for c in live), "users": len(db.data["users"]),
            "parties": parties, "coins_on_hold": sum(sum(x.get("holds", {}).values()) for x in db.data["users"].values())}
