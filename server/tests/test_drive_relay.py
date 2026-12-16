"""The Google Drive relay: this server's API, answered through a Drive folder.

Driven against tests/drive_fake.py, which answers as Google's REST API does
according to its documentation — see the note at the top of that file.
"""

from __future__ import annotations

import asyncio
import base64
import json
import time
import uuid

import httpx
import pytest

from app.relay import gdrive, poller
from app.relay.gdrive import Client, Drive, DriveAuthError, DriveError, Token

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


def laptop_rid() -> str:
    """A request id as the laptop makes one (drive/relay.js newRid): the time
    in base 36, a dash, twelve hex digits."""
    n, digits, out = int(time.time() * 1000), "0123456789abcdefghijklmnopqrstuvwxyz", ""
    while n:
        n, r = divmod(n, 36)
        out = digits[r] + out
    return f"{out}-{uuid.uuid4().hex[:12]}"


def ask(google, method, path, *, auth=TOKEN, body=None, form=None, files=None,
        query=None, deadline=None, v=poller.PROTOCOL, rid=None):
    """Leave a request in the folder exactly as the laptop does."""
    rid = rid or laptop_rid()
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
    # Every call goes through call(what, route, {method, ...}); a method left
    # out is GET. Checked with ITS method: a GET allowed does not make the POST
    # to the same path reachable.
    #
    # The first argument may be a variable (mapTerms passes `what`), and the
    # method may be one too: until v0.27.1 this matched quoted words only, so
    # the map spellings' call was never looked at, was never allowed, and
    # answered 403 through Drive. A method that is a variable must be allowed
    # for every method the laptop sends there (GET, PUT and POST).
    calls = []
    for m in re.finditer(r"\bcall\(\s*(?:'[^']*'|[A-Za-z_]\w*),\s*(['`])(/[^'`?]*)\1", js):
        rest = js[m.end():m.end() + 400]
        opts = rest[: rest.find(");")] if ");" in rest else rest
        method = re.search(r"method:\s*'([A-Z]+)'", opts)
        if method:
            calls.append((method.group(1), m.group(2)))
        elif re.search(r"\bmethod\b", opts):
            calls += [(verb, m.group(2)) for verb in ("GET", "PUT", "POST")]
        else:
            calls.append(("GET", m.group(2)))
    # The test went vacuous once, when the calls changed shape: it must find
    # every route the laptop uses, not merely some.
    assert len(calls) >= 16, calls
    for method, raw in calls:
        path = re.sub(r"\$\{[^}]+\}", "abc123", raw)
        assert poller.allowed(method, path), f"{method} {raw}"
    assert {("POST", "/live/map"), ("POST", "/live/now"), ("POST", "/jobs"),
            ("PUT", "/live/terms"), ("POST", "/live/terms")} <= set(calls)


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
    status, body, doc = answer(google, rid)
    assert status == 503 and "restarted" in json.loads(body)["detail"]
    # Marked as the relay's own answer: a route's 503 means "switched off",
    # and the live loops would read a restart as the map being turned off.
    assert doc.get("relay") is True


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
    relay._beat_at = float("-inf")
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
    relay._swept_at = float("-inf")
    relay.run()
    left = {f["appProperties"]["rid"] for f in google.by_kind("res")}
    assert left == {rid}, "the upload's answer stays; the health check's goes"
    assert google.by_kind("res")[0]["appProperties"]["keep"] == "job"
    assert health not in left
    # …but not for ever.
    for f in google.by_kind("res"):
        f["createdTime"] = (datetime.now(timezone.utc) - timedelta(days=31)).isoformat().replace("+00:00", "Z")
    relay._swept_at = float("-inf")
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


def test_a_claim_whose_reply_was_lost_is_run_not_called_a_restart(relay, google, client, monkeypatch):
    """Google applied the claim and the reply never came back. The next cycle
    found this run's own claim with no record of it, and answered 503
    "restarted" — deleting a recording nothing had gone wrong with."""
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    real = relay.drive.set_props
    lost = []

    async def reply_lost(fid, props):
        await real(fid, props)
        if not lost:
            lost.append(fid)
            raise DriveError("Google Drive did not answer (connection reset)", 0)

    monkeypatch.setattr(relay.drive, "set_props", reply_lost)
    relay.run()
    assert lost and not google.by_kind("res"), "nothing answered while the claim was in doubt"
    relay.run()
    status, body, _ = answer(google, rid)
    assert status == 202, body
    assert not google.by_kind("blob"), "the recording was used, then cleared"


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


def test_a_listing_google_gives_in_short_pages_is_read_to_its_end(relay, google, client):
    """files.list: "The service may return fewer than this value", and the
    list ends only where nextPageToken is absent. Read as one page, a first
    page that came back empty made the sweep delete the recording of an upload
    still waiting, and its request was then answered 502."""
    from datetime import datetime, timedelta, timezone

    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")},
              deadline=int((time.time() + 86400) * 1000))
    hours_ago = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat().replace("+00:00", "Z")
    for f in google.files.values():
        f["createdTime"] = hours_ago
    google.empty_pages = 3  # each of the sweep's three listings

    async def sweep():
        await relay._sweep()
    client.portal.call(sweep)
    assert google.by_kind("blob"), "the recording of a waiting request was swept"
    relay.run()
    assert answer(google, rid)[0] == 202

    rids = [ask(google, "GET", "/health") for _ in range(3)]
    google.page_max = 1
    relay.run()
    assert [answer(google, r)[0] for r in rids] == [200, 200, 200], "one run answers every page"


