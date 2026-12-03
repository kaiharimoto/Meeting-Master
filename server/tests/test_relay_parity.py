"""The two ends of the Drive relay agree, file for file.

The laptop's end (app/src/main/drive/relay.js) is run under Node and writes
its requests exactly as it does in the app; this server's poller answers
them; the laptop's end reads the answers back. Neither side is re-described
here — a field renamed on one end and not the other fails this test, which
is the drift test_drive_relay.py alone cannot see (it writes the laptop's
requests by hand).

Google itself is out of the loop on purpose: the laptop's Drive calls are
replaced by an in-memory folder, and the files it holds are carried over to
the fake Google the server reads. Each end's own Google calls are covered by
its own tests (test_drive_relay.py, app/test/unit/drive*.test.js).
"""

from __future__ import annotations

import base64
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from app.config import APP_VERSION
from app.relay import poller

from .test_drive_relay import MEETING, TOKEN, google, relay  # noqa: F401 — fixtures

_RELAY_JS = Path(__file__).resolve().parents[2] / "app" / "src" / "main" / "drive" / "relay.js"

# The laptop's relay over an in-memory folder. Modes: submit, collect, heartbeat.
_NODE_SCRIPT = r"""
const fs = require('node:fs');
const { Relay } = require(process.argv[1]);
const { mode, req, rid, files } = JSON.parse(fs.readFileSync(0, 'utf8'));

class MemoryDrive {
  constructor(files) { this.files = files || []; this.n = 0; }
  matches(f, props) { return Object.entries(props).every(([k, v]) => (f.props || {})[k] === v); }
  async find(props) {
    return this.files.filter((f) => this.matches(f, props)).map((f) => ({ id: f.id, appProperties: f.props }));
  }
  add(name, bytes, props, mime) {
    const id = `mem${++this.n}`;
    this.files.push({ id, name, props, mime, content: Buffer.from(bytes).toString('base64') });
    return id;
  }
  async create(name, data, props, mime = 'application/json') { return this.add(name, Buffer.from(data), props, mime); }
  async upload(path, name, props, mime) { return this.add(name, fs.readFileSync(path), props, mime); }
  async read(id) { return Buffer.from(this.files.find((f) => f.id === id).content, 'base64'); }
  async delete(id) { this.files = this.files.filter((f) => f.id !== id); }
}

(async () => {
  const drive = new MemoryDrive(files);
  const relay = new Relay({ drive });
  let out;
  if (mode === 'submit') {
    out = { rid: await relay.submit(req), files: drive.files };
  } else if (mode === 'collect') {
    const res = await relay.collect(rid);
    out = res && {
      status: res.status,
      contentType: res.headers.get('content-type'),
      via: res.headers.get('x-notation-via'),
      body: Buffer.from(await res.arrayBuffer()).toString('base64'),
      left: drive.files.filter((f) => f.props.rid === rid).length,
    };
  } else {
    out = await relay.heartbeat();
  }
  process.stdout.write(JSON.stringify(out));
})().catch((err) => { console.error(err); process.exit(1); });
"""

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def _laptop(payload: dict):
    out = subprocess.run(
        ["node", "-e", _NODE_SCRIPT, str(_RELAY_JS)],
        input=json.dumps(payload).encode(), capture_output=True, timeout=30,
    )
    assert out.returncode == 0, out.stderr.decode()
    return json.loads(out.stdout or b"null")


def _send(google, relay, req: dict, *, tmp_path: Path | None = None):  # noqa: F811
    """The laptop writes the request; the files cross to Google; the server
    answers; the laptop reads the answer. Returns the laptop's view of it."""
    sent = _laptop({"mode": "submit", "req": {"deadline": 10**13, **req}})
    rid, files = sent["rid"], sent["files"]
    # Drive gives each file its id; the laptop's in-memory ids are carried over.
    ids = {}
    for f in files:
        if f["props"]["notation"] == "blob":
            ids[f["id"]] = google.add(f["name"], base64.b64decode(f["content"]), f["props"], mime=f["mime"])
    for f in files:
        if f["props"]["notation"] == "req":
            doc = json.loads(base64.b64decode(f["content"]))
            for ref in (doc.get("files") or {}).values():
                ref["id"] = ids[ref["id"]]
            google.add(f["name"], json.dumps(doc).encode(), f["props"])
    relay.run()
    return _collect(google, rid)


