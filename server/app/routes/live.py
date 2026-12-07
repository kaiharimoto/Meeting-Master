"""Live (mid-meeting) endpoints.

The laptop's live loops (suggestions, the meeting map, its Now line) drive these while a meeting
is being recorded:

  GET  /live/config    how to run the loop (interval, window, timeout, whether
                       it is on at all) — so live suggestions are configured in
                       ONE place, this server's dashboard, and the laptop needs
                       no settings of its own.
  POST /live/warmup    load the live model into VRAM once, at session start, so
                       the first real tick doesn't pay for it.
  POST /live/questions the newest slice of the laptop's LOCAL draft transcript
                       in, candidate Q&A pairs out.
  POST /live/map       the meeting map as it stands plus everything said since
                       the last rebuild, the WHOLE map rebuilt out (every ten
                       minutes by default; see pipeline/livemap.py).
  POST /live/now       the last couple of minutes plus the map's subjects, one
                       line out: what the room is discussing right now.

The questions and the map are separate features with separate toggles
(LIVE_SUGGESTIONS and LIVE_MAP) and separate loops on the laptop, on purpose:
one can be off, or failing, without touching the other. They are also separate
ASKS rather than one combined call, because a single reply carrying both would
lose the whole tick — both halves — to one malformed JSON object. /live/now
belongs to the map and shares its switch.

Stateless by design — no job, no store, nothing persisted. If these are
unreachable the laptop degrades quietly (it shows why in its side rail) and the
post-meeting extraction (routes/jobs.py pipeline) remains the quality backstop.

Three answers the laptop must be able to tell apart, hence three status codes:
``503`` the feature is switched off, ``409`` the GPU is busy with a pipeline job
(retry, don't back off), ``502`` the AI genuinely failed.
"""

import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from ..auth import verify_token
from ..config import get_settings
from ..models import JobState, LiveSuggestions, NowLine, TimelineMap
from ..pipeline import extract, livemap, mapterms
from .jobs import require_configured

log = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(require_configured), Depends(verify_token)])

# The laptop sends its recent text; cap server-side anyway so a buggy or
# malicious client can't push an unbounded prompt into Ollama.
_MAX_WINDOW_CHARS = 12000
_MAX_LIST_ITEMS = 50
# A rebuild reads everything said since the last one — ten minutes of speech
# by default — so its excerpt has its own, larger cap. The previous map that
# rides along is bounded separately, by subject count (livemap.render_previous),
# so a long meeting's map can never crowd out the speech the model is reading.
_MAX_MAP_WINDOW_CHARS = 24000
# The Now line reads only the last couple of minutes.
_MAX_NOW_WINDOW_CHARS = 4000
_NOW_WINDOW_CHARS = 2500

# Added to the server's own budget to give the laptop its HTTP timeout. The
# client must always be the MORE patient of the two: a client that gives up on
# a request the server is still working on records a failure, backs off, and
# eventually stops asking — which is precisely how live suggestions came to
# look permanently broken while the home server was answering fine.
_CLIENT_TIMEOUT_MARGIN_SEC = 20


def _require_enabled() -> None:
    if not get_settings().LIVE_SUGGESTIONS:
        raise HTTPException(
            status_code=503,
            detail=(
                "Live suggestions are turned off on the home server — enable "
                "them on the dashboard's Settings tab (AI models → Live "
                "suggestions)."
            ),
        )


def _require_map_enabled() -> None:
    """The map's own switch. Separate from _require_enabled above, so turning
    off one live feature never silently takes the other with it."""
    if not get_settings().LIVE_MAP:
        raise HTTPException(
            status_code=503,
            detail=(
                "The meeting progress map is turned off on the home server — "
                "enable it on the dashboard's Settings tab (AI models → Live "
                "suggestions)."
            ),
        )


# Stages that are already using the GPU this server shares with the live path.
# (normalizing is ffmpeg on the CPU and brief, so it doesn't count.)
_GPU_BUSY_STATES = frozenset({JobState.transcribing, JobState.summarizing})


def _require_gpu_free(request: Request) -> None:
    """Decline — politely and distinguishably — while a job holds the GPU.

    A live ask and a pipeline job are two different models wanting the same
    VRAM: mid-meeting asks landing on top of a post-meeting transcription (or a
    previous meeting's summary) make BOTH slow, and with a separate LIVE_MODEL
    they can thrash Ollama into unloading and reloading between every call.

    409, deliberately, and never 502: the laptop must show "busy, will retry"
    and NOT count this as a failure — a backoff here would punish the operator
    for the server doing exactly what it should be doing.
    """
    store = getattr(request.app.state, "store", None)
    if store is None:
        return
    for record in store.list():
        if record.state in _GPU_BUSY_STATES:
            raise HTTPException(
                status_code=409,
                detail=(
                    "The home server's GPU is busy processing another meeting "
                    f"({record.state.value}) — live suggestions resume when it "
                    "finishes."
                ),
            )