def test_a_sign_in_lost_before_the_route_ran_leaves_the_recording_waiting(relay, google):
    """SETUP_DRIVE: while the home PC is signed out, "the recording waits
    safely in Drive". Found by review: a sign-in lost mid-request was answered
    502 once the owner reconnected, deleting a recording that never ran."""
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 4096, "audio/wav")})
    real = relay.drive.read

    async def signed_out_then_read(fid):
        google.refresh_tokens.clear()  # Google signs the server out...
        relay.drive._expires = 0  # ...as the hour's token falls due
        relay.drive.read = real
        return await real(fid)

    relay.drive.read = signed_out_then_read
    relay.run()
    assert not google.by_kind("res"), "no answer while signed out"
    assert google.by_kind("blob") and google.by_kind("req"), "the recording waits"
    google.refresh_tokens.add("new-refresh")  # Connect Google Drive again
    relay.use(Drive(Client("id.apps.googleusercontent.com", "secret"), Token("new-refresh"), relay.drive.http))
    relay.run()
    assert answer(google, rid)[0] == 202, "run once signed in again"


def test_an_answer_written_without_reading_its_request_is_kept_like_an_uploads(relay, google):
    """Unread, nobody knows it was an upload; swept after an hour, the laptop
    later said its notes were "probably being written"."""
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    req = next(f for f in google.by_kind("req") if f["appProperties"]["rid"] == rid)
    req["appProperties"]["claimed"] = "a-dead-run"
    google.fail("GET", req["id"] + r".*alt=media", 503, times=1)
    relay.run()
    assert answer(google, rid)[0] == 503
    res = next(f for f in google.by_kind("res") if f["appProperties"].get("rid") == rid)
    assert res["appProperties"].get("keep") == "job"


def test_a_route_that_raises_is_the_routes_500_not_the_relays(relay, google, monkeypatch):
    from app.main import app

    def boom(*a, **k):
        raise RuntimeError("disk on fire")

    monkeypatch.setattr(app.state.store, "list", boom)
    rid = ask(google, "GET", "/jobs")
    relay.run()
    status, _body, doc = answer(google, rid)
    assert status == 500 and not doc.get("relay"), "as over the network: a plain 500 from the route"


def test_a_workspace_admins_block_is_a_lost_sign_in(google):
    import asyncio

    async def go():
        http = httpx.AsyncClient(transport=google.transport())
        drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token("admin-blocked"), http)
        try:
            await drive.find({"notation": "req"})
        finally:
            await http.aclose()

    with pytest.raises(DriveAuthError) as err:
        asyncio.run(go())
    assert "Workspace admin has blocked" in str(err.value)


def test_scratch_a_crash_left_mid_download_is_cleared_at_start(relay):
    from app.relay.poller import Relay

    stale = gdrive.drive_dir(relay.settings) / "incoming" / "dead"
    stale.mkdir(parents=True, exist_ok=True)
    (stale / "m.wav").write_bytes(b"RIFF" * 100)
    Relay(relay.app, relay.drive, relay.settings)
    assert not stale.exists()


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


# ---- Round-two review: what a file in the folder must never do ---------------------


@pytest.mark.parametrize("bad", ["../../victim", "/tmp/victim", "x" * 40, "mx80-abc/../.."])
def test_a_request_id_that_is_not_the_laptops_never_names_a_folder(relay, google, bad, tmp_path):
    """The relay used to make, fill and then DELETE drive/incoming/<rid>: an
    absolute or climbing id pointed that at any folder on the machine, before
    any token was checked."""
    victim = tmp_path / "victim"
    victim.mkdir()
    (victim / "keep.txt").write_text("still here")
    ask(google, "POST", "/jobs", auth=None, rid=bad.replace("/tmp/victim", str(victim)),
        form={"meeting": json.dumps(MEETING)}, files={"file": ("m.wav", b"RIFF", "audio/wav")})
    relay.run()
    assert (victim / "keep.txt").read_text() == "still here"
    assert google.by_kind("req") == [], "dropped, not left to be tried again"
    assert google.by_kind("res") == [], "no answer to an id the laptop never made"


def test_nothing_is_downloaded_for_a_request_without_the_token(relay, google):
    rid = ask(google, "POST", "/jobs", auth="Bearer wrong", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"x" * 1000, "audio/wav")})
    blob = google.by_kind("blob")[0]["id"]
    relay.run()
    assert answer(google, rid)[0] == 401
    assert ("GET", f"/drive/v3/files/{blob}") not in google.calls, "the attachment was never fetched"
    assert google.by_kind("blob") == [], "and it is cleared all the same"


def test_an_attachment_name_cannot_climb_out_of_its_scratch_folder(relay, google, client):
    from app.config import get_settings

    incoming = gdrive.drive_dir(get_settings()) / "incoming"
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("../../../escaped.wav", b"RIFF", "audio/wav")})
    relay.run()
    assert answer(google, rid)[0] == 202
    assert not (incoming.parent.parent / "escaped.wav").exists()
    assert not (incoming.parent / "escaped.wav").exists()


def test_the_allow_list_matches_whole_paths_only():
    assert poller.allowed("GET", "/health")
    assert not poller.allowed("GET", "/health\n")
    assert not poller.allowed("GET", "/jobs/abc\n/x")


