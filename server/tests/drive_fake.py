"""A stand-in for the slice of Google's REST API the Drive relay uses.

It answers at the HTTP level (an httpx MockTransport), so the real
app.relay.gdrive.Drive is what gets exercised: its query strings, its
multipart/related and resumable uploads, its property updates.

DOCUMENTED, NOT OBSERVED. Every shape below is taken from Google's Drive v3
and OAuth 2.0 documentation; nobody has yet run this relay against the real
service. Where Google's docs leave something open, the fake picks the
behaviour the relay must survive, and says so. When the first real run
disagrees with anything here, change this file to what was OBSERVED and mark
it with the date — the lesson of tests/stubs/fake_claude.py in CLAUDE.md.
"""

from __future__ import annotations

import json
import re
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs

import httpx

ACCESS = "fake-access-token"
_PROP = re.compile(r"appProperties has \{ key='((?:[^'\\]|\\.)*)' and value='((?:[^'\\]|\\.)*)' \}")

_DEFAULT_FILE_FIELDS = ("kind", "id", "name", "mimeType")


def _masked(fields: str) -> tuple[str, ...]:
    """The file fields a files.list field mask asks for (``files(a,b)``)."""
    m = re.search(r"files\(([^)]*)\)", fields or "")
    if not m:
        return _DEFAULT_FILE_FIELDS
    return tuple(k.strip() for k in m.group(1).split(",") if k.strip())



class _Breaking(httpx.AsyncByteStream):
    """A download that sends some bytes and then loses the connection."""

    def __init__(self, head: bytes):
        self.head = head

    async def __aiter__(self):
        yield self.head
        raise httpx.ReadError("connection reset")

    async def aclose(self) -> None:
        pass


