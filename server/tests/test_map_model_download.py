"""The meeting map's model runs locally and downloads itself when missing.

OBSERVED 2026-12-07 on the home PC: with the map model not yet pulled, the
dashboard's map test said `Client error '404 Not Found' for url
'http://127.0.0.1:12345/api/chat'`, which read like a missing API, not a
missing download. And the guided download ran the `ollama` CLI, which talks
to Ollama's default port, not the owner's 12345.
"""

import asyncio
import json

import httpx
import pytest

from app.config import get_settings
from app.pipeline import _ollama

AUTH = {"Authorization": "Bearer test-token"}


def _settings(**kw):
    return get_settings().model_copy(update={"OLLAMA_DISABLE_THINKING": False, **kw})


def test_a_404_from_ollama_says_the_model_is_not_downloaded():
    def handler(request):
        # The status is what was observed; the body is Ollama's usual wording.
        return httpx.Response(404, json={"error": 'model "gemma4:12b-it-q4_K_M" not found, try pulling it first'})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await _ollama.chat_json(client, _settings(), "s", "u", num_predict=8,
                                    temperature=0.0, model="gemma4:12b-it-q4_K_M")

    with pytest.raises(_ollama.ModelNotDownloaded) as err:
        asyncio.run(go())
    assert "not downloaded on this PC" in str(err.value)
    assert "gemma4:12b-it-q4_K_M" in str(err.value)


def test_a_missing_map_model_starts_its_own_download(client, monkeypatch):
    from app.pipeline import extract
    from app.setup import mapmodel

    started = []

    async def missing(client_, settings, system, user, **kwargs):
        raise _ollama.ModelNotDownloaded(kwargs.get("model", "?"))

    monkeypatch.setattr(extract._ollama, "chat_json", missing)
    monkeypatch.setattr(mapmodel, "start_map_download", lambda: started.append(1))
    res = client.post("/live/map", headers=AUTH, json={
        "transcriptWindow": "[3] We should talk about the renewal quote today.", "elapsedMin": 3})
    assert res.status_code == 502
    assert "downloading now" in res.json()["detail"]
    assert "runs locally" in res.json()["detail"]
    assert started == [1]


def _pull_server(lines, tags=None):
    def handler(request):
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": tags or []})
        assert request.url.path == "/api/pull"
        assert json.loads(request.content)["model"] == "gemma4:12b-it-q4_K_M"
        return httpx.Response(200, content="\n".join(json.dumps(x) for x in lines).encode())
    return httpx.MockTransport(handler)


@pytest.fixture()
def mock_http(monkeypatch):
    from app.setup import mapmodel

    real = httpx.AsyncClient
    holder = {}

    def factory(*a, **kw):
        kw["transport"] = holder["t"]
        return real(*a, **kw)

    monkeypatch.setattr(mapmodel.httpx, "AsyncClient", factory)

    async def up(settings):
        return True

    monkeypatch.setattr(_ollama, "ensure_running", up)
    return holder


def test_the_download_goes_to_ollama_at_its_own_address(mock_http, monkeypatch):
    from app.setup import bootstrap, mapmodel

    monkeypatch.setenv("OLLAMA_URL", "http://127.0.0.1:12345")
    monkeypatch.setenv("MAP_MODEL", "gemma4:12b-it-q4_K_M")
    get_settings.cache_clear()
    seen = []
    mock_http["t"] = _pull_server([
        {"status": "pulling manifest"},
        {"status": "pulling", "total": 8_000_000_000, "completed": 2_000_000_000},
        {"status": "success"},
    ])
    real_set = bootstrap._set
    monkeypatch.setattr(bootstrap, "_set", lambda n, **kw: seen.append(dict(kw)) or real_set(n, **kw))
    try:
        asyncio.run(mapmodel.pull_map_model())
    finally:
        get_settings.cache_clear()
    state = bootstrap.task_state(mapmodel.MAP_TASK)
    assert state["state"] == "done", state
    assert any("25% (2.0 GB of 8.0 GB)" in (s.get("message") or "") for s in seen)


def test_an_ollama_error_mid_download_is_shown(mock_http, monkeypatch):
    from app.setup import bootstrap, mapmodel

    monkeypatch.setenv("MAP_MODEL", "gemma4:12b-it-q4_K_M")
    get_settings.cache_clear()
    mock_http["t"] = _pull_server([{"status": "pulling manifest"}, {"error": "pull model manifest: file does not exist"}])
    try:
        asyncio.run(mapmodel.pull_map_model())
    finally:
        get_settings.cache_clear()
    state = bootstrap.task_state(mapmodel.MAP_TASK)
    assert state["state"] == "failed"
    assert "file does not exist" in state["message"]


def test_startup_downloads_the_map_model_only_when_missing(mock_http, monkeypatch):
    from app.setup import mapmodel

    started = []
    monkeypatch.setattr(mapmodel, "start_map_download", lambda: started.append(1))
    s = _settings(MAP_MODEL="gemma4:12b-it-q4_K_M", LIVE_MAP=True)

    mock_http["t"] = _pull_server([], tags=[{"name": "gemma4:12b-it-q4_K_M"}])
    asyncio.run(mapmodel.ensure_map_model(s))
    assert started == []

    mock_http["t"] = _pull_server([], tags=[{"name": "qwen2.5:14b"}])
    asyncio.run(mapmodel.ensure_map_model(s))
    assert started == [1]

    asyncio.run(mapmodel.ensure_map_model(s.model_copy(update={"LIVE_MAP": False})))
    assert started == [1], "map off: nothing to download"


def test_the_dashboard_can_start_it():
    from app.setup import bootstrap, mapmodel

    assert bootstrap._COMPONENTS[mapmodel.MAP_TASK] is mapmodel.pull_map_model