def test_an_answer_that_cannot_be_written_is_retried_and_the_request_never_run_twice(
        relay, google, client, monkeypatch):
    """A lost answer left the meeting saying "waiting for the home PC" for
    ever: the request was deleted with nothing in Drive pointing at its job.
    And a request whose delete failed was run again by the same process."""
    monkeypatch.setattr(poller, "_ANSWER_TRIES", 1)
    relay.run()  # the heartbeat exists already: the failure below is the answer's
    before = len(client.get("/jobs", headers={"Authorization": TOKEN}).json().get("jobs", []))
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF", "audio/wav")})
    google.fail("POST", r"uploadType=multipart", 503, times=1)
    relay.run()
    assert google.by_kind("res") == []
    assert len(google.by_kind("req")) == 1, "kept until it is answered"
    google.fail("DELETE", r"/files/", 503, times=1)
    relay.run()
    status, body, _ = answer(google, rid)
    assert status == 202
    relay.run()
    relay.run()
    after = len(client.get("/jobs", headers={"Authorization": TOKEN}).json().get("jobs", []))
    assert after == before + 1, "one recording, one meeting"
    assert google.by_kind("req") == []
    assert len(google.by_kind("res")) == 1, "and one answer"


def test_answers_the_relay_writes_itself_are_marked(relay, google):
    rid = ask(google, "GET", "/health", v=99)
    relay.run()
    assert answer(google, rid)[2].get("relay") is True
    rid = ask(google, "GET", "/health")
    relay.run()
    assert "relay" not in answer(google, rid)[2], "a route's own answer is not"


def test_an_upload_to_drive_resumes_after_a_5xx_and_a_partial_chunk(google, monkeypatch, client):
    """Google's upload guide: resume after a 5xx or a dropped connection, from
    what its Range says it has."""
    from app.config import get_settings

    monkeypatch.setattr(gdrive, "_MULTIPART_MAX", 1024)
    monkeypatch.setattr(gdrive, "_CHUNK", 256 * 1024)

    async def fast(_s):
        return None

    monkeypatch.setattr(gdrive.asyncio, "sleep", fast)
    big = {"detail": "y" * (600 * 1024)}
    rid = laptop_rid()
    google.fail("PUT", r"upload_id", 503, times=1)
    google.partial_next = 100 * 1024

    async def go():
        async with httpx.AsyncClient(transport=google.transport()) as http:
            drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token("fake-refresh"), http)
            await poller.Relay(None, drive, get_settings())._answer(rid, 200, big)

    asyncio.run(go())
    status, body, _ = answer(google, rid)
    assert status == 200 and json.loads(body) == big


def test_a_new_sign_in_keeps_the_same_run_and_its_requests(relay):
    boot, inflight = relay.boot, relay.inflight
    relay.use(relay.drive)
    assert relay.boot == boot and relay.inflight is inflight


def test_a_binned_notation_folder_is_replaced(relay, google):
    relay.run()
    old = google.by_kind("root")[0]["id"]
    google.trash(old)
    relay._swept_at = float("-inf")  # the next cycle looks the folder up again
    relay._beat_at = float("-inf")
    relay.run()
    live = [f for f in google.by_kind("root") if not f["trashed"]]
    assert len(live) == 1 and live[0]["id"] != old
    beat = [f for f in google.by_kind("heartbeat") if not f["trashed"]]
    assert beat and beat[0]["parents"] == [live[0]["id"]]


# ---- Google failing for a moment -------------------------------------------------


@pytest.fixture()
def no_waiting(monkeypatch):
    async def fast(_s):
        return None

    monkeypatch.setattr(gdrive.asyncio, "sleep", fast)


@pytest.fixture()
def small_reads(monkeypatch):
    """Read downloads 1 KiB at a time, so a break keeps what came before it
    (at the real 1 MiB, a test file would arrive in one piece)."""
    monkeypatch.setattr(gdrive, "_DOWNLOAD_PIECE", 1024)


def _blob_id(google, rid):
    return next(f["id"] for f in google.by_kind("blob") if f["appProperties"]["rid"] == rid)


def test_one_failed_download_does_not_cost_the_recording(relay, google, no_waiting):
    """Found by review: one 503 on the recording's download answered 502 and
    deleted the request and the recording — 600 MB to upload again, for a
    blip Google documents as passing."""
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 4096, "audio/wav")})
    google.fail("GET", _blob_id(google, rid) + r".*alt=media", 503, times=1)
    relay.run()
    assert answer(google, rid)[0] == 202


@pytest.mark.parametrize("status,reason", [(429, "rateLimitExceeded"), (403, "userRateLimitExceeded"),
                                           (500, "backendError")])
def test_a_download_waits_out_every_error_google_calls_passing(relay, google, no_waiting, status, reason):
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    google.fail("GET", _blob_id(google, rid) + r".*alt=media", status, times=2, reason=reason)
    relay.run()
    assert answer(google, rid)[0] == 202


def test_a_download_that_breaks_off_goes_on_from_where_it_got(relay, google, no_waiting):
    audio = b"RIFF" + bytes(range(256)) * 64
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    google.break_download = (_blob_id(google, rid), 5000)
    got = {}
    real = relay.drive.download

    async def spy(fid, dest):
        n = await real(fid, dest)
        got["bytes"] = dest.read_bytes()
        return n

    relay.drive.download = spy
    relay.run()
    assert answer(google, rid)[0] == 202
    assert got["bytes"] == audio, "whole, and in order"


