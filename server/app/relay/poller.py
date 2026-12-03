"""The Drive relay loop: this server's own API, answered through a Drive folder.

WHY. From the owner's workplace the laptop cannot reach this machine at all —
Tailscale does not get through — but both machines reach Google Drive. So the
folder becomes a mailbox, and the protocol is the HTTP API this server already
has, written down as files:

  laptop                       Drive "Notation" folder                  here
  ------                       -----------------------                  ----
  req-<rid>.json   ─────────►  {method, path, query, auth, json|form}   ─► poll
  blob-<rid>-file  ─────────►  (an attached file, e.g. the recording)
                               res-<rid>.json  ◄─ {status, body}  ◄──── answer
  read, then delete  ◄───────

The request is answered by calling THIS app in-process (httpx's ASGI
transport) with the laptop's own bearer token, so every route behaves exactly
as it does over Tailscale: same validation, same status codes, same 409 while
a job holds the GPU. Nothing here re-implements a route, which is the point —
uploads, job status, the PDF and email leg, answer drafting and the live map
all work through Drive with no second copy of their logic to drift.

Three rules keep that from being a hole:

* An ALLOW-LIST of routes. Only what the laptop calls; never /setup (which
  returns the token), /admin, /events (a stream that never ends) or /updates.
* The in-process call comes from client address "drive-relay", so the
  loopback guard on /setup refuses it even if the allow-list ever slipped.
* The laptop's token is checked by the routes themselves. A file in the folder
  without the right token gets the same 401 it would get over the network.

And three that keep it honest about time:

* Polls every 30 s idle and every 5 s for 15 minutes after a request, so a
  meeting's live map is not waiting half a minute per ask.
* A request carries the laptop's deadline. One found after it (this machine
  was asleep) is answered 410 rather than run: nobody is waiting for it, and
  running a stale upload would create a meeting the laptop already gave up on.
* A request claimed by a previous run of this process that died mid-way is
  answered 503 "restarted", never silently re-run.

Drive is a mailbox, not storage: request, attachment and answer are deleted
once read, and a sweep removes anything an hour old that nobody collected —
except the answer to an upload. That one carries the job id the recording
became, and the laptop that sent it may stay closed for days; without the id
it could never find its own meeting. It is a few hundred bytes, and is kept
for thirty days.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import shutil
import time
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import httpx

from ..config import APP_VERSION, get_settings
from . import gdrive
from .gdrive import KIND, Drive, DriveAuthError, DriveError

log = logging.getLogger(__name__)

POLL_IDLE_SEC = 30
POLL_ACTIVE_SEC = 5
ACTIVE_FOR_SEC = 15 * 60
HEARTBEAT_SEC = 60
SWEEP_SEC = 10 * 60
STALE_SEC = 60 * 60
# The answer to an upload (the job id), kept for a laptop that stays shut.
JOB_ANSWER_KEEP_SEC = 30 * 24 * 60 * 60
MAX_CONCURRENT = 4
PROTOCOL = 1

# The routes the laptop calls (app/src/main/homeClient.js), and no others.
ALLOWED: tuple[tuple[str, re.Pattern], ...] = tuple(
    (m, re.compile(rf"^{p}$"))
    for m, p in (
        ("GET", r"/health"),
        ("GET", r"/jobs"),
        ("POST", r"/jobs"),
        ("GET", r"/jobs/[A-Za-z0-9_-]+"),
        ("POST", r"/jobs/[A-Za-z0-9_-]+/(pdf|answers|summarize|names)"),
        ("GET", r"/jobs/[A-Za-z0-9_-]+/(prompt|email|names)"),
        ("GET", r"/live/config"),
        ("POST", r"/live/(warmup|questions|map|now)"),
        ("GET", r"/logs/tail"),
    )
)


def allowed(method: str, path: str) -> bool:
    return any(m == method and pat.match(path) for m, pat in ALLOWED)


@dataclass
class RelayStatus:
    """What the dashboard shows. ``state``: off (no client saved), signed_out,
    running, or error (``message`` says what, in words the owner can act on)."""

    state: str = "off"
    email: str = ""
    message: str = ""
    lastPollAt: str | None = None
    lastRequestAt: str | None = None
    handled: int = 0
    inFlight: list[str] = field(default_factory=list)


STATUS = RelayStatus()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _set(**kw) -> None:
    for k, v in kw.items():
        setattr(STATUS, k, v)


def status_dict() -> dict:
    return asdict(STATUS)


class Relay:
    """One cycle at a time, against one Drive session. Separate from the loop
    so tests can drive cycles by hand against a fake Drive."""

    def __init__(self, app, drive: Drive, settings, *, boot: str | None = None):
        self.app = app
        self.drive = drive
        self.settings = settings
        self.boot = boot or uuid.uuid4().hex[:12]
        self.inflight: dict[str, asyncio.Task] = {}
        self.sem = asyncio.Semaphore(MAX_CONCURRENT)
        self.active_until = 0.0
        self._beat_at = 0.0
        self._beat_id: str | None = None
        self._swept_at = 0.0

    @property
    def interval(self) -> float:
        return POLL_ACTIVE_SEC if time.monotonic() < self.active_until else POLL_IDLE_SEC

    async def cycle(self) -> None:
        reqs = await self.drive.find({KIND: "req"}, fields="id,name,appProperties,createdTime")
        for f in reqs:
            fid = f["id"]
            props = f.get("appProperties") or {}
            rid = props.get("rid") or ""
            if fid in self.inflight or not rid:
                continue
            claimed = props.get("claimed")
            if claimed and claimed != self.boot:
                # A previous run of this server took it and never answered.
                try:
                    keep = _keep_for(json.loads(await self.drive.read(fid)))
                except (DriveError, ValueError):
                    keep = None
                await self._answer(rid, 503, {
                    "detail": "The home server restarted while handling this. Try again."
                }, keep=keep)
                await self._discard(fid, props)
                continue
            try:
                await self.drive.set_props(fid, {"claimed": self.boot})
            except DriveError as exc:
                if exc.status == 404:
                    continue  # the laptop took it back between the list and the claim
                raise
            self.active_until = time.monotonic() + ACTIVE_FOR_SEC
            _set(lastRequestAt=_now_iso())
            self.inflight[fid] = asyncio.create_task(self._handle(fid, rid, props))
            self.inflight[fid].add_done_callback(lambda _t, k=fid: self.inflight.pop(k, None))
        _set(lastPollAt=_now_iso(), inFlight=sorted(self.inflight))
        now = time.monotonic()
        if now - self._beat_at >= HEARTBEAT_SEC:
            await self._heartbeat()
            self._beat_at = now
        if now - self._swept_at >= SWEEP_SEC:
            await self._sweep()
            self._swept_at = now

    async def drain(self) -> None:
        """Wait for every request in flight (tests, and a clean shutdown)."""
        while self.inflight:
            await asyncio.gather(*list(self.inflight.values()), return_exceptions=True)

    # ---- One request --------------------------------------------------------

    async def _handle(self, fid: str, rid: str, props: dict) -> None:
        async with self.sem:
            keep = None
            try:
                req = json.loads(await self.drive.read(fid))
                keep = _keep_for(req)
                status, body, ctype = await self._dispatch(rid, req)
            except DriveError as exc:
                status, body, ctype = 502, {"detail": f"The Drive relay could not read this request: {exc}"}, None
            except Exception as exc:  # noqa: BLE001 — every request gets an answer
                log.exception("Drive relay: request %s failed", rid)
                status, body, ctype = 500, {"detail": f"The Drive relay failed: {exc}"}, None
            try:
                await self._answer(rid, status, body, ctype, keep=keep)
                STATUS.handled += 1
            except DriveError:
                log.exception("Drive relay: could not write the answer to %s", rid)
            await self._discard(fid, props)

    async def _dispatch(self, rid: str, req: dict) -> tuple[int, object, str | None]:
        if int(req.get("v") or 0) != PROTOCOL:
            return 400, {"detail": "This laptop speaks a different relay version — update both."}, None
        method = str(req.get("method") or "GET").upper()
        path = str(req.get("path") or "")
        if not allowed(method, path):
            return 403, {"detail": f"{method} {path} is not available through the Drive relay."}, None
        deadline = req.get("deadline")
        if isinstance(deadline, (int, float)) and deadline / 1000 < time.time():
            return 410, {"detail": "This request reached the home server after the laptop stopped waiting."}, None

        headers = {}
        if req.get("auth"):
            headers["Authorization"] = str(req["auth"])
        kw: dict = {"params": req.get("query") or None, "headers": headers}
        scratch: Path | None = None
        handles = []
        try:
            attached = req.get("files") or {}
            if attached:
                scratch = gdrive.drive_dir(self.settings) / "incoming" / rid
                scratch.mkdir(parents=True, exist_ok=True)
                files = {}
                for name, ref in attached.items():
                    dest = scratch / Path(str(ref.get("name") or name)).name
                    await self.drive.download(str(ref["id"]), dest)
                    fh = dest.open("rb")
                    handles.append(fh)
                    files[name] = (dest.name, fh, str(ref.get("type") or "application/octet-stream"))
                kw["files"] = files
                kw["data"] = req.get("form") or {}
            elif "json" in req:
                kw["json"] = req["json"]
            elif req.get("form"):
                kw["data"] = req["form"]

            transport = httpx.ASGITransport(app=self.app, client=("drive-relay", 0))
            async with httpx.AsyncClient(transport=transport, base_url="http://drive-relay",
                                         timeout=None) as client:
                res = await client.request(method, path, **kw)
            return res.status_code, res.content, res.headers.get("content-type")
        finally:
            for fh in handles:
                fh.close()
            if scratch is not None:
                shutil.rmtree(scratch, ignore_errors=True)

    async def _answer(self, rid: str, status: int, body, ctype: str | None = None,
                      *, keep: str | None = None) -> None:
        if isinstance(body, (bytes, bytearray)):
            raw = bytes(body)
        else:
            raw = json.dumps(body).encode()
            ctype = "application/json"
        ctype = ctype or "application/octet-stream"
        textual = ctype.startswith(("application/json", "text/"))
        doc = {
            "v": PROTOCOL,
            "rid": rid,
            "status": status,
            "contentType": ctype,
            "encoding": "utf-8" if textual else "base64",
            "body": raw.decode("utf-8", "replace") if textual else base64.b64encode(raw).decode(),
        }
        props = {KIND: "res", "rid": rid}
        if keep:
            props["keep"] = keep
        await self.drive.create(f"res-{rid}.json", json.dumps(doc).encode(), props)

    async def _discard(self, fid: str, props: dict) -> None:
        try:
            await self.drive.delete(fid)
        except DriveError:
            log.warning("Drive relay: could not delete a handled request (%s)", fid)
        # Attachments are found by property, not trusted from the request body:
        # a request that failed to parse must still not leave its recording behind.
        rid = props.get("rid")
        if not rid:
            return
        for blob in await self.drive.find({KIND: "blob", "rid": rid}, fields="id"):
            try:
                await self.drive.delete(blob["id"])
            except DriveError:
                log.warning("Drive relay: could not delete an attachment (%s)", blob["id"])

    # ---- Housekeeping ---------------------------------------------------------

    async def _heartbeat(self) -> None:
        """server.json: the laptop reads it to say "home server checked Drive
        40 s ago" — the difference between waiting and waiting for nothing."""
        doc = json.dumps({
            "v": PROTOCOL,
            "version": APP_VERSION,
            "at": int(time.time() * 1000),
            "pollIdleSec": POLL_IDLE_SEC,
            "pollActiveSec": POLL_ACTIVE_SEC,
        }).encode()
        if not self._beat_id:
            found = await self.drive.find({KIND: "heartbeat"}, fields="id")
            if found:
                self._beat_id = found[0]["id"]
                for extra in found[1:]:
                    await self.drive.delete(extra["id"])
        if self._beat_id:
            try:
                await self.drive.rewrite(self._beat_id, doc)
                return
            except DriveError as exc:
                if exc.status != 404:
                    raise
                self._beat_id = None
        self._beat_id = await self.drive.create("server.json", doc, {KIND: "heartbeat"})

    async def _sweep(self) -> None:
        """Answers nobody collected, and attachments whose request never came.

        Age alone is not enough for an attachment: an upload left while this
        machine was asleep is hours old by the time it is read, and still
        wanted. So an attachment goes only when no request names its rid."""
        cutoff = time.time() - STALE_SEC
        job_cutoff = time.time() - JOB_ANSWER_KEEP_SEC
        for f in await self.drive.find({KIND: "res"}, fields="id,createdTime,appProperties"):
            kept = (f.get("appProperties") or {}).get("keep") == "job"
            if _epoch(f.get("createdTime")) < (job_cutoff if kept else cutoff):
                await self.drive.delete(f["id"])
        pending = {
            (f.get("appProperties") or {}).get("rid")
            for f in await self.drive.find({KIND: "req"}, fields="id,appProperties")
        }
        for f in await self.drive.find({KIND: "blob"}, fields="id,appProperties,createdTime"):
            rid = (f.get("appProperties") or {}).get("rid")
            if rid in pending:
                continue
            if _epoch(f.get("createdTime")) < cutoff:
                await self.drive.delete(f["id"])


