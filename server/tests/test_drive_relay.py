"""The Google Drive relay: this server's API, answered through a Drive folder.

Driven against tests/drive_fake.py, which answers as Google's REST API does
according to its documentation — see the note at the top of that file.
"""

from __future__ import annotations

import base64
import json
import time
import uuid

import httpx
import pytest

from app.relay import gdrive, poller
from app.relay.gdrive import Client, Drive, DriveAuthError, Token

from .drive_fake import FakeGoogle

TOKEN = "Bearer test-token"
MEETING = {
    "schemaVersion": 1,
    "details": {"title": "Relay Sync", "date": "2026-12-03", "time": "09:00", "attendees": ["Ana"]},
    "cards": [],
    "recipients": [],
    "options": {"whisperModel": "large-v3-turbo", "emailMode": "home"},
}


@pytest.fixture()
def loopback(client):
    """The home PC's own browser, as test_admin.py builds it: /setup answers
    only a loopback peer. No `with` — the `client` fixture owns the lifespan."""
    from fastapi.testclient import TestClient

    from app.main import app

    return TestClient(app, base_url="http://127.0.0.1:8080", client=("127.0.0.1", 40100))


@pytest.fixture()
def google():
    return FakeGoogle()


@pytest.fixture()
def relay(client, google):
    """A Relay against the fake Google, running cycles on the app's own loop
    (the TestClient's portal), as the real loop runs inside the server."""
    from app.config import get_settings
    from app.main import app

    http = httpx.AsyncClient(transport=google.transport())
    drive = Drive(Client("id.apps.googleusercontent.com", "secret"), Token("fake-refresh"), http)
    r = poller.Relay(app, drive, get_settings(), boot="boot-now")

    def run():
        async def go():
            await r.cycle()
            await r.drain()
        client.portal.call(go)

    r.run = run
    yield r
    client.portal.call(http.aclose)


def ask(google, method, path, *, auth=TOKEN, body=None, form=None, files=None,
        query=None, deadline=None, v=poller.PROTOCOL):
    """Leave a request in the folder exactly as the laptop does."""
    rid = uuid.uuid4().hex
    req = {"v": v, "rid": rid, "method": method, "path": path}
    if auth:
        req["auth"] = auth
    if query:
        req["query"] = query
    if body is not None:
        req["json"] = body
    if form is not None:
        req["form"] = form
    if files:
        req["files"] = {}
        for field, (name, data, ctype) in files.items():
            fid = google.add(f"blob-{rid}-{name}", data, {"notation": "blob", "rid": rid},
                             mime=ctype)
            req["files"][field] = {"id": fid, "name": name, "type": ctype}
    req["deadline"] = deadline if deadline is not None else int((time.time() + 600) * 1000)
    google.add(f"req-{rid}.json", json.dumps(req).encode(), {"notation": "req", "rid": rid})
    return rid


def answer(google, rid):
    hits = [f for f in google.by_kind("res") if f["appProperties"].get("rid") == rid]
    assert len(hits) == 1, f"exactly one answer for {rid}, got {len(hits)}"
    doc = json.loads(hits[0]["content"])
    body = doc["body"]
    if doc["encoding"] == "base64":
        body = base64.b64decode(body)
    return doc["status"], body, doc


# ---- The round trip ------------------------------------------------------------


def test_a_request_left_in_the_folder_is_answered_and_cleared(relay, google):
    rid = ask(google, "GET", "/health")
    relay.run()
    status, body, doc = answer(google, rid)
    assert status == 200
    assert json.loads(body)["status"] == "ok" or "version" in json.loads(body)
    assert doc["contentType"].startswith("application/json")
    # The request is gone: the folder is a mailbox, not an archive.
    assert google.by_kind("req") == []


def test_the_laptops_token_is_checked_by_the_routes_themselves(relay, google):
    without = ask(google, "GET", "/jobs", auth=None)
    wrong = ask(google, "GET", "/jobs", auth="Bearer nope")
    right = ask(google, "GET", "/jobs", query={"limit": "5"})
    relay.run()
    assert answer(google, without)[0] == 401
    assert answer(google, wrong)[0] == 401
    assert answer(google, right)[0] == 200