def test_google_failing_for_minutes_is_waited_out_then_reported(relay, google, no_waiting, monkeypatch):
    """At least six cycles AND five minutes. Found by review: a claimed
    request puts the poller on its 5-second cycle, so six cycles alone gave a
    Google outage about 25 seconds before the recording was given up."""
    clock = [1000.0]
    monkeypatch.setattr(poller, "_clock", lambda: clock[0])
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    google.fail("GET", _blob_id(google, rid) + r".*alt=media", 503, times=10_000)
    for _ in range(poller.AGAIN_TRIES * 3):  # many quick cycles: not yet
        relay.run()
        clock[0] += poller.POLL_ACTIVE_SEC
        assert not [f for f in google.by_kind("res") if f["appProperties"].get("rid") == rid]
        assert google.by_kind("blob") and google.by_kind("req"), "nothing thrown away yet"
    clock[0] = 1000.0 + poller.AGAIN_MIN_SEC
    relay.run()
    status, body, doc = answer(google, rid)
    assert status == 502 and "kept failing" in json.loads(body)["detail"]
    assert doc.get("relay") is True


def test_one_failed_read_of_the_request_waits_for_the_next_cycle(relay, google):
    """The request file itself, before the route has run: one passing error
    there answered 502, and the answer deleted the recording with it."""
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    req = next(f["id"] for f in google.by_kind("req") if f["appProperties"]["rid"] == rid)
    google.fail("GET", req + r".*alt=media", 503, times=1)
    relay.run()
    assert not google.by_kind("res") and google.by_kind("blob"), "nothing answered, nothing thrown away"
    relay.run()
    assert answer(google, rid)[0] == 202


def test_a_dropped_connection_reading_the_request_waits_for_the_next_cycle(relay, google):
    """As a 503 does: no answer at all is as passing as a bad one."""
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    req = next(f["id"] for f in google.by_kind("req") if f["appProperties"]["rid"] == rid)
    google.fail("GET", req + r".*alt=media", 0, times=1)
    relay.run()
    assert not google.by_kind("res") and google.by_kind("blob"), "nothing answered, nothing thrown away"
    relay.run()
    assert answer(google, rid)[0] == 202


def test_a_download_goes_on_from_the_byte_it_reached(relay, google, no_waiting, small_reads):
    """Not from the start: a 600 MB recording on a home connection that
    drops every few minutes would never finish."""
    audio = b"RIFF" + bytes(range(256)) * 64
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    blob = _blob_id(google, rid)
    google.break_download = (blob, 5000)
    google.range_asks.clear()
    relay.run()
    assert answer(google, rid)[0] == 202
    assert "bytes=4096-" in google.range_asks, google.range_asks


def test_a_download_that_keeps_getting_further_is_never_given_up(relay, google, no_waiting, small_reads):
    """Only tries that get no further count: more breaks than the limit, each
    further along, still bring the whole recording."""
    audio = b"RIFF" + bytes(range(256)) * 256
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    blob = _blob_id(google, rid)
    google.break_downloads = [(blob, 3000)] * (gdrive._DOWNLOAD_TRIES + 2)  # 2 KiB kept each time
    got = {}
    real = relay.drive.download

    async def spy(fid, dest):
        n = await real(fid, dest)
        got["bytes"] = dest.read_bytes()
        return n

    relay.drive.download = spy
    relay.run()
    assert answer(google, rid)[0] == 202
    assert got["bytes"] == audio


def test_a_download_answered_whole_after_a_break_is_not_doubled(relay, google, no_waiting, small_reads):
    """A 200 to a ranged request is the whole file: what was written before
    is thrown away, not kept in front of a second copy."""
    audio = b"RIFF" + bytes(range(256)) * 64
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    google.break_download = (_blob_id(google, rid), 5000)
    google.ignore_range = True
    got = {}
    real = relay.drive.download

    async def spy(fid, dest):
        n = await real(fid, dest)
        got["bytes"] = dest.read_bytes()
        return n

    relay.drive.download = spy
    relay.run()
    assert answer(google, rid)[0] == 202
    assert got["bytes"] == audio


def test_a_download_that_is_not_the_file_is_refused(relay, google, no_waiting):
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    google.fail("GET", _blob_id(google, rid) + r".*alt=media", 302, times=1)
    relay.run()
    assert answer(google, rid)[0] == 502, "a redirect saved as the recording would be silence"


def test_a_request_listed_again_after_it_was_finished_is_not_run_again(relay, google, monkeypatch):
    """Drive's list can lag a delete. A finished request that shows up once
    more must not be taken for one a dead run left behind."""
    rid = ask(google, "GET", "/health")
    listed = []
    real = relay.drive.find

    async def find(props, **kw):
        out = await real(props, **kw)
        if props == {"notation": "req"}:
            if out:
                listed[:] = [dict(f, appProperties={**f["appProperties"], "claimed": relay.boot})
                             for f in out]
            elif listed:
                return listed
        return out

    monkeypatch.setattr(relay.drive, "find", find)
    relay.run()
    relay.run()
    assert answer(google, rid)[0] == 200  # exactly one answer


async def _upload_answer(google, rid, body):
    from app.config import get_settings

    async with httpx.AsyncClient(transport=google.transport()) as http:
        drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token("fake-refresh"), http)
        await poller.Relay(None, drive, get_settings())._answer(rid, 200, body)


@pytest.fixture()
def small_parts(monkeypatch):
    monkeypatch.setattr(gdrive, "_MULTIPART_MAX", 1024)
    monkeypatch.setattr(gdrive, "_CHUNK", 256 * 1024)


