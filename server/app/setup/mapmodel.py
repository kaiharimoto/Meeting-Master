"""Download Ollama models through Ollama itself, at OLLAMA_URL.

The guided "AI model" step ran `ollama pull`, and the CLI talks to Ollama's
DEFAULT port: an Ollama on another port (the owner's runs on 12345) never
saw the request. This asks the running Ollama over its own HTTP API
(/api/pull), at the address every other call uses, and reports progress to
the same task table the dashboard's install buttons watch.

The meeting map's model also downloads by itself: at startup when it is
missing, and the first time a map ask finds it missing. It is 8 GB, so the
dashboard shows the progress, and the map says it is downloading meanwhile.
"""

from __future__ import annotations

import asyncio
import json
import logging

import httpx

from .. import config
from . import bootstrap

log = logging.getLogger(__name__)

MAP_TASK = "map-model"


def _gb(n) -> str:
    return f"{(n or 0) / 1e9:.1f} GB"


async def installed(settings, model: str) -> bool | None:
    """Whether Ollama has ``model``; None when Ollama cannot be asked."""
    base = settings.OLLAMA_URL.rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=3.0)) as client:
            tags = (await client.get(f"{base}/api/tags")).json()
    except Exception:
        return None
    names = {str(m.get("name") or "") for m in (tags.get("models") or [])}
    names |= {str(m.get("model") or "") for m in (tags.get("models") or [])}
    want = model if ":" in model else f"{model}:latest"
    return model in names or want in names


async def pull(task: str, model: str) -> None:
    """Stream /api/pull for ``model``, as task ``task`` in the dashboard."""
    settings = config.get_settings()
    base = settings.OLLAMA_URL.rstrip("/")
    bootstrap._set(task, state="running", progress=0, message=f"Downloading {model}…")
    from ..pipeline import _ollama

    await _ollama.ensure_running(settings)
    try:
        timeout = httpx.Timeout(None, connect=10.0)
        async with httpx.AsyncClient(timeout=timeout) as client:
            async with client.stream("POST", f"{base}/api/pull", json={"model": model, "stream": True}) as res:
                if res.status_code >= 400:
                    body = (await res.aread()).decode("utf-8", "replace")[:300]
                    bootstrap._set(task, state="failed", message=f"Ollama could not download {model}: {body}")
                    return
                async for line in res.aiter_lines():
                    if not line.strip():
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if msg.get("error"):
                        bootstrap._set(task, state="failed", message=f"Ollama could not download {model}: {msg['error']}")
                        return
                    total, done = msg.get("total"), msg.get("completed")
                    if total and done is not None:
                        pct = int(done * 100 / total) if total else 0
                        bootstrap._set(task, progress=min(99, pct),
                                       message=f"Downloading {model}: {pct}% ({_gb(done)} of {_gb(total)})")
                    elif msg.get("status"):
                        bootstrap._set(task, message=f"{model}: {msg['status']}")
    except httpx.ConnectError:
        bootstrap._set(task, state="failed",
                       message=f"Ollama is not running at {base}. Start it, then download again.")
        return
    except Exception as exc:
        bootstrap._set(task, state="failed", message=f"Download of {model} stopped: {exc}")
        return
    bootstrap._set(task, state="done", progress=100, message=f"{model} is downloaded and runs on this PC.")


async def pull_map_model() -> None:
    await pull(MAP_TASK, config.get_settings().map_model)


async def pull_summary_model() -> None:
    await pull("model", config.get_settings().OLLAMA_MODEL)


def start_map_download() -> None:
    """Start the map model's download unless it is already going."""
    bootstrap.start(MAP_TASK)


async def ensure_map_model(settings) -> None:
    """At startup: fetch the map model if the map is on and it is missing."""
    if not settings.LIVE_MAP:
        return
    have = await installed(settings, settings.map_model)
    if have is False:
        log.info("Meeting map model %s is not downloaded; downloading it now.", settings.map_model)
        start_map_download()


bootstrap.register_component(MAP_TASK, pull_map_model)
# The summary model's step now asks Ollama at OLLAMA_URL too, not the CLI on
# its default port.
bootstrap.register_component("model", pull_summary_model)
