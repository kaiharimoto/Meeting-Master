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
  without the right token gets the same 401 it would get over the network —
  and a request with an attachment is checked HERE first, before anything is
  downloaded. Nothing a request says is ever joined into a path: its id must
  look like one the laptop makes, and scratch folders get names of their own.

And four that keep it honest about time:

* Polls every 30 s idle and every 5 s for 15 minutes after a request, so a
  meeting's live map is not waiting half a minute per ask.
* A request carries the laptop's deadline. One found after it (this machine
  was asleep) is answered 410 rather than run: nobody is waiting for it, and
  running a stale upload would create a meeting the laptop already gave up on.
* A request claimed by a previous run of this process that died mid-way is
  answered 503 "restarted", never silently re-run. Within one run, a request
  is run once: if its answer cannot be written, or it cannot be deleted, the
  next cycle retries the writing and the deleting, never the request.
* Answers the relay writes itself (rather than a route) carry ``"relay":
  true``, so the laptop can tell "the relay could not do this" from the
  route's own status — a 503 from a restart is not "switched off".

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
import secrets
import shutil
import time
import uuid
from collections import deque
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import httpx

from ..config import APP_VERSION, get_settings
from . import gdrive
from .gdrive import KIND, Drive, DriveAuthError, DriveError

log = logging.getLogger(__name__)


class _NotYet(Exception):
    """Google failed for a moment before the route ran: try the request again
    next cycle rather than answer it."""

POLL_IDLE_SEC = 30
POLL_ACTIVE_SEC = 5
ACTIVE_FOR_SEC = 15 * 60
HEARTBEAT_SEC = 60
SWEEP_SEC = 10 * 60
# A request waits out Google failing (each cycle after the download's own
# retries) for at least AGAIN_TRIES cycles AND AGAIN_MIN_SEC before the
# laptop is told. Cycles alone were not a time: a claimed request puts the
# poller on its 5-second cycle, and six of those gave a Google outage about
# 25 seconds before the recording was given up.
AGAIN_TRIES = 6
AGAIN_MIN_SEC = 5 * 60
STALE_SEC = 60 * 60
# The answer to an upload (the job id), kept for a laptop that stays shut.
JOB_ANSWER_KEEP_SEC = 30 * 24 * 60 * 60
MAX_CONCURRENT = 4
PROTOCOL = 1
# The clock the waiting-out above is measured by (a test moves it).
_clock = time.monotonic
# The request ids the laptop makes (drive/relay.js newRid): base-36 time, a
# dash, twelve hex digits. Anything else did not come from a laptop of ours.
_RID = re.compile(r"[0-9a-z]{1,16}-[0-9a-f]{12}")
# A Drive file id, as Google issues them.
_FILE_ID = re.compile(r"[A-Za-z0-9_-]{10,200}")
# Requests finished this run, remembered so a listing that lags a delete
# cannot make one look like a request a dead run left behind.
_FINISHED_KEEP = 500
_ANSWER_TRIES = 3

# The routes the laptop calls (app/src/main/homeClient.js), and no others.
ALLOWED: tuple[tuple[str, re.Pattern], ...] = tuple(
    (m, re.compile(rf"^{p}$"))
    for m, p in (
        ("GET", r"/health"),
        ("GET", r"/jobs"),
        ("POST", r"/jobs"),
        ("GET", r"/jobs/[A-Za-z0-9_-]+"),
        ("POST", r"/jobs/[A-Za-z0-9_-]+/(pdf|answers|summarize|names|overview)"),
        ("GET", r"/jobs/[A-Za-z0-9_-]+/(prompt|email|names)"),
        ("GET", r"/live/config"),
        ("POST", r"/live/(warmup|questions|map|now)"),
        # The map's spellings (TV screen page -> Fix the meeting map). Missing
        # until v0.27.1: saving a corrected word through Drive answered 403.
        ("GET", r"/live/terms"),
        ("PUT", r"/live/terms"),
        ("POST", r"/live/terms"),
        ("GET", r"/logs/tail"),
    )
)


def allowed(method: str, path: str) -> bool:
    # fullmatch: "$" also matches before a trailing newline.
    return any(m == method and pat.fullmatch(path) for m, pat in ALLOWED)


def _token_ok(auth) -> bool:
    """The check the routes make (auth.verify_token), made before the relay
    downloads anything for a request."""
    expected = get_settings().BEARER_TOKEN.strip()
    scheme, _, token = str(auth or "").partition(" ")
    if not expected or scheme.lower() != "bearer" or not token:
        return False
    return secrets.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))