@pytest.mark.parametrize("status,reason", [(429, "rateLimitExceeded"), (403, "rateLimitExceeded"),
                                           (408, "timeout")])
def test_an_upload_to_drive_waits_out_rate_limits(google, client, small_parts, no_waiting, status, reason):
    big = {"detail": "z" * (600 * 1024)}
    rid = laptop_rid()
    google.fail("PUT", r"upload_id", status, times=1, reason=reason)
    asyncio.run(_upload_answer(google, rid, big))
    assert json.loads(answer(google, rid)[1]) == big


def test_an_upload_to_drive_goes_on_from_what_the_status_check_says(google, client, small_parts, no_waiting):
    """The piece arrived, its answer did not: the status check says Google
    has it, and the next piece starts after it, not over it."""
    big = {"detail": "w" * (600 * 1024)}
    rid = laptop_rid()
    google.lose_answer_next = True
    asyncio.run(_upload_answer(google, rid, big))
    assert json.loads(answer(google, rid)[1]) == big


def test_an_upload_to_drive_that_keeps_getting_further_is_never_given_up(google, client, monkeypatch, no_waiting):
    """Every other piece refused with a 503, far more refusals than the
    limit: each try after one gets further, so the count starts again."""
    monkeypatch.setattr(gdrive, "_MULTIPART_MAX", 1024)
    monkeypatch.setattr(gdrive, "_CHUNK", 4096)
    big = {"detail": "q" * (80 * 1024)}  # twenty-odd pieces
    rid = laptop_rid()
    real = google.handle
    pieces = []

    def every_other(request):
        piece = request.method == "PUT" and not request.headers.get("content-range", "").startswith("bytes */")
        if piece:
            pieces.append(1)
            if len(pieces) % 2:
                return httpx.Response(503, json={"error": {"code": 503, "message": "Backend Error",
                                                           "errors": [{"reason": "backendError"}]}})
        return real(request)

    google.handle = every_other
    asyncio.run(_upload_answer(google, rid, big))
    assert len(pieces) > 2 * (gdrive._UPLOAD_RETRIES + 1)
    assert json.loads(answer(google, rid)[1]) == big


def test_an_upload_whose_answers_keep_going_missing_still_finishes(google, client, monkeypatch, no_waiting):
    """Every piece is stored and its answer lost: the status check finds it
    each time, and that progress starts the count again."""
    monkeypatch.setattr(gdrive, "_MULTIPART_MAX", 1024)
    monkeypatch.setattr(gdrive, "_CHUNK", 4096)
    big = {"detail": "r" * (80 * 1024)}
    rid = laptop_rid()
    google.lose_answer_next = True

    async def rearm(_s):
        google.lose_answer_next = True

    monkeypatch.setattr(gdrive.asyncio, "sleep", rearm)
    asyncio.run(_upload_answer(google, rid, big))
    assert json.loads(answer(google, rid)[1]) == big


def test_an_upload_google_closed_says_so(google, client, small_parts, monkeypatch):
    """The status check answers 404: the session is gone, and no further try
    can land in it."""
    from app.config import get_settings

    google.fail("PUT", r"upload_id", 503, times=1)

    async def closed(_s):
        google.sessions.clear()

    monkeypatch.setattr(gdrive.asyncio, "sleep", closed)

    async def go():
        async with httpx.AsyncClient(transport=google.transport()) as http:
            drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token("fake-refresh"), http)
            await drive.create("x.json", b"y" * (600 * 1024), {"notation": "res"})

    with pytest.raises(DriveError, match="closed the upload"):
        asyncio.run(go())


def test_an_upload_to_drive_that_gets_no_further_ends(google, client, small_parts, no_waiting):
    """Found by review: a 308 reset the count whether or not Google had
    gained anything, so a session that kept answering 308 went round for
    ever."""
    google.stuck_sessions = True
    with pytest.raises(gdrive.DriveError, match="kept failing"):
        asyncio.run(_upload_answer(google, laptop_rid(), {"detail": "v" * (600 * 1024)}))
    assert sum(1 for m, p in google.calls if m == "PUT") < 40


def test_a_binned_folder_takes_the_heartbeat_with_it_and_a_new_one_is_made(relay, google):
    """Documented: a file in the bin can still be written by its id. The
    heartbeat used to be remembered by id, and went on being written in the
    bin, where the laptop never looks."""
    relay.run()
    old = google.by_kind("root")[0]["id"]
    google.trash(old)
    relay._beat_at = float("-inf")  # the next heartbeat, before any sweep
    relay.run()
    live = [f for f in google.by_kind("heartbeat") if not f["trashed"]]
    assert len(live) == 1
    assert old not in live[0]["parents"]


# ---- A restart, said by stage ---------------------------------------------------


@pytest.mark.parametrize("transcribed,says", [
    (False, "before the recording was transcribed. Upload it again."),
    (True, "while writing the notes. The transcript is safe: press Retry AI."),
])
def test_a_job_cut_off_by_a_restart_says_what_to_do_by_stage(tmp_path, transcribed, says):
    """Past the transcript the recording's work is safe; sending the owner to
    upload again there redid an hour of transcription for nothing."""
    from app.config import Settings
    from app.models import JobRecord
    from app.store import JobStore

    settings = Settings(DATA_DIR=str(tmp_path))
    record = {
        "id": "job-1", "state": "summarizing" if transcribed else "transcribing",
        "createdAt": "2026-01-01T00:00:00+00:00", "updatedAt": "2026-01-01T00:00:00+00:00",
        "meeting": {"details": {"title": "Ward rounds"}},
    }
    if transcribed:
        record["transcript"] = {"text": "hello"}
    (tmp_path / "job-1").mkdir()
    (tmp_path / "job-1" / "job.json").write_text(JobRecord.model_validate(record).model_dump_json())
    store = JobStore(settings)
    store.load_all()
    job = store.get("job-1")
    assert job.state.value == "failed"
    assert job.error.endswith(says)


