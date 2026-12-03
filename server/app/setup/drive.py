"""Dashboard routes for the Google Drive relay: save the client, sign in, sign out.

Loopback-only, under /setup, and deliberately NOT mirrored at /admin, like
/connection-code. Signing in sends the browser to Google and back to a
listener on THIS machine's loopback address, so it can only ever complete in
a browser on the home PC; and the client file and the sign-in are the keys to
a mailbox this server executes requests from.

The sign-in is Google's documented flow for desktop apps: a one-shot listener
on 127.0.0.1 at a free port, PKCE, and a state value checked on the way back.
"""

from __future__ import annotations

import html
import logging
import secrets
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from ..config import get_settings
from ..relay import gdrive, poller
from .routes import require_loopback

log = logging.getLogger(__name__)

router = APIRouter(prefix="/setup/drive", tags=["setup"], dependencies=[Depends(require_loopback)])

SIGN_IN_TIMEOUT_SEC = 10 * 60

_flow_lock = threading.Lock()
_flow: dict = {"server": None, "error": "", "done": False}


class ClientBody(BaseModel):
    clientJson: str


def _page(title: str, text: str) -> bytes:
    return (
        "<!doctype html><meta charset=utf-8><title>Notation</title>"
        "<body style=\"font:18px/1.5 'Segoe UI',Arial,sans-serif;color:#1a1a18;"
        "max-width:36em;margin:4em auto;padding:0 1em\">"
        f"<h1 style=\"font-weight:400;color:#2349a0\">{html.escape(title)}</h1>"
        f"<p>{html.escape(text)}</p></body>"
    ).encode("utf-8")


def _stop_flow() -> None:
    srv = _flow.get("server")
    _flow["server"] = None
    if srv is not None:
        threading.Thread(target=srv.shutdown, daemon=True).start()


def state() -> dict:
    settings = get_settings()
    client = gdrive.load_client(settings)
    token = gdrive.load_token(settings)
    return {
        "clientSaved": client is not None,
        "clientId": client.client_id if client else "",
        "signedIn": token is not None,
        "email": token.email if token else "",
        "signingIn": _flow.get("server") is not None,
        "signInError": _flow.get("error") or "",
        "relay": poller.status_dict(),
    }


@router.get("")
async def drive_state() -> dict:
    return state()


@router.post("/client")
async def save_client(body: ClientBody) -> dict:
    try:
        client = gdrive.parse_client(body.clientJson)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    settings = get_settings()
    previous = gdrive.load_client(settings)
    gdrive.save_client(settings, client)
    if previous and previous.client_id != client.client_id:
        # A sign-in belongs to the client it was made with.
        gdrive.clear_token(settings)
    return state()


@router.post("/connect")
async def connect() -> dict:
    settings = get_settings()
    client = gdrive.load_client(settings)
    if client is None:
        raise HTTPException(status_code=400, detail="Save the Google client file first.")

    verifier, challenge = gdrive.pkce_pair()
    expected_state = secrets.token_urlsafe(24)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 — http.server's name
            query = parse_qs(urlparse(self.path).query)
            if query.get("state", [""])[0] != expected_state:
                self._reply(400, "Not this sign-in", "This page was not opened by the dashboard's Connect button. Start again from the dashboard.")
                return
            if "error" in query:
                _flow["error"] = f"Google said: {query['error'][0]}"
                self._reply(200, "Not connected", f"{_flow['error']}. You can close this tab and try again from the dashboard.")
                _stop_flow()
                return
            code = query.get("code", [""])[0]
            try:
                token = gdrive.exchange_code(client, code, verifier, redirect_uri)
                gdrive.save_token(get_settings(), token)
                _flow["error"] = ""
                _flow["done"] = True
                who = f" as {token.email}" if token.email else ""
                self._reply(200, "Connected to Google Drive", f"This home server is signed in{who}. You can close this tab.")
            except gdrive.DriveError as exc:
                _flow["error"] = str(exc)
                self._reply(200, "Not connected", f"{exc}. You can close this tab and try again from the dashboard.")
            _stop_flow()

        def _reply(self, status: int, title: str, text: str) -> None:
            body = _page(title, text)
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):  # keep the code out of the log
            return

    with _flow_lock:
        _stop_flow()
        srv = HTTPServer(("127.0.0.1", 0), Handler)
        redirect_uri = f"http://127.0.0.1:{srv.server_address[1]}/"
        _flow.update(server=srv, error="", done=False)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        # Nobody finished signing in: let the port go.
        expiry = threading.Timer(SIGN_IN_TIMEOUT_SEC, lambda s=srv: _flow.get("server") is s and _stop_flow())
        expiry.daemon = True
        expiry.start()

    return {"authUrl": gdrive.auth_url(client, redirect_uri, expected_state, challenge)}


@router.post("/disconnect")
async def disconnect() -> dict:
    gdrive.clear_token(get_settings())
    return state()