def _collect(google, rid):  # noqa: F811
    answers = [
        {"id": f["id"], "name": f["name"], "props": f["appProperties"], "mime": f["mimeType"],
         "content": base64.b64encode(f["content"]).decode()}
        for f in google.by_kind("res")
    ]
    got = _laptop({"mode": "collect", "rid": rid, "files": answers})
    if got:
        got["body"] = base64.b64decode(got["body"])
    return got


def test_a_plain_call_comes_back_as_the_route_answered_it(relay, google, client):  # noqa: F811
    got = _send(google, relay, {"method": "GET", "path": "/live/config", "auth": TOKEN})
    direct = client.get("/live/config", headers={"Authorization": TOKEN})
    assert got["status"] == direct.status_code == 200
    assert json.loads(got["body"]) == direct.json()
    assert got["contentType"].startswith("application/json")
    assert got["via"] == "google-drive"
    assert got["left"] == 0, "the laptop deletes the answer it read"


def test_a_recording_crosses_and_becomes_a_job_the_laptop_can_follow(relay, google, client, tmp_path):  # noqa: F811
    audio = tmp_path / "meeting.wav"
    audio.write_bytes(b"RIFF" + b"\0" * 4096)
    meeting = {**MEETING, "details": {**MEETING["details"], "title": "Café — ✓ review"}}
    got = _send(google, relay, {
        "method": "POST", "path": "/jobs", "auth": TOKEN,
        "form": {"meeting": json.dumps(meeting)},
        "files": {"file": {"path": str(audio), "name": "meeting.wav", "type": "audio/wav"}},
    })
    assert got["status"] == 202, got["body"]
    job_id = json.loads(got["body"])["id"]
    seen = client.get(f"/jobs/{job_id}", headers={"Authorization": TOKEN}).json()
    assert seen["meeting"]["details"]["title"] == "Café — ✓ review", "UTF-8 survives both ends"
    assert google.by_kind("blob") == []

    followed = _send(google, relay, {"method": "GET", "path": f"/jobs/{job_id}", "auth": TOKEN})
    assert followed["status"] == 200
    assert json.loads(followed["body"])["id"] == job_id


def test_a_query_string_and_a_json_body_arrive_intact(relay, google, client):  # noqa: F811
    got = _send(google, relay, {"method": "GET", "path": "/logs/tail", "auth": TOKEN, "query": {"lines": "5"}})
    direct = client.get("/logs/tail", params={"lines": "5"}, headers={"Authorization": TOKEN})
    assert got["status"] == direct.status_code
    got = _send(google, relay, {"method": "POST", "path": "/live/warmup", "auth": TOKEN, "json": {}})
    direct = client.post("/live/warmup", json={}, headers={"Authorization": TOKEN})
    assert got["status"] == direct.status_code


def test_the_wrong_token_is_refused_the_same_way_both_ways(relay, google, client):  # noqa: F811
    got = _send(google, relay, {"method": "GET", "path": "/jobs", "auth": "Bearer wrong"})
    direct = client.get("/jobs", headers={"Authorization": "Bearer wrong"})
    assert got["status"] == direct.status_code == 401


def test_a_binary_answer_crosses_byte_for_byte(relay, google, client):  # noqa: F811
    raw = bytes(range(256))
    client.portal.call(relay._answer, "bin-1", 200, raw, "application/octet-stream")
    got = _collect(google, "bin-1")
    assert got["status"] == 200
    assert got["body"] == raw
    assert got["contentType"] == "application/octet-stream"


def test_the_laptop_reads_the_servers_heartbeat(relay, google):  # noqa: F811
    relay.run()
    beats = [
        {"id": f["id"], "name": f["name"], "props": f["appProperties"], "mime": f["mimeType"],
         "content": base64.b64encode(f["content"]).decode()}
        for f in google.by_kind("heartbeat")
    ]
    beat = _laptop({"mode": "heartbeat", "files": beats})
    assert beat["version"] == APP_VERSION
    assert beat["v"] == poller.PROTOCOL
    assert beat["at"] > 0


def test_both_ends_speak_the_same_protocol_version():
    source = _RELAY_JS.read_text(encoding="utf-8")
    assert f"const PROTOCOL = {poller.PROTOCOL};" in source