@pytest.mark.parametrize("during", ["download", "read"])
def test_a_dropped_connection_at_the_token_refresh_is_waited_out(relay, google, no_waiting, small_reads, during):
    """Found by review: a dropped connection while the hour's access token was
    refreshed escaped as a raw network error, was answered 500, and the
    request and its recording were deleted — on the download (the token
    falls due during a long one) and on reading the request alike."""
    audio = b"RIFF" + bytes(range(256)) * 64
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    if during == "download":
        google.break_download = (_blob_id(google, rid), 5000)
    real = getattr(relay.drive, during)

    async def due_then_drop(*args):
        relay.drive._expires = 0  # the token falls due...
        google.drop_token = 1  # ...while the network is down
        setattr(relay.drive, during, real)
        return await real(*args)

    setattr(relay.drive, during, due_then_drop)
    relay.run()
    if during == "download":
        # Inside a download the refresh is one more blip, waited out there:
        # the download goes on and the request is answered this cycle (it
        # used to leave the cycle and start again from byte 0).
        assert answer(google, rid)[0] == 202
        return
    assert not [f for f in google.by_kind("res") if f["appProperties"].get("rid") == rid], (
        "a passing failure before the route ran leaves the request for the next cycle")
    assert google.by_kind("blob"), "the recording is still in Drive"
    relay.run()
    assert answer(google, rid)[0] == 202


def test_a_break_after_the_last_byte_is_a_finished_download(relay, google, no_waiting, small_reads):
    """Every byte had arrived when the connection broke (a recording an exact
    multiple of a read): resuming asks for a Range past the end, which plain
    HTTP answers 416. That is "nothing left", not a failed download."""
    audio = b"RIFF" + bytes(range(256)) * 64 + b"\0" * 1020  # 17 KiB exactly
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    google.break_download = (_blob_id(google, rid), len(audio))
    google.range_asks.clear()
    relay.run()
    assert answer(google, rid)[0] == 202
    assert f"bytes={len(audio)}-" in google.range_asks, google.range_asks


def test_two_files_for_one_request_run_once(relay, google, client):
    """The laptop makes a request file again when its first POST went
    unanswered and a lagging listing did not show it had landed. One request
    id is one run: two made the notes twice."""
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    first = next(f for f in google.by_kind("req") if f["appProperties"]["rid"] == rid)
    google.add(f"req-{rid}.json", first["content"], {"notation": "req", "rid": rid})
    before = len(client.get("/jobs", headers={"Authorization": TOKEN}).json()["jobs"])
    relay.run()
    relay.run()
    assert answer(google, rid)[0] == 202
    assert not google.by_kind("req"), "both copies cleared"
    assert len(client.get("/jobs", headers={"Authorization": TOKEN}).json()["jobs"]) == before + 1, "one job"


# ---- Guarantees no test pinned (found by review: surviving mutants) ---------------


def _drive_call(google, fn):
    import asyncio

    async def go():
        http = httpx.AsyncClient(transport=google.transport())
        drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token(sorted(google.refresh_tokens)[0]), http)
        try:
            return await fn(drive)
        finally:
            await http.aclose()

    return asyncio.run(go())


def test_a_401_is_answered_with_a_fresh_token_and_the_call_made_again(google, no_waiting, tmp_path):
    """Google's access tokens expire within the hour, sometimes early: a 401
    means refresh and repeat, for a listing and for a download alike."""
    fid = google.add("blob-x", b"RIFF" + b"\0" * 64, {"notation": "blob", "rid": "x"})

    async def go(drive, tmp=tmp_path / "dl.wav"):
        google.fail("GET", r"/drive/v3/files\?", 401, times=1)
        found = await drive.find({"notation": "blob"})
        google.fail("GET", fid + r".*alt=media", 401, times=1)
        n = await drive.download(fid, tmp)
        tmp.unlink()
        return found, n

    found, n = _drive_call(google, go)
    assert [f["id"] for f in found] == [fid] and n == 68


def test_deleting_a_file_already_gone_is_not_an_error(google):
    """Two cycles, or two ends, may delete the same file: the second finds it
    gone, and raising there retried the discard for ever."""
    fid = google.add("res-x", b"{}", {"notation": "res", "rid": "x"})

    async def go(drive):
        await drive.delete(fid)
        await drive.delete(fid)

    _drive_call(google, go)
    assert not google.by_kind("res")


def test_a_rate_limit_while_reading_a_request_waits_for_the_next_cycle(relay, google):
    """A 403 that names a rate limit is Google's documented "slow down", not
    a refusal: the request waits, and runs."""
    rid = ask(google, "GET", "/health")
    req = next(f for f in google.by_kind("req") if f["appProperties"]["rid"] == rid)
    google.fail("GET", req["id"] + r".*alt=media", 403, times=12, reason="userRateLimitExceeded")
    relay.run()
    assert not google.by_kind("res"), "no answer yet: it waits"
    google.failures.clear()
    relay.run()
    assert answer(google, rid)[0] == 200