def test_an_upload_through_drive_becomes_a_job_and_the_recording_is_deleted(relay, google, client):
    audio = b"RIFF" + b"\0" * 4096
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("meeting.wav", audio, "audio/wav")})
    relay.run()
    status, body, _ = answer(google, rid)
    assert status == 202, body
    job_id = json.loads(body)["id"]
    # The same job the network route would have made.
    seen = client.get(f"/jobs/{job_id}", headers={"Authorization": TOKEN}).json()
    assert seen["meeting"]["details"]["title"] == "Relay Sync"
    # The recording does not stay in the owner's Drive.
    assert google.by_kind("blob") == []


def test_a_job_can_be_followed_and_a_file_reaches_any_route(relay, google, client):
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    relay.run()
    job_id = json.loads(answer(google, rid)[1])["id"]
    poll = ask(google, "GET", f"/jobs/{job_id}")
    lost_pdf = ask(google, "POST", "/jobs/no-such-job/pdf",
                   files={"file": ("notes.pdf", b"%PDF-1.7", "application/pdf")})
    relay.run()
    assert json.loads(answer(google, poll)[1])["id"] == job_id
    # A file attached to a request other than the upload reaches its route too,
    # and the route's own answer comes back unchanged.
    assert answer(google, lost_pdf)[0] == 404


def test_an_answer_too_big_for_one_upload_goes_up_in_parts(google, monkeypatch, client):
    import asyncio

    from app.config import get_settings

    monkeypatch.setattr(gdrive, "_MULTIPART_MAX", 1024)
    monkeypatch.setattr(gdrive, "_CHUNK", 256 * 1024)
    big = {"detail": "x" * (600 * 1024)}
    rid = uuid.uuid4().hex

    async def go():
        async with httpx.AsyncClient(transport=google.transport()) as http:
            drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token("fake-refresh"), http)
            await poller.Relay(None, drive, get_settings())._answer(rid, 200, big)

    asyncio.run(go())
    status, body, _ = answer(google, rid)
    assert status == 200 and json.loads(body) == big
    assert sum(1 for m, p in google.calls if m == "PUT") == 3, "three 256 KiB parts"


# ---- What it refuses -------------------------------------------------------------


@pytest.mark.parametrize("method,path", [
    ("GET", "/setup/state"),
    ("GET", "/setup/connection-code"),
    ("POST", "/setup/save"),
    ("GET", "/admin/state"),
    ("GET", "/events"),
    ("GET", "/updates/laptop/latest.yml"),
    ("POST", "/setup/drive/connect"),
    ("GET", "/jobs/../setup/state"),
])
def test_only_the_laptops_own_routes_are_reachable(relay, google, method, path):
    rid = ask(google, method, path)
    relay.run()
    assert answer(google, rid)[0] == 403


def test_the_loopback_guard_would_still_refuse_setup(client):
    """Belt and braces: the in-process call comes from "drive-relay", so even
    a route that slipped past the allow-list could not read the token."""
    from app.main import app

    async def go():
        transport = httpx.ASGITransport(app=app, client=("drive-relay", 0))
        async with httpx.AsyncClient(transport=transport, base_url="http://drive-relay") as c:
            return (await c.get("/setup/state")).status_code

    assert client.portal.call(go) == 403


def test_every_laptop_route_is_on_the_allow_list():
    """The other direction: a route homeClient.js calls but the relay refuses
    would work at home and fail at work, which is the worst place to find out."""
    import pathlib
    import re

    js = (pathlib.Path(__file__).resolve().parents[2] / "app" / "src" / "main" / "homeClient.js").read_text()
    calls = re.findall(r"`\$\{(?:base|cfg\.serverUrl)\}(/[^`?]*)", js)
    assert calls, "homeClient.js calls no routes?"
    for raw in calls:
        path = re.sub(r"\$\{[^}]+\}", "abc123", raw)
        assert poller.allowed("GET", path) or poller.allowed("POST", path), raw


def test_a_request_found_after_the_laptop_gave_up_is_not_run(relay, google, client):
    stale = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
                files={"file": ("m.wav", b"RIFF", "audio/wav")},
                deadline=int((time.time() - 60) * 1000))
    before = len(client.get("/jobs", headers={"Authorization": TOKEN}).json().get("jobs", []))
    relay.run()
    assert answer(google, stale)[0] == 410
    after = len(client.get("/jobs", headers={"Authorization": TOKEN}).json().get("jobs", []))
    assert after == before, "a stale upload must not create a meeting"
    assert google.by_kind("blob") == []


def test_a_request_a_dead_run_had_claimed_is_answered_not_rerun(relay, google):
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF", "audio/wav")})
    req = google.by_kind("req")[0]
    req["appProperties"]["claimed"] = "boot-before"
    relay.run()
    status, body, _ = answer(google, rid)
    assert status == 503 and "restarted" in json.loads(body)["detail"]


