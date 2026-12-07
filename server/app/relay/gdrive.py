"""Google Drive over plain REST: the few calls the relay needs, and the sign-in.

No Google client library. Six calls (list, create, read, download, update
properties, delete) and one token refresh are a page of httpx, and the library
would add a dependency tree to the frozen build for no behaviour we need.

The scope is ``drive.file``: this app sees only the files it created itself,
never the rest of the owner's Drive. Google rates it non-sensitive, which is
what lets a personal OAuth client be published without a verification review.
The flip side is that the laptop and this server must sign in through the SAME
OAuth client (one Google Cloud project), or neither can see the other's files.
``email`` is asked for only so both ends can show which account they are
signed in to: two machines on two different accounts is the one setup mistake
that would otherwise look exactly like a server that never answers.

Everything here is DOCUMENTED Google behaviour, not observed behaviour: this
repository has no credentials to observe it with. The fake in tests/ encodes
the documented shapes; the first real run should be read against them.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import secrets
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

log = logging.getLogger(__name__)

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
API = "https://www.googleapis.com/drive/v3"
UPLOAD_API = "https://www.googleapis.com/upload/drive/v3"
SCOPES = "openid email https://www.googleapis.com/auth/drive.file"
DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file"
# Google's consent screen gives each permission its own box, and a sign-in
# with the Drive box left empty still succeeds: every Drive call then answers
# 403 "Request had insufficient authentication scopes." (OBSERVED 2026-12-07,
# on the owner's home PC). Said as what to do, at sign-in and after it.
SCOPE_MISSING = (
    "Google signed in, but without permission to use Notation's own files in Drive: the box "
    "\"See, edit, create, and delete only the specific Google Drive files you use with this app\" "
    "was left unticked. Press Connect Google Drive again and tick that box."
)
_SCOPE_RE = re.compile(r"insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT", re.IGNORECASE)


def scope_missing(status: int, text: str) -> bool:
    return status == 403 and bool(_SCOPE_RE.search(text or ""))

FOLDER_MIME = "application/vnd.google-apps.folder"
ROOT_NAME = "Notation"
# Every file the relay makes carries appProperties {notation: <kind>}. That,
# not a folder, is how each end finds the other's files: drive.file already
# limits a query to this app's own files, and a property query cannot be
# fooled by the owner renaming or moving something by hand.
KIND = "notation"

_MULTIPART_MAX = 4 * 1024 * 1024  # above this, a resumable upload
_CHUNK = 8 * 1024 * 1024  # resumable chunks: a multiple of 256 KiB, as required
_UPLOAD_RETRIES = 5  # 5xx or dropped connections in a row, before giving up


class DriveError(Exception):
    """A Drive call failed. ``status`` is the HTTP status, 0 for no answer."""

    def __init__(self, message: str, status: int = 0):
        super().__init__(message)
        self.status = status


def transient(exc: DriveError) -> bool:
    """A passing failure: no answer, or one Google's handle-errors page says
    to retry (a 5xx, a 429, a 403 that names a rate limit), or a 408, which
    HTTP itself says may be sent again. Worth waiting out, not reporting."""
    status = getattr(exc, "status", 0) or 0
    return (
        status == 0 or status >= 500 or status in (408, 429)
        or (status == 403 and bool(getattr(exc, "rate_limited", False)))
    )


def _rate_limited(text: str) -> bool:
    return bool(re.search(r"rateLimitExceeded|userRateLimitExceeded", text or ""))


class _Again(Exception):
    """A passing failure inside download(): wait, then go on from the byte reached."""

    def __init__(self, error: DriveError):
        super().__init__(str(error))
        self.error = error


_DOWNLOAD_TRIES = 6
# Bytes read from a download at a time; what a break keeps is whole pieces.
_DOWNLOAD_PIECE = 1024 * 1024
_BACKOFF_MAX_SEC = 30
_MAX_PAGES = 50  # a listing longer than this is not one the relay made


class DriveAuthError(DriveError):
    """The sign-in no longer works; only Connect Google Drive again fixes it."""


# ---- Stored client and sign-in -------------------------------------------------


@dataclass
class Client:
    client_id: str
    client_secret: str


@dataclass
class Token:
    refresh_token: str
    email: str = ""


def drive_dir(settings) -> Path:
    return settings.data_dir / "drive"


def parse_client(text: str) -> Client:
    """The JSON Google offers to download for a Desktop OAuth client.

    Accepts the file as downloaded ({"installed": {...}}), the inner object,
    or a "client id" line pasted on its own with the secret given separately
    — the setup route handles that last case.
    """
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"That is not the client file Google gave you ({exc}).") from None
    if isinstance(data, dict) and "web" in data:
        raise ValueError(
            "That is a 'Web application' client. Create a 'Desktop app' client "
            "instead — it is the type that can sign in on this computer."
        )
    inner = data.get("installed", data) if isinstance(data, dict) else {}
    cid = str(inner.get("client_id") or "").strip()
    secret = str(inner.get("client_secret") or "").strip()
    if not cid.endswith(".apps.googleusercontent.com") or not secret:
        raise ValueError("The client file has no client_id/client_secret pair in it.")
    return Client(cid, secret)


def load_client(settings) -> Client | None:
    path = drive_dir(settings) / "client.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return Client(data["client_id"], data["client_secret"])
    except (OSError, ValueError, KeyError):
        return None


def save_client(settings, client: Client) -> None:
    d = drive_dir(settings)
    d.mkdir(parents=True, exist_ok=True)
    (d / "client.json").write_text(
        json.dumps({"client_id": client.client_id, "client_secret": client.client_secret}),
        encoding="utf-8",
    )


def load_token(settings) -> Token | None:
    path = drive_dir(settings) / "token.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not data.get("refresh_token"):
            return None
        return Token(data["refresh_token"], data.get("email", ""))
    except (OSError, ValueError):
        return None


def save_token(settings, token: Token) -> None:
    d = drive_dir(settings)
    d.mkdir(parents=True, exist_ok=True)
    path = d / "token.json"
    path.write_text(
        json.dumps({"refresh_token": token.refresh_token, "email": token.email}),
        encoding="utf-8",
    )
    try:
        path.chmod(0o600)
    except OSError:
        pass  # Windows: the data dir is already the service account's own


def clear_token(settings) -> None:
    try:
        (drive_dir(settings) / "token.json").unlink()
    except FileNotFoundError:
        pass


def email_from_id_token(id_token: str) -> str:
    """The signed-in address, for display only. Not verified, and not used
    for any decision: Google just handed it to us over TLS."""
    try:
        payload = id_token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return str(json.loads(base64.urlsafe_b64decode(payload)).get("email") or "")
    except (IndexError, ValueError):
        return ""


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)[:96]
    import hashlib

    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .rstrip(b"=")
        .decode()
    )
    return verifier, challenge


def auth_url(client: Client, redirect_uri: str, state: str, challenge: str) -> str:
    from urllib.parse import urlencode

    return f"{AUTH_URL}?" + urlencode(
        {
            "client_id": client.client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": SCOPES,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            # offline + consent: a refresh token every time, including a
            # re-connect after the owner revoked access.
            "access_type": "offline",
            "prompt": "consent",
        }
    )


def exchange_code(client: Client, code: str, verifier: str, redirect_uri: str,
                  http: httpx.Client | None = None) -> Token:
    """Authorization code -> refresh token. Synchronous: it runs in the one-shot
    loopback listener's own thread (setup/drive.py)."""
    own = http is None
    http = http or httpx.Client(timeout=30)
    try:
        res = http.post(
            TOKEN_URL,
            data={
                "client_id": client.client_id,
                "client_secret": client.client_secret,
                "code": code,
                "code_verifier": verifier,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
        )
    finally:
        if own:
            http.close()
    body = _json_or_empty(res)
    if res.status_code != 200 or not body.get("refresh_token"):
        raise DriveAuthError(
            f"Google refused the sign-in: {body.get('error_description') or body.get('error') or res.status_code}",
            res.status_code,
        )
    # The token answer lists what was granted (RFC 6749 5.1); a missing list
    # proves nothing, so only a list without Drive in it is refused.
    granted = str(body.get("scope") or "").split()
    if granted and DRIVE_SCOPE not in granted:
        raise DriveAuthError(SCOPE_MISSING, 403)
    return Token(body["refresh_token"], email_from_id_token(body.get("id_token", "")))


def _json_or_empty(res: httpx.Response) -> dict:
    try:
        data = res.json()
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def _q(value: str) -> str:
    """Quote a value for a Drive query string."""
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def props_query(props: dict[str, str]) -> str:
    parts = [
        f"appProperties has {{ key={_q(k)} and value={_q(v)} }}" for k, v in props.items()
    ]
    parts.append("trashed = false")
    return " and ".join(parts)


# ---- The Drive calls ------------------------------------------------------------


def _range_size(content_range: str) -> int | None:
    """The total size in a 416's ``Content-Range: bytes */<size>``."""
    m = re.fullmatch(r"\s*bytes\s+\*/(\d+)\s*", content_range or "")
    return int(m.group(1)) if m else None


class Drive:
    """An authorised Drive session. One per poller, reused across cycles."""

    def __init__(self, client: Client, token: Token, http: httpx.AsyncClient):
        self.client = client
        self.token = token
        self.http = http
        self._access = ""
        self._expires = 0.0
        self._root: str | None = None

    async def _bearer(self) -> str:
        if self._access and time.monotonic() < self._expires - 60:
            return self._access
        try:
            res = await self.http.post(
                TOKEN_URL,
                data={
                    "client_id": self.client.client_id,
                    "client_secret": self.client.client_secret,
                    "refresh_token": self.token.refresh_token,
                    "grant_type": "refresh_token",
                },
            )
        except httpx.HTTPError as exc:
            # A dropped connection here is as passing as one on any other
            # call. Escaping as a raw httpx error, it was answered 500 and the
            # recording deleted — whenever the token fell due mid-download.
            raise DriveError(
                f"Could not reach Google to refresh the sign-in ({exc.__class__.__name__})."
            ) from exc
        body = _json_or_empty(res)
        if res.status_code != 200 or not body.get("access_token"):
            if body.get("error") == "admin_policy_enforced":
                # A Workspace admin has restricted this app. Google documents
                # this code for the sign-in page; what a refresh answers then
                # has not been observed, so it is matched by its code alone.
                # No retry helps, and neither does signing in alone.
                raise DriveAuthError(
                    "The Google Workspace admin has blocked this app's access to Drive "
                    f"({str(body.get('error_description') or body.get('error')).rstrip('.')}). "
                    "Ask them to allow it, then Connect Google Drive again on this dashboard.",
                    res.status_code,
                )
            if body.get("error") == "deleted_client":
                # Google's OAuth error list documents this code: the client is
                # gone (deleted in Google Cloud, or by Google after long
                # disuse). Its wording on a refresh has not been observed, so
                # it is matched by its code alone; signing in cannot help.
                raise DriveAuthError(
                    "Google says the sign-in client this server uses no longer exists. Make a new "
                    "OAuth client in Google Cloud (docs/SETUP_DRIVE.md, step 1.5), load its file on this "
                    "dashboard, then Connect Google Drive again.",
                    res.status_code,
                )
            if body.get("error") in ("invalid_grant", "unauthorized_client", "invalid_client"):
                # invalid_grant is OAuth's word for a refresh token that was
                # revoked or has expired. Google expires them after SEVEN DAYS
                # while the consent screen is in "Testing" — documented, and
                # the likeliest cause if this recurs weekly.
                raise DriveAuthError(
                    "Google signed this server out of Drive "
                    f"({str(body.get('error_description') or body.get('error')).rstrip('.')}). "
                    "Connect Google Drive again on this dashboard. If it happens "
                    "every week, the Google Cloud project's consent screen is "
                    "still in Testing: set it to In production.",
                    res.status_code,
                )
            raise DriveError(
                f"Could not refresh the Google sign-in ({res.status_code}).", res.status_code
            )
        self._access = body["access_token"]
        self._expires = time.monotonic() + float(body.get("expires_in") or 3600)
        return self._access

    async def _call(self, method: str, url: str, *, retry_auth: bool = True, **kw) -> httpx.Response:
        headers = dict(kw.pop("headers", {}) or {})
        headers["Authorization"] = f"Bearer {await self._bearer()}"
        try:
            res = await self.http.request(method, url, headers=headers, **kw)
        except httpx.HTTPError as exc:
            raise DriveError(f"Google Drive did not answer ({exc.__class__.__name__}).") from exc
        if res.status_code == 401 and retry_auth:
            self._access = ""
            return await self._call(method, url, retry_auth=False, headers=headers, **kw)
        if res.status_code >= 400:
            if scope_missing(res.status_code, res.text):
                raise DriveAuthError(SCOPE_MISSING, 403)
            body = _json_or_empty(res)
            err = body.get("error") if isinstance(body.get("error"), dict) else {}
            exc = DriveError(
                f"Google Drive returned {res.status_code}: {err.get('message') or res.text[:200]}",
                res.status_code,
            )
            exc.rate_limited = res.status_code == 403 and _rate_limited(res.text)
            raise exc
        return res

    async def find(self, props: dict[str, str], *, fields: str = "id,name,appProperties,createdTime,size",
                   order: str = "createdTime", limit: int = 100) -> list[dict[str, Any]]:
        # Google may answer with fewer files than asked for ("The service may
        # return fewer than this value") and says the list ends only where
        # nextPageToken is absent. One page read as the whole list made the
        # sweep delete the recording of a request it had not been shown.
        found: list[dict[str, Any]] = []
        token = ""
        for _ in range(_MAX_PAGES):
            params = {
                "q": props_query(props),
                "fields": f"nextPageToken,files({fields})",
                "orderBy": order,
                "pageSize": str(limit),
                "spaces": "drive",
            }
            if token:
                params["pageToken"] = token
            body = _json_or_empty(await self._call("GET", f"{API}/files", params=params))
            if not isinstance(body.get("files"), list):
                # Not an empty folder: an empty one still says "files": [].
                raise DriveError("Google Drive's list of files came back without the list.")
            found.extend(body["files"])
            token = body.get("nextPageToken") or ""
            if not token or len(found) >= limit:
                return found[:limit]
        raise DriveError(f"Google Drive's list of files did not end after {_MAX_PAGES} pages.")

    def forget_root(self) -> None:
        """Look the folder up afresh next time (it may have been binned)."""
        self._root = None

    async def root(self) -> str:
        """The Notation folder: where the relay's files sit, so the owner can
        see them. Whichever end gets here first makes it; the oldest wins if
        both did at once."""
        if self._root:
            return self._root
        found = await self.find({KIND: "root"}, fields="id,createdTime", limit=10)
        if found:
            self._root = found[0]["id"]
            return self._root
        res = await self._call(
            "POST",
            f"{API}/files",
            params={"fields": "id"},
            json={"name": ROOT_NAME, "mimeType": FOLDER_MIME, "appProperties": {KIND: "root"}},
        )
        self._root = _json_or_empty(res)["id"]
        return self._root

    async def create(self, name: str, data: bytes, props: dict[str, str],
                     mime: str = "application/json") -> str:
        meta = {"name": name, "parents": [await self.root()], "appProperties": props}
        if len(data) > _MULTIPART_MAX:
            return await self._resumable(meta, data, mime)
        boundary = f"notation-{uuid.uuid4().hex}"
        body = (
            f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".encode()
            + json.dumps(meta).encode()
            + f"\r\n--{boundary}\r\nContent-Type: {mime}\r\n\r\n".encode()
            + data
            + f"\r\n--{boundary}--\r\n".encode()
        )
        res = await self._call(
            "POST",
            f"{UPLOAD_API}/files",
            params={"uploadType": "multipart", "fields": "id"},
            headers={"Content-Type": f"multipart/related; boundary={boundary}"},
            content=body,
        )
        return _json_or_empty(res)["id"]

    async def _resumable(self, meta: dict, data: bytes, mime: str) -> str:
        start = await self._call(
            "POST",
            f"{UPLOAD_API}/files",
            params={"uploadType": "resumable", "fields": "id"},
            headers={"X-Upload-Content-Type": mime, "X-Upload-Content-Length": str(len(data))},
            json=meta,
        )
        session = start.headers.get("location")
        if not session:
            raise DriveError("Google Drive opened no upload session.")
        total = len(data)
        offset = 0
        best = 0  # the most Google has ever said it has
        failures = 0
        while True:
            chunk = data[offset: offset + _CHUNK]
            end = offset + len(chunk) - 1
            reason = ""
            try:
                res = await self.http.put(
                    session,
                    content=chunk,
                    headers={"Content-Range": f"bytes {offset}-{end}/{total}"},
                )
            except httpx.HTTPError as exc:
                res = None
                reason = exc.__class__.__name__
            if res is not None and res.status_code in (200, 201):
                return _json_or_empty(res)["id"]
            if res is not None and res.status_code == 308:
                # Range says how much Google has; no Range means nothing yet.
                offset = _received(res.headers.get("range"))
                if offset > best:
                    best, failures = offset, 0
                    continue
                reason = "no progress"
            elif res is not None:
                exc = DriveError(f"Google Drive refused part of an upload ({res.status_code}).",
                                 res.status_code)
                exc.rate_limited = res.status_code == 403 and _rate_limited(res.text)
                if not transient(exc):
                    raise exc
                reason = str(res.status_code)
            # A passing error, a dropped connection, or a piece that got no
            # further: ask how much arrived and go on from there, as Google's
            # upload guide says. Only progress past the best so far resets the
            # count, so this cannot go round for ever.
            failures += 1
            if failures > _UPLOAD_RETRIES:
                status = res.status_code if res is not None else None
                raise DriveError(f"An upload to Google Drive kept failing ({reason}).", status or 0)
            await asyncio.sleep(min(_BACKOFF_MAX_SEC, 2 ** failures))
            try:
                probe = await self.http.put(
                    session, content=b"", headers={"Content-Range": f"bytes */{total}"})
            except httpx.HTTPError:
                continue
            if probe.status_code in (200, 201):
                return _json_or_empty(probe)["id"]
            if probe.status_code == 308:
                offset = _received(probe.headers.get("range"))
                if offset > best:
                    best, failures = offset, 0
            elif probe.status_code in (404, 410):
                raise DriveError("Google Drive closed the upload before it finished.", probe.status_code)

    async def read(self, file_id: str) -> bytes:
        res = await self._call("GET", f"{API}/files/{_path_id(file_id)}", params={"alt": "media"})
        return res.content

    async def download(self, file_id: str, dest: Path) -> int:
        """Stream a file to disk: a meeting WAV is ~600 MB and must never be
        held in memory whole.

        A broken connection or a passing error (``transient``) is waited out
        and the download goes on from the byte it reached, with a Range header
        (Google's download guide documents the header; the 206 it answers and
        the 416 for a Range past the end are plain HTTP, RFC 9110), so one blip
        on the home network does not cost the owner a 600 MB upload. The token
        refresh is inside that too: the hourly token falling due beside a blip
        started the download again from byte 0 (found by review).
        _DOWNLOAD_TRIES in a row that get no further end it; a try that gets
        further starts the count again."""
        url = f"{API}/files/{_path_id(file_id)}"
        written = 0
        failures = 0
        while True:
            before = written
            try:
                try:
                    headers = {"Authorization": f"Bearer {await self._bearer()}"}
                except DriveAuthError:
                    raise
                except DriveError as exc:
                    if not transient(exc):
                        raise
                    raise _Again(exc) from exc
                if written:
                    headers["Range"] = f"bytes={written}-"
                async with self.http.stream("GET", url, params={"alt": "media"}, headers=headers) as res:
                    if res.status_code == 200 and written:
                        written = 0  # the Range was ignored: the whole file again
                    if res.status_code == 416 and written:
                        # Every byte had arrived when the connection broke (a
                        # file an exact multiple of a piece): a Range past
                        # the end is "nothing left", as plain HTTP answers it.
                        await res.aread()
                        size = _range_size(res.headers.get("content-range", ""))
                        if size is None:
                            # No Content-Range: neither Google nor RFC 9110's
                            # SHOULD guarantees one. Ask the file's size rather
                            # than guess: taken for "finished", a recording cut
                            # short would be transcribed as the whole meeting.
                            size = await self._size(file_id)
                        if size == written:
                            return written
                    if res.status_code not in (200, 206):
                        text = (await res.aread()).decode("utf-8", "replace")
                        if res.status_code == 401:
                            self._access = ""
                        # Only a 200 or 206 is the file: a redirect saved as
                        # the recording would be transcribed as silence.
                        exc = DriveError(
                            f"Google Drive returned {res.status_code} for a download.", res.status_code)
                        exc.rate_limited = res.status_code == 403 and _rate_limited(text)
                        if not (transient(exc) or res.status_code == 401):
                            raise exc
                        raise _Again(exc)
                    with dest.open("ab" if written else "wb") as fh:
                        async for part in res.aiter_bytes(_DOWNLOAD_PIECE):
                            fh.write(part)
                            written += len(part)
                return written
            except (httpx.HTTPError, _Again) as exc:
                if written > before:
                    failures = 0
                failures += 1
                cause = exc.error if isinstance(exc, _Again) else None
                if failures >= _DOWNLOAD_TRIES:
                    if cause is not None:
                        raise cause
                    raise DriveError(
                        f"A download from Google Drive kept breaking off ({exc.__class__.__name__})."
                    ) from exc
                await asyncio.sleep(min(_BACKOFF_MAX_SEC, 2 ** (failures - 1)))

    async def _size(self, file_id: str) -> int | None:
        """A file's size in bytes (Drive v3 gives it as an int64 string), or
        None. A passing failure here is the download's to wait out."""
        try:
            res = await self._call("GET", f"{API}/files/{_path_id(file_id)}", params={"fields": "size"})
        except DriveAuthError:
            raise
        except DriveError as exc:
            if not transient(exc):
                raise
            raise _Again(exc) from exc
        try:
            return int(_json_or_empty(res).get("size"))
        except (TypeError, ValueError):
            return None

    async def rewrite(self, file_id: str, data: bytes, mime: str = "application/json") -> None:
        """Replace a small file's content in place (the heartbeat)."""
        await self._call(
            "PATCH", f"{UPLOAD_API}/files/{_path_id(file_id)}",
            params={"uploadType": "media", "fields": "id"},
            headers={"Content-Type": mime}, content=data,
        )

    async def set_props(self, file_id: str, props: dict[str, str]) -> None:
        await self._call(
            "PATCH", f"{API}/files/{_path_id(file_id)}", params={"fields": "id"},
            json={"appProperties": props},
        )

    async def delete(self, file_id: str) -> None:
        try:
            await self._call("DELETE", f"{API}/files/{_path_id(file_id)}")
        except DriveError as exc:
            if exc.status != 404:
                raise


def _path_id(file_id: str) -> str:
    """A file id in a URL path: encoded, so an id can never become a path."""
    return quote(str(file_id), safe="")


def _received(range_header: str | None) -> int:
    """The next byte to send, from a 308's Range ("bytes=0-1048575")."""
    if not range_header:
        return 0
    try:
        return int(range_header.rsplit("-", 1)[1]) + 1
    except (IndexError, ValueError):
        return 0