def test_google_failing_before_the_route_waits_six_cycles_even_when_the_minutes_have_passed(relay, google, monkeypatch):
    """At least AGAIN_TRIES cycles AND AGAIN_MIN_SEC: a home PC that wakes and
    finds Google failing must not answer 502 on its second look because its
    clock says five minutes went by while it slept."""
    from app.relay import poller

    monkeypatch.setattr(poller, "AGAIN_MIN_SEC", 0)
    rid = ask(google, "GET", "/health")
    req = next(f for f in google.by_kind("req") if f["appProperties"]["rid"] == rid)
    google.fail("GET", req["id"] + r".*alt=media", 503, times=10_000)
    for _ in range(poller.AGAIN_TRIES - 1):
        relay.run()
        assert not google.by_kind("res"), "still waiting"
    relay.run()
    assert answer(google, rid)[0] == 502


def test_after_a_request_the_relay_looks_every_few_seconds_for_fifteen_minutes(relay, google, monkeypatch):
    """A meeting's live map asks every few minutes: half a minute per ask
    between them was the map waiting on the poll, not on the model."""
    from app.relay import poller

    assert relay.interval == poller.POLL_IDLE_SEC
    ask(google, "GET", "/health")
    relay.run()
    assert relay.interval == poller.POLL_ACTIVE_SEC
    now = time.monotonic()
    monkeypatch.setattr(poller.time, "monotonic", lambda: now + 14 * 60)
    assert relay.interval == poller.POLL_ACTIVE_SEC
    monkeypatch.setattr(poller.time, "monotonic", lambda: now + 16 * 60)
    assert relay.interval == poller.POLL_IDLE_SEC


def test_extra_heartbeat_files_are_cleared_to_one(relay, google, client):
    for _ in range(3):
        google.add("server.json", b'{"at": 1}', {"notation": "heartbeat"})

    async def beat():
        await relay._heartbeat()
    client.portal.call(beat)
    assert len(google.by_kind("heartbeat")) == 1


def test_a_restart_answer_to_an_upload_read_fine_keeps_its_30_days(relay, google):
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", b"RIFF" + b"\0" * 64, "audio/wav")})
    req = next(f for f in google.by_kind("req") if f["appProperties"]["rid"] == rid)
    req["appProperties"]["claimed"] = "a-dead-run"
    relay.run()
    assert answer(google, rid)[0] == 503
    res = next(f for f in google.by_kind("res") if f["appProperties"].get("rid") == rid)
    assert res["appProperties"].get("keep") == "job"


def test_an_upload_to_drive_that_never_gets_further_gives_up_after_six_tries(google, client, small_parts, no_waiting):
    """Six tries in a row with nothing more arriving, as on the laptop: then
    the answer's upload fails, and the cycle after tries the answer again."""
    big = {"detail": "y" * (600 * 1024)}
    rid = laptop_rid()
    real = google.handle
    pieces = []

    def refuse(request):
        if request.method == "PUT" and "upload_id" in str(request.url):
            if not request.headers.get("content-range", "").startswith("bytes */"):
                pieces.append(1)
            return httpx.Response(503, json={"error": {"code": 503, "message": "Backend Error",
                                                       "errors": [{"reason": "backendError"}]}})
        return real(request)

    google.handle = refuse
    with pytest.raises(gdrive.DriveError, match="kept failing"):
        asyncio.run(_upload_answer(google, rid, big))
    assert len(pieces) == 6


def test_a_listing_without_its_list_is_not_an_empty_folder(relay, google, client):
    """Read as empty, the sweep would delete what it had not been shown."""
    rid = ask(google, "GET", "/health")

    async def look():
        return await relay.drive.find({"notation": "req"})

    google.broken_lists = 1
    with pytest.raises(DriveError, match="without the list"):
        client.portal.call(look)
    assert [f["appProperties"]["rid"] for f in client.portal.call(look)] == [rid]


def test_a_listing_gives_only_the_fields_it_asked_for(relay, google, client):
    """As Google does: a cycle that forgot appProperties would read every
    request as malformed, and the fake must be able to show it."""
    ask(google, "GET", "/health")

    async def look(fields):
        return await relay.drive.find({"notation": "req"}, fields=fields)

    assert list(client.portal.call(look, "id")[0]) == ["id"]
    assert client.portal.call(look, "id,appProperties")[0]["appProperties"]["notation"] == "req"


def test_a_request_that_cannot_be_read_at_all_gets_an_answer_kept_like_an_uploads(relay, google):
    """Torn (not a passing error): nobody knows it was not an upload, whose
    answer is the only record of its job."""
    rid = laptop_rid()
    google.add(f"req-{rid}.json", b'{"v": 1, "rid": "', {"notation": "req", "rid": rid})
    relay.run()
    res = next(f for f in google.by_kind("res") if f["appProperties"].get("rid") == rid)
    assert res["appProperties"].get("keep") == "job"
    assert not google.by_kind("req")


# ---- Round 10 facts review ---------------------------------------------------------

def _download_spy(relay):
    got = {}
    real = relay.drive.download

    async def spy(fid, dest):
        try:
            n = await real(fid, dest)
        except Exception as exc:
            got["error"] = exc
            raise
        got["bytes"] = dest.read_bytes()
        return n

    relay.drive.download = spy
    return got