class LiveQuestionsRequest(BaseModel):
    transcriptWindow: str = Field(min_length=1)
    attendees: list[str] = []
    alreadyFlagged: list[str] = []


class LiveMapRequest(BaseModel):
    # Everything said since the previous rebuild, with [mm] minute markers.
    transcriptWindow: str = Field(min_length=1)
    attendees: list[str] = []
    # The map as this server last returned it. Absent on the first rebuild of a
    # meeting, which is a normal state and not an error.
    previous: TimelineMap | None = None
    # The minute of the meeting the excerpt runs to.
    elapsedMin: int = Field(default=0, ge=0, le=24 * 60)


class SubjectRef(BaseModel):
    id: str = ""
    title: str = ""


class LiveNowRequest(BaseModel):
    # The last couple of minutes of the live draft.
    transcriptWindow: str = Field(min_length=1)
    attendees: list[str] = []
    # The subjects on the map, so the answer can name one by its id.
    subjects: list[SubjectRef] = []


@router.get("/live/config")
async def live_config() -> dict:
    """How the laptop should drive its live loop, and whether to run it at all.

    Fetched once per live session. Returning ``enabled: false`` is a normal
    answer, not an error: the laptop says so in its rail and skips the loop.
    """
    settings = get_settings()
    return {
        "enabled": settings.LIVE_SUGGESTIONS,
        "intervalSec": max(10, settings.LIVE_INTERVAL_SEC),
        "windowChars": max(500, min(_MAX_WINDOW_CHARS, settings.LIVE_WINDOW_CHARS)),
        "timeoutSec": max(10, settings.LIVE_TIMEOUT_SEC),
        # What the laptop should wait before giving up on one call — always
        # longer than the server's own budget (see the constant above).
        "clientTimeoutSec": max(10, settings.LIVE_TIMEOUT_SEC)
        + _CLIENT_TIMEOUT_MARGIN_SEC,
        "model": settings.live_model,
        # Always "ollama". Reported so the rail can say WHICH model answered
        # and not leave the operator wondering why the Claude they selected for
        # the summary isn't the one making live suggestions.
        "provider": "ollama",
        # The map is a separate feature with its own switch and its own, slower
        # cadences. Nested so the laptop reads one object per loop it runs.
        "map": {
            "enabled": settings.LIVE_MAP,
            # "rebuild": the whole map comes back each time (v0.24.0 on).
            # Before that the map was a stream of small changes; a laptop that
            # does not know this word should not draw what comes back.
            "style": "rebuild",
            # The map's own model (MAP_MODEL), which is not the questions one.
            "model": settings.map_model,
            "intervalSec": max(60, settings.LIVE_MAP_REBUILD_SEC),
            # What fits the context window beside the previous map and the
            # answer, not just the setting (livemap.prompt_budget).
            "windowChars": livemap.prompt_budget(
                settings, min(_MAX_MAP_WINDOW_CHARS, settings.LIVE_MAP_EXCERPT_CHARS)
            )[0],
            # A rebuild answers with a whole map, so it has a longer budget
            # than a questions ask (livemap.map_timeout_sec).
            "clientTimeoutSec": livemap.map_timeout_sec(settings)
            + _CLIENT_TIMEOUT_MARGIN_SEC,
            "nowIntervalSec": max(30, settings.LIVE_NOW_INTERVAL_SEC),
            "nowWindowChars": _NOW_WINDOW_CHARS,
            "nowClientTimeoutSec": max(10, settings.LIVE_TIMEOUT_SEC)
            + _CLIENT_TIMEOUT_MARGIN_SEC,
        },
    }


@router.post("/live/warmup")
async def live_warmup(request: Request) -> dict:
    """Pin the live model in VRAM before the ticks start.

    Never raises: the laptop calls this at the start of a meeting and must not
    be disturbed by the result — the payload IS the diagnosis, and it is shown
    quietly in the side rail.
    """
    import time

    _require_enabled()
    _require_gpu_free(request)
    settings = get_settings()
    start = time.monotonic()
    error = None
    try:
        await extract.warm_live_model(settings)
    except Exception as exc:
        error = str(exc)
        log.warning("Live model warmup failed: %s", exc)
    # The map's model too, when it is a different one: otherwise the first
    # rebuild, ten minutes in, pays the cold load on top of a whole map.
    map_error = None
    if settings.LIVE_MAP and settings.map_model != settings.live_model:
        try:
            await extract.warm_live_model(
                settings.model_copy(update={"LIVE_MODEL": settings.map_model})
            )
        except Exception as exc:
            map_error = str(exc)
            log.warning("Map model warmup failed: %s", exc)
    return {
        "ok": error is None,
        "mapModel": settings.map_model,
        "mapError": map_error,
        "model": settings.live_model,
        "latencyMs": int((time.monotonic() - start) * 1000),
        "error": error,
    }