def _safe_name(name: str, index: int) -> str:
    """A file name for the scratch folder: the extension kept (ffmpeg reads
    it), nothing that could climb out or hide."""
    base = re.sub(r"[^A-Za-z0-9._-]", "_", Path(str(name)).name)[-80:].lstrip(".")
    return f"{index}-{base or 'file'}"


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
        # -inf, not 0: these are time.monotonic() stamps, and monotonic counts
        # from boot. At 0, a PC that started Notation at login held back its
        # first heartbeat and sweep until it had been up that long (OBSERVED
        # 2026-12-07: the sweep tests failed in a container up 8 minutes).
        self._beat_at = float("-inf")
        self._beat_id: str | None = None
        self._swept_at = float("-inf")
        # fid -> a finished request whose answer or delete has not gone
        # through yet: retried each cycle, never run again.
        self.done: dict[str, dict] = {}
        self.finished: deque[str] = deque(maxlen=_FINISHED_KEEP)
        # fid -> how many cycles Google has failed this request before its
        # route ran. It is tried again until AGAIN_TRIES, then answered 502.
        self.again: dict[str, int] = {}
        # The first file seen for each request id: one request, one run.
        self.by_rid: dict[str, str] = {}
        self.again_since: dict[str, float] = {}
        # fids this run has tried to claim and not yet started: a claim whose
        # reply Google lost may still have landed, and the next cycle must
        # see it as this run's own, not as one a dead run left behind.
        self.claiming: set[str] = set()
        # Scratch folders a crash left mid-download (up to a recording each):
        # nothing is in flight before the first cycle, so all of it is stale.
        shutil.rmtree(gdrive.drive_dir(settings) / "incoming", ignore_errors=True)

    def use(self, drive: Drive) -> None:
        """A new sign-in: the same relay, the same run, on the new session.
        A new Relay here had a new boot id, and answered this run's own
        requests still in flight as left behind by a restart."""
        self.drive = drive
        self._beat_id = None

    @property
    def interval(self) -> float:
        return POLL_ACTIVE_SEC if time.monotonic() < self.active_until else POLL_IDLE_SEC

    def _start(self, fid: str, work) -> None:
        self.inflight[fid] = asyncio.create_task(work)
        self.inflight[fid].add_done_callback(lambda _t, k=fid: self.inflight.pop(k, None))

    async def cycle(self) -> None:
        if time.monotonic() - self._swept_at >= SWEEP_SEC:
            # Look the folder up again now and then: one the owner put in the
            # bin keeps its id, and every file made in it is binned too.
            self.drive.forget_root()
        reqs = await self.drive.find({KIND: "req"}, fields="id,name,appProperties,createdTime")
        for f in reqs:
            fid = f["id"]
            props = f.get("appProperties") or {}
            rid = props.get("rid") or ""
            if fid in self.inflight or fid in self.finished:
                continue
            first = fid
            if _RID.fullmatch(rid):
                first = self.by_rid.setdefault(rid, fid)
                while len(self.by_rid) > _FINISHED_KEEP:
                    self.by_rid.pop(next(iter(self.by_rid)))  # the oldest: long answered
            if first != fid and not props.get("claimed"):
                # A second file for a request this run already has: the
                # laptop made it again after its first POST went unanswered
                # but had landed. Running both made the notes twice.
                log.warning("Drive relay: dropped a second copy of request %s", rid)
                try:
                    await self.drive.delete(fid)
                except DriveError:
                    pass
                continue
            if not _RID.fullmatch(rid):
                # Not made by a laptop of ours: never run it, and never copy its id into an answer.
                log.warning("Drive relay: dropped a request with a malformed id")
                try:
                    await self.drive.delete(fid)
                except DriveError:
                    pass
                continue
            if fid in self.done:
                self._start(fid, self._finish(fid, **self.done[fid]))
                continue
            claimed = props.get("claimed")
            if claimed == self.boot and (fid in self.again or fid in self.claiming):
                # This run claimed it, and Google failed before the route ran
                # (or lost the reply to the claim itself, which had landed).
                self.claiming.discard(fid)
                self._start(fid, self._handle(fid, rid, props))
                continue
            if claimed:
                # A previous run of this server took it and never answered
                # (or this run did, and has no record of finishing it).
                self._start(fid, self._restarted(fid, rid, props))
                continue
            self.claiming.add(fid)
            try:
                await self.drive.set_props(fid, {"claimed": self.boot})
            except DriveError as exc:
                if exc.status == 404:
                    self.claiming.discard(fid)
                    continue  # the laptop took it back between the list and the claim
                # The claim may have landed with its reply lost. Next cycle
                # either claims it again or, finding this run's claim on it,
                # runs it; answering it "restarted" deleted the recording.
                log.warning("Drive relay: could not claim request %s (%s); next cycle", rid, exc)
                continue
            self.claiming.discard(fid)
            self.active_until = time.monotonic() + ACTIVE_FOR_SEC
            _set(lastRequestAt=_now_iso())
            self._start(fid, self._handle(fid, rid, props))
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
            # Until the request is read, nobody knows whether it is an upload,
            # whose answer is the only record of its job: keep it as long as
            # one. Left None, an unreadable upload's answer was swept after an
            # hour and the laptop then said its notes were "probably being
            # written".
            keep = "job"
            relay = False
            try:
                try:
                    req = json.loads(await self.drive.read(fid))
                except DriveError as exc:
                    if gdrive.transient(exc):
                        raise _NotYet(exc) from exc
                    raise
                keep = _keep_for(req)
                status, body, ctype, relay = await self._dispatch(rid, req)
            except DriveAuthError as exc:
                # The sign-in lapsed before the route ran: nothing has happened
                # yet, and only the owner reconnecting fixes it. The request
                # waits for that in Drive, as SETUP_DRIVE promises; answered
                # 502, the reconnect deleted the recording of a meeting the
                # home PC never ran. Kept as this run's, so the cycle after the
                # reconnect runs it.
                self.again.setdefault(fid, 0)
                log.warning("Drive relay: %s; request %s waits for the sign-in", exc, rid)
                return
            except _NotYet as exc:
                # Google failing for a moment before the route ran — nothing
                # has happened yet, so nothing is lost by trying again next
                # cycle. Answering 502 deleted the request AND the recording,
                # and one blip on the home network cost the owner the upload.
                tries = self.again.get(fid, 0) + 1
                since = self.again_since.setdefault(fid, _clock())
                if tries < AGAIN_TRIES or _clock() - since < AGAIN_MIN_SEC:
                    self.again[fid] = tries
                    log.warning("Drive relay: %s; request %s waits for the next cycle", exc, rid)
                    return
                status, body, ctype, relay = 502, {
                    "detail": f"Google Drive kept failing while the home PC fetched this ({exc}). "
                              "Upload it again.",
                }, None, True
            except DriveError as exc:
                status, body, ctype, relay = 502, {"detail": f"The Drive relay could not read this request: {exc}"}, None, True
            except Exception as exc:  # noqa: BLE001 — every request gets an answer
                log.exception("Drive relay: request %s failed", rid)
                status, body, ctype, relay = 500, {"detail": f"The Drive relay failed: {exc}"}, None, True
        self.again.pop(fid, None)
        self.again_since.pop(fid, None)
        # Recorded before anything can fail: from here on this request is
        # answered and deleted, however many cycles that takes, and never run
        # again.
        self.done[fid] = {"rid": rid, "props": props, "status": status, "body": body,
                          "ctype": ctype, "keep": keep, "relay": relay, "answered": False}
        await self._finish(fid, **self.done[fid])

    async def _restarted(self, fid: str, rid: str, props: dict) -> None:
        try:
            keep = _keep_for(json.loads(await self.drive.read(fid)))
        except Exception:  # noqa: BLE001 — unread: kept as long as an upload's, in case it was one
            keep = "job"
        self.done[fid] = {"rid": rid, "props": props, "status": 503, "ctype": None, "keep": keep,
                          "relay": True, "answered": False,
                          "body": {"detail": "The home server restarted while handling this. Try again."}}
        await self._finish(fid, **self.done[fid])

    async def _finish(self, fid: str, *, rid: str, props: dict, status: int, body, ctype,
                      keep, relay: bool, answered: bool) -> None:
        """Write the answer (a few tries), then delete the request. Whatever
        does not go through stays in ``done`` for the next cycle."""
        if not answered:
            for attempt in range(_ANSWER_TRIES):
                try:
                    await self._answer(rid, status, body, ctype, keep=keep, relay=relay)
                    break
                except Exception:  # noqa: BLE001 — Drive, or the network under it
                    if attempt == _ANSWER_TRIES - 1:
                        log.exception("Drive relay: could not write the answer to %s; will retry", rid)
                        return
                    await asyncio.sleep(2 ** attempt)
            self.done[fid]["answered"] = True
            STATUS.handled += 1
        try:
            await self._discard(fid, props)
        except Exception:  # noqa: BLE001
            log.warning("Drive relay: could not delete a handled request (%s); will retry", fid)
            return
        self.done.pop(fid, None)
        self.finished.append(fid)

    async def _dispatch(self, rid: str, req: dict) -> tuple[int, object, str | None, bool]:
        """(status, body, content type, whether the RELAY answered rather
        than a route)."""
        if int(req.get("v") or 0) != PROTOCOL:
            return 400, {"detail": "This laptop speaks a different relay version — update both."}, None, True
        method = str(req.get("method") or "GET").upper()
        path = str(req.get("path") or "")
        if not allowed(method, path):
            return 403, {"detail": f"{method} {path} is not available through the Drive relay."}, None, True
        deadline = req.get("deadline")
        if isinstance(deadline, (int, float)) and deadline / 1000 < time.time():
            return 410, {"detail": "This request reached the home server after the laptop stopped waiting."}, None, True
        attached = req.get("files") or {}
        if attached:
            # Nothing is downloaded for a request the route would refuse.
            if not _token_ok(req.get("auth")):
                return 401, {"detail": "Unauthorized"}, None, False
            if not isinstance(attached, dict) or not all(
                isinstance(ref, dict) and _FILE_ID.fullmatch(str(ref.get("id") or ""))
                for ref in attached.values()
            ):
                return 400, {"detail": "The request names an attachment it does not have."}, None, True

        headers = {}
        if req.get("auth"):
            headers["Authorization"] = str(req["auth"])
        kw: dict = {"params": req.get("query") or None, "headers": headers}
        scratch: Path | None = None
        handles = []
        try:
            if attached:
                scratch = gdrive.drive_dir(self.settings) / "incoming" / uuid.uuid4().hex
                scratch.mkdir(parents=True, exist_ok=True)
                files = {}
                for i, (name, ref) in enumerate(attached.items()):
                    dest = scratch / _safe_name(ref.get("name") or name, i)
                    try:
                        await self.drive.download(str(ref["id"]), dest)
                    except DriveError as exc:
                        if gdrive.transient(exc):
                            raise _NotYet(exc) from exc  # before the route: safe to retry
                        raise
                    fh = dest.open("rb")
                    handles.append(fh)
                    files[name] = (dest.name, fh, str(ref.get("type") or "application/octet-stream"))
                kw["files"] = files
                kw["data"] = req.get("form") or {}
            elif "json" in req:
                kw["json"] = req["json"]
            elif req.get("form"):
                kw["data"] = req["form"]

            # A route that raises is the route's own 500, as over the network,
            # not "the Drive relay failed".
            transport = httpx.ASGITransport(app=self.app, client=("drive-relay", 0), raise_app_exceptions=False)
            async with httpx.AsyncClient(transport=transport, base_url="http://drive-relay",
                                         timeout=None) as client:
                res = await client.request(method, path, **kw)
            return res.status_code, res.content, res.headers.get("content-type"), False
        finally:
            for fh in handles:
                fh.close()
            if scratch is not None:
                shutil.rmtree(scratch, ignore_errors=True)

    async def _answer(self, rid: str, status: int, body, ctype: str | None = None,
                      *, keep: str | None = None, relay: bool = False) -> None:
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
        if relay:
            doc["relay"] = True
        props = {KIND: "res", "rid": rid}
        if keep:
            props["keep"] = keep
        await self.drive.create(f"res-{rid}.json", json.dumps(doc).encode(), props)

    async def _discard(self, fid: str, props: dict) -> None:
        """Delete a handled request and its attachments. Raises if the request
        itself could not be deleted: left in the folder, it must not look like
        new work."""
        await self.drive.delete(fid)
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
        # Looked up every time, not remembered by id: a file in the bin can
        # still be written by its id (documented), so a remembered heartbeat
        # in a folder the owner binned went on being written where the laptop
        # never looks, and the laptop said the home PC had never checked
        # Drive while the relay was working. A search leaves the bin out.
        found = await self.drive.find({KIND: "heartbeat"}, fields="id")
        for extra in found[1:]:
            await self.drive.delete(extra["id"])
        if found:
            try:
                await self.drive.rewrite(found[0]["id"], doc)
                self._beat_id = found[0]["id"]
                return
            except DriveError as exc:
                if exc.status != 404:
                    raise
        # None outside the bin: the folder itself may be binned, so look it up
        # again before making one in it.
        self.drive.forget_root()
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
            for f in await self.drive.find({KIND: "req"}, fields="id,appProperties", limit=1000)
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
                key = None  # the relay itself is kept: its run, and its requests in flight
                await asyncio.sleep(POLL_IDLE_SEC)
                continue
            if token is None:
                _set(state="signed_out", email="", message="Connect Google Drive to start the relay.")
                key = None
                await asyncio.sleep(POLL_IDLE_SEC)
                continue
            if (client.client_id, token.refresh_token) != key:
                key = (client.client_id, token.refresh_token)
                if relay is None:
                    relay = Relay(app, Drive(client, token, http), settings)
                else:
                    relay.use(Drive(client, token, http))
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