class FakeGoogle:
    def __init__(self, refresh_token: str = "fake-refresh"):
        self.refresh_tokens = {refresh_token}
        self.files: dict[str, dict] = {}
        self.sessions: dict[str, dict] = {}
        self.calls: list[tuple[str, str]] = []
        self._clock = datetime.now(timezone.utc)
        # Injected failures: [method, path regex, status, times left].
        self.failures: list[list] = []
        # Bytes a resumable session keeps of its next chunk (a partial 308).
        self.partial_next: int | None = None
        # (file id, bytes): that file's next download breaks off after so many.
        self.break_download: tuple[str, int] | None = None
        # More of them, in order: (file id, bytes) per download that breaks.
        self.break_downloads: list[tuple[str, int]] = []
        # Answer a ranged download with the whole file and 200, as an HTTP
        # server that ignores Range may; and the Range each download asked for.
        self.ignore_range = False
        # A 416 without its Content-Range; and a 416 to every Range, as a
        # server that cannot resume might answer.
        self.bare_416 = False
        self.refuse_ranges = False
        # The token endpoint drops the connection this many times (a home
        # network blip when the hour's access token falls due).
        self.drop_token = 0
        self.range_asks: list[str | None] = []
        # The next upload piece is stored, and then the connection drops
        # before its answer arrives.
        self.lose_answer_next = False
        # Every upload piece is answered 308 and nothing is kept.
        self.stuck_sessions = False
        self.page_max = 0  # >0: list no more than this many files a page
        self.empty_pages = 0  # the next N listings start with an empty page that says more follow
        self.broken_lists = 0  # the next N listings answer 200 without their list

    # ---- helpers the tests use ------------------------------------------------

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def tick(self, seconds: float = 1) -> None:
        self._clock += timedelta(seconds=seconds)

    def add(self, name: str, content: bytes, props: dict, *, mime="application/json",
            created: datetime | None = None) -> str:
        fid = uuid.uuid4().hex[:16]
        self.files[fid] = {
            "id": fid,
            "name": name,
            "mimeType": mime,
            "parents": [],
            "appProperties": dict(props),
            "createdTime": (created or self._clock).isoformat().replace("+00:00", "Z"),
            "content": content,
            "trashed": False,
        }
        self.tick()
        return fid

    def fail(self, method: str, path_re: str, status: int, times: int = 1,
             reason: str = "backendError") -> None:
        """The next ``times`` matching calls answer ``status`` (Google's
        documented transient errors are 5xx, 429, and a 403 whose reason is
        rateLimitExceeded or userRateLimitExceeded; the relay must survive
        them)."""
        self.failures.append([method, path_re, status, times, reason])

    def trash(self, fid: str) -> None:
        """The owner puts a folder in the bin. Documented: files in a binned
        folder count as trashed too."""
        self.files[fid]["trashed"] = True
        for f in self.files.values():
            if fid in f["parents"]:
                f["trashed"] = True

    def by_kind(self, kind: str) -> list[dict]:
        return [f for f in self.files.values() if f["appProperties"].get("notation") == kind]

    # ---- the API ---------------------------------------------------------------

    def handle(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        self.calls.append((request.method, url.path))
        for rule in self.failures:
            if rule[3] > 0 and rule[0] == request.method and re.search(rule[1], str(url)):
                rule[3] -= 1
                if rule[2] == 0:  # the connection dropped: no answer at all
                    raise httpx.ConnectError("connection reset", request=request)
                # The documented error shape: errors[].reason names the cause.
                return httpx.Response(rule[2], json={"error": {
                    "code": rule[2], "message": "Backend Error",
                    "errors": [{"domain": "usageLimits", "reason": rule[4]}],
                }})
        if url.host == "oauth2.googleapis.com" and url.path == "/token":
            if self.drop_token:
                self.drop_token -= 1
                raise httpx.ConnectError("network is unreachable", request=request)
            return self._token(request)
        q = parse_qs(url.query.decode())
        path = url.path
        # Documented: the resumable session URI is itself the credential; the
        # examples send its chunks with no Authorization header.
        if path.startswith("/upload/drive/v3/files") and "upload_id" in q:
            return self._resume(request, q["upload_id"][0])
        if request.headers.get("authorization") != f"Bearer {ACCESS}":
            return httpx.Response(401, json={"error": {"code": 401, "message": "Invalid Credentials"}})
        m = re.fullmatch(r"/(upload/)?drive/v3/files(?:/([^/]+))?", path)
        if not m:
            return httpx.Response(404, json={"error": {"message": f"no route {path}"}})
        upload, fid = bool(m.group(1)), m.group(2)

        if request.method == "GET" and fid is None:
            return self._list(q)
        if request.method == "POST" and fid is None:
            kind = (q.get("uploadType") or [""])[0]
            if upload and kind == "multipart":
                return self._multipart(request)
            if upload and kind == "resumable":
                sid = uuid.uuid4().hex
                self.sessions[sid] = {"meta": json.loads(request.content), "buf": b""}
                return httpx.Response(200, headers={
                    "location": f"https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id={sid}"
                })
            meta = json.loads(request.content)
            return httpx.Response(200, json={"id": self._create(meta, b"")})
        f = self.files.get(fid or "")
        # Documented: a file in the bin is still there by its id — it can be
        # read and updated until it is deleted for good. Only searches leave
        # it out ("trashed = false"). This fake used to answer 404, the
        # opposite, and a test passed that the real Drive would fail.
        if f is None:
            return httpx.Response(404, json={"error": {"code": 404, "message": "File not found"}})
        if request.method == "GET" and q.get("alt") == ["media"]:
            content = f["content"]
            status = 200
            # Google's download guide documents the Range header; the 206 and
            # just those bytes are plain HTTP (RFC 9110), as is the 416 below.
            self.range_asks.append(request.headers.get("range"))
            m = re.fullmatch(r"bytes=(\d+)-", request.headers.get("range") or "")
            if m and not self.ignore_range:
                if int(m.group(1)) >= len(content) or self.refuse_ranges:
                    # Plain HTTP (RFC 9110) for a Range that starts past the
                    # end; Google's download page does not say otherwise. Its
                    # Content-Range is a SHOULD, so a 416 may come without.
                    return httpx.Response(
                        416, headers={} if self.bare_416 else {"content-range": f"bytes */{len(content)}"},
                        json={"error": {"code": 416, "message": "Request range not satisfiable"}},
                    )
                content, status = content[int(m.group(1)):], 206
            if self.break_download and self.break_download[0] == fid:
                cut = self.break_download[1]
                self.break_download = None
                return httpx.Response(status, stream=_Breaking(content[:cut]))
            if self.break_downloads and self.break_downloads[0][0] == fid:
                cut = self.break_downloads.pop(0)[1]
                return httpx.Response(status, stream=_Breaking(content[:cut]))
            return httpx.Response(status, content=content)
        if request.method == "GET":
            # Documented (files.get): the metadata, filtered by the field mask;
            # size is an int64, which Drive v3 writes as a string.
            meta = {"id": fid, "name": f["name"], "mimeType": f.get("mimeType", ""),
                    "size": str(len(f["content"])), "appProperties": f["appProperties"]}
            meta["kind"] = "drive#file"
            wanted = [k.strip() for k in (q.get("fields") or [""])[0].split(",") if k.strip()]
            return httpx.Response(200, json={k: meta[k] for k in (wanted or _DEFAULT_FILE_FIELDS) if k in meta})
        if request.method == "PATCH" and upload:
            f["content"] = request.content
            return httpx.Response(200, json={"id": fid})
        if request.method == "PATCH":
            # Documented: appProperties in an update MERGE; a null value clears a key.
            for k, v in (json.loads(request.content).get("appProperties") or {}).items():
                if v is None:
                    f["appProperties"].pop(k, None)
                else:
                    f["appProperties"][k] = v
            return httpx.Response(200, json={"id": fid})
        if request.method == "DELETE":
            del self.files[fid]
            return httpx.Response(204)
        return httpx.Response(405)

    def _token(self, request: httpx.Request) -> httpx.Response:
        form = parse_qs(request.content.decode())
        if form.get("grant_type") == ["refresh_token"]:
            if form.get("refresh_token", [""])[0] in self.refresh_tokens:
                return httpx.Response(200, json={"access_token": ACCESS, "expires_in": 3599})
            if form.get("refresh_token", [""])[0] == "deleted-client":
                # Google's documented code for an OAuth client that no longer
                # exists; the status and wording on a refresh have not been
                # observed (placeholders), and the client matches the code alone.
                return httpx.Response(401, json={"error": "deleted_client",
                                                 "error_description": "The OAuth client was deleted."})
            if form.get("refresh_token", [""])[0] == "admin-blocked":
                # admin_policy_enforced is Google's documented error code for a
                # Workspace admin's restriction (OAuth guide, error codes). Its
                # wording on a refresh has not been observed: the reason here
                # is a placeholder, and the code is what the client matches.
                return httpx.Response(400, json={"error": "admin_policy_enforced",
                                                 "error_description": "Blocked by the admin."})
            # The OAuth error code is RFC 6749's; the description is the
            # wording widely reported for a revoked or expired Google token.
            return httpx.Response(400, json={
                "error": "invalid_grant",
                "error_description": "Token has been expired or revoked.",
            })
        return httpx.Response(400, json={"error": "unsupported_grant_type"})

    def _create(self, meta: dict, content: bytes) -> str:
        fid = self.add(meta.get("name", ""), content, meta.get("appProperties") or {},
                       mime=meta.get("mimeType", "application/octet-stream"))
        self.files[fid]["parents"] = list(meta.get("parents") or [])
        return fid

    def _list(self, q: dict) -> httpx.Response:
        query = (q.get("q") or [""])[0]
        wanted = [(k.replace("\\'", "'"), v.replace("\\'", "'")) for k, v in _PROP.findall(query)]
        assert "trashed = false" in query, "every relay query must exclude the bin"
        hits = [
            f for f in self.files.values()
            if not f["trashed"] and all(f["appProperties"].get(k) == v for k, v in wanted)
        ]
        hits.sort(key=lambda f: f["createdTime"])
        # Documented: "The service may return fewer than this value"; the list
        # ends only where nextPageToken is absent. `page_max` makes it do so.
        wants_pages = "nextPageToken" in (q.get("fields") or [""])[0]
        if self.broken_lists:
            self.broken_lists -= 1
            return httpx.Response(200, json={"kind": "drive#fileList"})
        if self.empty_pages and not q.get("pageToken"):
            self.empty_pages -= 1
            return httpx.Response(200, json={"files": [], **({"nextPageToken": "0"} if wants_pages else {})})
        start = int((q.get("pageToken") or ["0"])[0])
        size = int((q.get("pageSize") or ["100"])[0])
        if self.page_max:
            size = min(size, self.page_max)
        # Documented: a field mask filters the response to the fields asked
        # for; without one, files.list gives each file's kind, id, name and
        # mimeType. Found by review: returning every field, the fake could
        # not catch a listing that forgot appProperties — against Google,
        # every request would have been deleted as malformed.
        keys = _masked((q.get("fields") or [""])[0])
        body = {"files": [{k: f[k] for k in keys if k in f} for f in hits[start:start + size]]}
        if start + size < len(hits) and wants_pages:
            body["nextPageToken"] = str(start + size)
        return httpx.Response(200, json=body)

    def _multipart(self, request: httpx.Request) -> httpx.Response:
        ctype = request.headers["content-type"]
        assert ctype.startswith("multipart/related; boundary=")
        boundary = ctype.split("boundary=", 1)[1].encode()
        parts = [p for p in request.content.split(b"--" + boundary) if p.strip() not in (b"", b"--")]
        meta_part, data_part = parts[0], parts[1]
        meta = json.loads(meta_part.split(b"\r\n\r\n", 1)[1].rstrip(b"\r\n"))
        data = data_part.split(b"\r\n\r\n", 1)[1]
        data = data[:-2] if data.endswith(b"\r\n") else data
        return httpx.Response(200, json={"id": self._create(meta, data)})

    def _resume(self, request: httpx.Request, sid: str) -> httpx.Response:
        sess = self.sessions.get(sid)
        if sess is None:
            # Documented: a session that has ended (or expired) answers 404.
            return httpx.Response(404, json={"error": {"code": 404, "message": "Not Found"}})
        crange = request.headers["content-range"]
        have = len(sess["buf"])
        # Documented: "bytes */total" asks how much arrived — and once every
        # byte has, it answers 200 with the file, as the last piece would have.
        if crange.startswith("bytes */"):
            if have and have == int(crange[len("bytes */"):]):
                fid = self._create(sess.pop("meta"), sess.pop("buf"))
                del self.sessions[sid]
                return httpx.Response(200, json={"id": fid})
            headers = {"range": f"bytes=0-{have - 1}"} if have else {}
            return httpx.Response(308, headers=headers)
        m = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", crange)
        start, end, total = (int(x) for x in m.groups())
        assert start == have, f"a chunk from byte {start}, but Google has {have}"
        if self.stuck_sessions:
            headers = {"range": f"bytes=0-{have - 1}"} if have else {}
            return httpx.Response(308, headers=headers)
        data = request.content
        if self.partial_next is not None:
            data, self.partial_next = data[: self.partial_next], None
        sess["buf"] += data
        if self.lose_answer_next:
            self.lose_answer_next = False
            raise httpx.ReadError("connection reset after the piece was stored")
        if len(sess["buf"]) < total:
            return httpx.Response(308, headers={"range": f"bytes=0-{len(sess['buf']) - 1}"})
        fid = self._create(sess.pop("meta"), sess.pop("buf"))
        del self.sessions[sid]
        return httpx.Response(200, json={"id": fid})