@router.post("/live/questions", response_model=LiveSuggestions)
async def live_questions(
    request: Request, body: LiveQuestionsRequest
) -> LiveSuggestions:
    _require_enabled()
    _require_gpu_free(request)
    window = body.transcriptWindow.strip()
    if not window:
        raise HTTPException(status_code=422, detail="transcriptWindow is empty.")
    window = window[-_MAX_WINDOW_CHARS:]

    attendees = [a.strip() for a in body.attendees[:_MAX_LIST_ITEMS] if a and a.strip()]
    flagged = [q.strip() for q in body.alreadyFlagged[:_MAX_LIST_ITEMS] if q and q.strip()]

    settings = get_settings()
    try:
        return await extract.run_live(window, attendees, flagged, settings)
    except Exception as exc:  # Ollama down/slow/garbled — the laptop says so
        log.warning("Live suggestions failed: %s", exc)
        raise HTTPException(
            status_code=502, detail=f"Live suggestions failed: {exc}"
        ) from exc


@router.post("/live/map", response_model=TimelineMap)
async def live_map(request: Request, body: LiveMapRequest) -> TimelineMap:
    """The meeting map, rebuilt whole from the previous one and what was said
    since — and checked against the previous one before it leaves
    (livemap.reconcile_map), so the laptop never receives a map that lost
    history.

    Same three status codes as /live/questions and for the same reasons, but
    gated on LIVE_MAP, so the map and the questions rail switch off
    independently.
    """
    _require_map_enabled()
    _require_gpu_free(request)
    window = body.transcriptWindow.strip()
    if not window:
        raise HTTPException(status_code=422, detail="transcriptWindow is empty.")
    # A laptop that sent more than fits loses the OLDEST of it: the previous
    # map already holds what came before. Measured in livemap.units, so a
    # meeting in another script cannot overflow the context window.
    settings = get_settings()
    window = livemap.tail_within(window, livemap.prompt_budget(settings, _MAX_MAP_WINDOW_CHARS)[0])
    attendees = [a.strip() for a in body.attendees[:_MAX_LIST_ITEMS] if a and a.strip()]

    try:
        return await livemap.run_map(
            window, attendees, body.previous, body.elapsedMin, settings
        )
    except Exception as exc:  # Ollama down/slow/garbled — the laptop says so
        log.warning("Meeting map failed: %s", exc)
        raise HTTPException(
            status_code=502, detail=f"Meeting map failed: {exc}"
        ) from exc


@router.post("/live/now", response_model=NowLine)
async def live_now(request: Request, body: LiveNowRequest) -> NowLine:
    """One line: what the room is discussing right now.

    Part of the map, so it answers to the map's switch (LIVE_MAP). An empty
    gist is a correct answer while nothing substantive is being said.
    """
    _require_map_enabled()
    _require_gpu_free(request)
    window = body.transcriptWindow.strip()
    if not window:
        raise HTTPException(status_code=422, detail="transcriptWindow is empty.")
    window = window[-_MAX_NOW_WINDOW_CHARS:]
    attendees = [a.strip() for a in body.attendees[:_MAX_LIST_ITEMS] if a and a.strip()]
    subjects = [
        {"id": s.id.strip()[:12], "title": " ".join(s.title.split())[:48]}
        for s in body.subjects[:_MAX_LIST_ITEMS]
        if s.id.strip() and s.title.strip()
    ]

    settings = get_settings()
    try:
        return await livemap.run_now(window, attendees, subjects, settings)
    except Exception as exc:
        log.warning("Now line failed: %s", exc)
        raise HTTPException(
            status_code=502, detail=f"Now line failed: {exc}"
        ) from exc


# ---- Spellings the room has corrected on the map ---------------------------
# Kept on this server, so every laptop and every later meeting gets them
# (pipeline/mapterms.py). Not gated on LIVE_MAP: the list can be looked after
# with the map switched off.


class MapTerm(BaseModel):
    wrong: str = ""
    right: str = ""


class MapTermsBody(BaseModel):
    terms: list[MapTerm] = Field(default_factory=list, max_length=500)


@router.get("/live/terms")
async def get_map_terms() -> dict:
    return {"terms": mapterms.load(), "max": mapterms.MAX_TERMS}


@router.put("/live/terms")
async def put_map_terms(body: MapTermsBody) -> dict:
    """Replace the whole list (the laptop's Spellings editor)."""
    return {"terms": mapterms.save([t.model_dump() for t in body.terms]), "max": mapterms.MAX_TERMS}


@router.post("/live/terms")
async def add_map_terms(body: MapTermsBody) -> dict:
    """Add what the operator just corrected on the map, keeping the rest."""
    return {"terms": mapterms.add([t.model_dump() for t in body.terms]), "max": mapterms.MAX_TERMS}