def test_a_laptop_on_another_protocol_is_told_to_update(relay, google):
    rid = ask(google, "GET", "/health", v=99)
    relay.run()
    assert answer(google, rid)[0] == 400


# ---- Housekeeping ------------------------------------------------------------------


def test_the_heartbeat_is_one_file_rewritten_in_place(relay, google, monkeypatch):
    relay.run()
    beats = google.by_kind("heartbeat")
    assert len(beats) == 1
    first = json.loads(beats[0]["content"])
    assert first["version"] and first["at"] > 0
    relay._beat_at = 0.0
    time.sleep(0.01)
    relay.run()
    beats = google.by_kind("heartbeat")
    assert len(beats) == 1
    assert json.loads(beats[0]["content"])["at"] >= first["at"]


def test_answers_nobody_collected_are_swept_after_an_hour(relay, google):
    from datetime import datetime, timedelta, timezone

    old = datetime.now(timezone.utc) - timedelta(hours=2)
    google.add("res-old.json", b"{}", {"notation": "res", "rid": "old"}, created=old)
    google.add("blob-old", b"x", {"notation": "blob", "rid": "old"}, created=old)
    fresh = google.add("res-new.json", b"{}", {"notation": "res", "rid": "new"},
                       created=datetime.now(timezone.utc))
    relay.run()
    left = {f["id"] for f in google.by_kind("res")} | {f["id"] for f in google.by_kind("blob")}
    assert left == {fresh}


def test_the_answer_to_an_upload_outlives_the_sweep(relay, google):
    """The laptop may stay shut for days after sending a recording; the answer
    holds the job id, and without it the laptop never finds its meeting."""
    from datetime import datetime, timedelta, timezone

    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    health = ask(google, "GET", "/health")
    relay.run()
    days_ago = datetime.now(timezone.utc) - timedelta(days=3)
    for f in google.by_kind("res"):
        f["createdTime"] = days_ago.isoformat().replace("+00:00", "Z")
    relay._swept_at = 0.0
    relay.run()
    left = {f["appProperties"]["rid"] for f in google.by_kind("res")}
    assert left == {rid}, "the upload's answer stays; the health check's goes"
    assert google.by_kind("res")[0]["appProperties"]["keep"] == "job"
    assert health not in left
    # …but not for ever.
    for f in google.by_kind("res"):
        f["createdTime"] = (datetime.now(timezone.utc) - timedelta(days=31)).isoformat().replace("+00:00", "Z")
    relay._swept_at = 0.0
    relay.run()
    assert google.by_kind("res") == []


def test_a_request_withdrawn_before_the_claim_is_skipped(relay, google, monkeypatch):
    """The laptop took it back between the server's list and its claim: the
    claim 404s, and the rest of the cycle still runs."""
    gone = ask(google, "GET", "/health")
    kept = ask(google, "GET", "/health")
    real = relay.drive.set_props

    async def racing(fid, props):
        if google.files[fid]["appProperties"].get("rid") == gone:
            del google.files[fid]
        return await real(fid, props)

    monkeypatch.setattr(relay.drive, "set_props", racing)
    relay.run()
    assert answer(google, kept)[0] == 200
    assert not [f for f in google.by_kind("res") if f["appProperties"]["rid"] == gone]


def test_an_upload_left_while_the_server_slept_is_still_run(relay, google):
    """Hours old by the time this machine wakes, and still wanted: the sweep
    must not take a recording whose request is waiting."""
    from datetime import datetime, timedelta, timezone

    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")},
              deadline=int((time.time() + 86400) * 1000))
    hours_ago = (datetime.now(timezone.utc) - timedelta(hours=5)).isoformat().replace("+00:00", "Z")
    for f in google.files.values():
        f["createdTime"] = hours_ago
    relay.run()
    assert answer(google, rid)[0] == 202


def test_both_ends_share_one_notation_folder(relay, google):
    rid = ask(google, "GET", "/health")
    relay.run()
    roots = google.by_kind("root")
    assert len(roots) == 1 and roots[0]["mimeType"] == gdrive.FOLDER_MIME
    res = [f for f in google.by_kind("res") if f["appProperties"]["rid"] == rid][0]
    assert res["parents"] == [roots[0]["id"]]


# ---- The sign-in --------------------------------------------------------------------