def _keep_for(req) -> str | None:
    """'job' for an upload, whose answer is the only record of the job id."""
    if not isinstance(req, dict):
        return None
    if str(req.get("method") or "").upper() == "POST" and req.get("path") == "/jobs":
        return "job"
    return None


def _epoch(stamp: str | None) -> float:
    try:
        return datetime.fromisoformat(str(stamp).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return float("inf")  # unparseable: never sweep on a guess


async def relay_loop(app, *, http: httpx.AsyncClient | None = None) -> None:
    """Runs for the life of the server. Does nothing but sleep until a client
    is saved and signed in on the dashboard, then picks it up on its own."""
    own = http is None
    http = http or httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=15.0))
    relay: Relay | None = None
    key = None
    try:
        while True:
            settings = get_settings()
            client = gdrive.load_client(settings)
            token = gdrive.load_token(settings)
            if client is None:
                _set(state="off", email="", message="")
                relay, key = None, None
                await asyncio.sleep(POLL_IDLE_SEC)
                continue
            if token is None:
                _set(state="signed_out", email="", message="Connect Google Drive to start the relay.")
                relay, key = None, None
                await asyncio.sleep(POLL_IDLE_SEC)
                continue
            if (client.client_id, token.refresh_token) != key:
                key = (client.client_id, token.refresh_token)
                relay = Relay(app, Drive(client, token, http), settings)
            try:
                await relay.cycle()
                _set(state="running", email=token.email, message="")
            except DriveAuthError as exc:
                _set(state="error", email=token.email, message=str(exc))
                log.warning("Drive relay: %s", exc)
            except DriveError as exc:
                _set(state="error", email=token.email, message=str(exc))
                log.warning("Drive relay: %s", exc)
            except Exception as exc:  # noqa: BLE001 — the loop must outlive any one cycle
                _set(state="error", email=token.email, message=f"The relay failed: {exc}")
                log.exception("Drive relay cycle failed")
            await asyncio.sleep(relay.interval)
    finally:
        if relay is not None:
            for task in list(relay.inflight.values()):
                task.cancel()
        if own:
            await http.aclose()