def test_a_416_without_its_content_range_is_checked_against_the_files_size(relay, google, no_waiting, small_reads):
    """RFC 9110 only SHOULDs the Content-Range of a 416, and Google's download
    page says nothing of either. Taken for "finished" unchecked, a recording
    cut short would be transcribed as the whole meeting."""
    audio = b"RIFF" + bytes(range(256)) * 64 + b"\0" * 1020  # 17 KiB exactly
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    google.bare_416 = True
    google.break_download = (_blob_id(google, rid), len(audio))
    got = _download_spy(relay)
    relay.run()
    assert answer(google, rid)[0] == 202
    assert got["bytes"] == audio, "every byte had come: finished"

    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    google.refuse_ranges = True  # and now a 416 to a Range INSIDE the file
    google.break_download = (_blob_id(google, rid), 5000)
    got = _download_spy(relay)
    relay.run()
    assert "bytes" not in got, "a recording cut short is not taken for the whole"
    assert getattr(got.get("error"), "status", None) == 416


def test_a_token_refresh_that_blips_mid_download_goes_on_from_the_byte_reached(relay, google, no_waiting, small_reads):
    """The hourly token falling due beside a break, with one blip on the token
    call: the download went back to byte 0 (found by review)."""
    audio = b"RIFF" + bytes(range(256)) * 64
    rid = ask(google, "POST", "/jobs", form={"meeting": json.dumps(MEETING)},
              files={"file": ("m.wav", audio, "audio/wav")})
    google.break_download = (_blob_id(google, rid), 5000)
    google.range_asks.clear()
    real_bearer = relay.drive._bearer
    calls = {"n": 0, "downloading": False}
    real_stream = relay.drive.http.stream

    def stream(*a, **kw):
        calls["downloading"] = True
        return real_stream(*a, **kw)

    async def bearer():
        if calls["downloading"] and calls["n"] == 0:
            calls["n"] += 1  # the token fell due after the break, and its refresh blipped
            raise gdrive.DriveError("Could not reach Google to refresh the sign-in (ConnectError).")
        return await real_bearer()

    relay.drive.http.stream = stream
    relay.drive._bearer = bearer
    got = _download_spy(relay)
    relay.run()
    assert calls["n"] == 1, "the blip happened"
    assert answer(google, rid)[0] == 202
    assert got["bytes"] == audio
    assert "bytes=4096-" in google.range_asks, google.range_asks


def test_an_answer_whose_writing_blips_twice_still_goes_in_the_same_cycle(relay, google, no_waiting):
    """A few tries within the cycle: one try left the laptop waiting a whole
    cycle more for every blip (round-9 gap P5)."""
    relay.run()  # the heartbeat exists already: the failures below are the answer's
    rid = ask(google, "GET", "/health")
    google.fail("POST", r"uploadType=multipart", 503, times=2)
    relay.run()
    assert answer(google, rid)[0] == 200
    assert google.by_kind("req") == []


def test_a_deleted_sign_in_client_is_a_lost_sign_in(google):
    """Found by review: it read as a plain 401, not as signed out."""
    import asyncio

    async def go():
        http = httpx.AsyncClient(transport=google.transport())
        drive = Drive(Client("id.apps.googleusercontent.com", "s"), Token("deleted-client"), http)
        try:
            await drive.find({"notation": "req"})
        finally:
            await http.aclose()

    with pytest.raises(DriveAuthError) as err:
        asyncio.run(go())
    assert "no longer exists" in str(err.value)


# ---- The Drive box left unticked on Google's consent screen ---------------------

# The message is the one the owner's home PC showed (OBSERVED 2026-12-07); the
# rest of the body is the shape Google documents for its JSON errors.
_SCOPE_403 = {"error": {"code": 403, "message": "Request had insufficient authentication scopes.",
                        "errors": [{"message": "Insufficient Permission", "domain": "global",
                                    "reason": "insufficientPermissions"}],
                        "status": "PERMISSION_DENIED"}}


def test_a_sign_in_without_the_drive_box_is_refused_and_says_which_box():
    def token(request):
        return httpx.Response(200, json={"access_token": "a", "refresh_token": "r", "id_token": "",
                                         "scope": "openid https://www.googleapis.com/auth/userinfo.email"})

    with httpx.Client(transport=httpx.MockTransport(token)) as http:
        with pytest.raises(DriveAuthError) as err:
            gdrive.exchange_code(Client("id", "s"), "code", "v", "http://127.0.0.1:1/", http=http)
    assert "tick that box" in str(err.value)

    def granted(request):
        return httpx.Response(200, json={"access_token": "a", "refresh_token": "r", "id_token": "",
                                         "scope": "openid https://www.googleapis.com/auth/drive.file"})

    with httpx.Client(transport=httpx.MockTransport(granted)) as http:
        assert gdrive.exchange_code(Client("id", "s"), "code", "v", "http://127.0.0.1:1/", http=http).refresh_token == "r"


def test_a_drive_call_refused_for_scope_is_a_lost_sign_in_that_says_what_to_tick():
    def handler(request):
        if request.url.host == "oauth2.googleapis.com":
            return httpx.Response(200, json={"access_token": "a", "expires_in": 3599})
        return httpx.Response(403, json=_SCOPE_403)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            drive = Drive(Client("id", "s"), Token("r"), http)
            with pytest.raises(DriveAuthError) as err:
                await drive.find({"notation": "req"})
            return err.value

    err = asyncio.run(go())
    assert "tick that box" in str(err)
    assert not gdrive.transient(err)