def test_a_revoked_sign_in_says_what_to_do(google):
    import asyncio

    async def go():
        http = httpx.AsyncClient(transport=google.transport())
        drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token("revoked"), http)
        try:
            await drive.find({"notation": "req"})
        finally:
            await http.aclose()

    with pytest.raises(DriveAuthError) as err:
        asyncio.run(go())
    msg = str(err.value)
    assert "Connect Google Drive again" in msg
    assert "In production" in msg  # the seven-day Testing expiry, named


def test_the_client_file_is_read_as_google_gives_it():
    installed = json.dumps({"installed": {
        "client_id": "123-abc.apps.googleusercontent.com", "client_secret": "GOCSPX-x",
        "redirect_uris": ["http://localhost"],
    }})
    c = gdrive.parse_client(installed)
    assert c.client_id.startswith("123-") and c.client_secret == "GOCSPX-x"
    with pytest.raises(ValueError, match="Desktop app"):
        gdrive.parse_client(json.dumps({"web": {"client_id": "x", "client_secret": "y"}}))
    with pytest.raises(ValueError):
        gdrive.parse_client("not json")
    with pytest.raises(ValueError):
        gdrive.parse_client(json.dumps({"installed": {"client_id": "nope"}}))


def test_the_sign_in_asks_only_for_its_own_files_and_the_address():
    url = gdrive.auth_url(Client("id.apps.googleusercontent.com", "s"),
                          "http://127.0.0.1:5555/", "st", "ch")
    from urllib.parse import parse_qs, urlparse

    q = parse_qs(urlparse(url).query)
    assert q["scope"] == ["openid email https://www.googleapis.com/auth/drive.file"]
    assert q["code_challenge_method"] == ["S256"] and q["state"] == ["st"]
    assert q["access_type"] == ["offline"]
    assert q["redirect_uri"] == ["http://127.0.0.1:5555/"]


def test_the_dashboard_sign_in_round_trip(loopback, monkeypatch):
    from urllib.parse import parse_qs, urlparse

    from app.config import get_settings
    from app.setup import drive as setup_drive

    settings = get_settings()
    gdrive.clear_token(settings)
    client_file = json.dumps({"installed": {
        "client_id": "9-x.apps.googleusercontent.com", "client_secret": "GOCSPX-y"}})
    r = loopback.post("/setup/drive/client", json={"clientJson": client_file})
    assert r.status_code == 200 and r.json()["clientSaved"] and not r.json()["signedIn"]

    seen = {}

    def fake_exchange(client, code, verifier, redirect_uri, http=None):
        seen.update(code=code, verifier=verifier, redirect=redirect_uri)
        return Token("new-refresh", "owner@example.com")

    monkeypatch.setattr(gdrive, "exchange_code", fake_exchange)
    auth = loopback.post("/setup/drive/connect").json()["authUrl"]
    q = parse_qs(urlparse(auth).query)
    redirect, state = q["redirect_uri"][0], q["state"][0]
    assert redirect.startswith("http://127.0.0.1:")

    # A stranger's link to the listener is refused and changes nothing.
    assert httpx.get(f"{redirect}?code=evil&state=wrong").status_code == 400
    assert gdrive.load_token(settings) is None

    # Google sends the browser back with the code.
    back = httpx.get(f"{redirect}?code=the-code&state={state}")
    assert back.status_code == 200 and "owner@example.com" in back.text
    assert seen["code"] == "the-code" and seen["redirect"] == redirect
    st = loopback.get("/setup/drive").json()
    assert st["signedIn"] and st["email"] == "owner@example.com" and not st["signingIn"]

    loopback.post("/setup/drive/disconnect")
    assert gdrive.load_token(settings) is None
    setup_drive._stop_flow()


def test_drive_setup_is_loopback_only_and_not_mirrored(client):
    assert client.get("/setup/drive").status_code == 403
    assert client.post("/setup/drive/connect").status_code == 403
    assert client.get("/admin/drive", headers={"Authorization": TOKEN}).status_code == 404


def test_a_new_client_drops_the_old_sign_in(loopback):
    from app.config import get_settings

    settings = get_settings()
    gdrive.save_client(settings, Client("1-a.apps.googleusercontent.com", "s"))
    gdrive.save_token(settings, Token("r", "a@example.com"))
    loopback.post("/setup/drive/client", json={"clientJson": json.dumps(
        {"installed": {"client_id": "2-b.apps.googleusercontent.com", "client_secret": "t"}})})
    assert gdrive.load_token(settings) is None
