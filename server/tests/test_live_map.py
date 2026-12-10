"""The meeting map: POST /live/map (rebuild) and POST /live/now.

Its own file rather than more of test_live.py, mirroring the split in the
feature itself — the map and the questions rail are two features sharing a
transport, with separate switches and separate failure domains.

Most of this file is about ``livemap.reconcile_map``. The map is rebuilt whole
by a small local model, and the TV must never show a map that lost history
because that model forgot a subject or reused an id. Each rule has a test, and
each test is a way a small model has been seen to go wrong or plainly could.
"""

import sys

import pytest

from .conftest import CANNED_MAP

AUTH = {"Authorization": "Bearer test-token"}

WINDOW = (
    "[12] Marcus: the vendor came back at twelve percent up. "
    "[13] Priya: we should hold the signature until that is renegotiated."
)


def _payload(**overrides):
    body = {
        "transcriptWindow": WINDOW,
        "attendees": ["Priya", "Marcus"],
        "previous": None,
        "elapsedMin": 14,
    }
    body.update(overrides)
    return body


def _now_payload(**overrides):
    body = {
        "transcriptWindow": WINDOW,
        "attendees": ["Priya", "Marcus"],
        "subjects": [{"id": "s1", "title": "Renewal quote"}],
    }
    body.update(overrides)
    return body


def _clear_all_settings_caches():
    for module in list(sys.modules.values()):
        fn = getattr(module, "get_settings", None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()


# ---- Helpers for the reconcile tests -----------------------------------------

def _map(*subjects, up_to=None):
    """A previous map, sanitised as the route would. Stamped at minute 10 when
    it has subjects; an empty one is the start of the meeting."""
    from app.models import TimelineMap
    from app.pipeline import livemap

    if up_to is None:
        up_to = 10 if subjects else 0

    return livemap.sanitize_map(
        TimelineMap.model_validate({"subjects": list(subjects), "upTo": up_to}), 24 * 60
    )


def _subj(sid, title, visits, *points):
    return {"id": sid, "title": title, "visits": list(visits), "points": list(points)}


def _pt(kind, text, at=0, **extra):
    return {"kind": kind, "text": text, "at": at, **extra}


def _reconcile(previous, proposed, up_to=20, **kw):
    from app.pipeline import livemap

    return livemap.reconcile_map(previous, {"subjects": proposed}, up_to, **kw)


def _by_id(m):
    return {s.id: s for s in m.subjects}


# ---- The routes --------------------------------------------------------------

def test_requires_token(client):
    for path, body in (("/live/map", _payload()), ("/live/now", _now_payload())):
        assert client.post(path, json=body).status_code == 401
        bad = {"Authorization": "Bearer wrong-token"}
        assert client.post(path, json=body, headers=bad).status_code == 401


def test_happy_path_returns_the_whole_map(client):
    """A rebuild answers with the map itself, reconciled, stamped with the
    minute it covers to."""
    resp = client.post("/live/map", json=_payload(), headers=AUTH)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert set(body) == {"subjects", "upTo", "stretches"}
    assert body["upTo"] == 14
    [subject] = body["subjects"]
    assert subject["id"] == "s1" and subject["title"] == "Renewal quote"
    assert subject["visits"] == [0]
    kinds = [p["kind"] for p in subject["points"]]
    assert kinds == ["point", "decided"], "kept in the order they were said"
    assert subject["points"][1]["short"] == "Hold the signature"


def test_a_first_rebuild_with_no_previous_map_is_normal(client):
    """The map starts empty. That is a state, not an error."""
    for previous in (None, {"subjects": [], "upTo": 0}):
        resp = client.post("/live/map", json=_payload(previous=previous), headers=AUTH)
        assert resp.status_code == 200
        assert len(resp.json()["subjects"]) == len(CANNED_MAP["subjects"])


def test_empty_window_is_rejected(client):
    for bad in ("", "   "):
        assert client.post(
            "/live/map", json=_payload(transcriptWindow=bad), headers=AUTH
        ).status_code == 422
        assert client.post(
            "/live/now", json=_now_payload(transcriptWindow=bad), headers=AUTH
        ).status_code == 422


def test_the_server_puts_back_what_the_model_forgot(client):
    """End to end: the canned model only ever returns s1, so a previous map
    with two more subjects must come back with all three."""
    previous = {
        "subjects": [
            _subj("s1", "Renewal quote", [0]),
            _subj("s2", "Holiday coverage", [5], _pt("decided", "Tom takes the Dec 25 night", 6)),
            _subj("s3", "Badge-in system", [9], _pt("open", "Training for the night shift?", 9)),
        ],
        "upTo": 10,
    }
    resp = client.post("/live/map", json=_payload(previous=previous), headers=AUTH)
    assert resp.status_code == 200
    subjects = {s["id"]: s for s in resp.json()["subjects"]}
    assert set(subjects) == {"s1", "s2", "s3"}
    assert subjects["s2"]["points"][0]["text"] == "Tom takes the Dec 25 night"
    # The model never mentioned s3, so its open question was never answered.
    assert subjects["s3"]["points"][0]["kind"] == "open"


def test_the_prompt_is_bounded_by_subject_count_not_meeting_length(client, monkeypatch):
    """The property that makes the map affordable on a home GPU.

    A two-hour meeting must not cost more per rebuild than a ten-minute one.
    The previous map is the only part that grows with the meeting, and it is
    bounded by the subject cap (titles and minutes always; points for the most
    recent subjects, as many as fit). The excerpt is capped separately, so the
    map can never crowd out the speech the model is reading.
    """
    from app.pipeline import extract, livemap

    seen = {}

    async def spy(client_, settings, system, user, **kwargs):
        seen["user"] = user
        # A map answer at all: one with no subjects over a map is refused.
        return {"subjects": [{"id": "s1", "title": "Topic number 1", "visits": [3]}]}

    monkeypatch.setattr(extract._ollama, "chat_json", spy)

    subjects = [
        _subj(
            f"s{i}", f"Topic number {i}", [i * 3],
            _pt("decided", f"A long decision about topic {i} " + "word " * 12, i * 3),
            _pt("action", f"Someone follows up on topic {i} " + "word " * 12, i * 3),
            _pt("point", f"A figure for topic {i} " + "word " * 12, i * 3),
        )
        for i in range(60)
    ]
    previous = {"subjects": subjects, "upTo": 180}
    resp = client.post(
        "/live/map",
        json=_payload(previous=previous, transcriptWindow=WINDOW * 400, elapsedMin=190),
        headers=AUTH,
    )
    assert resp.status_code == 200
    user = seen["user"]
    assert len(user) < 24000 + 8000 + 3000, "the whole prompt stays bounded"
    assert "hold the signature" in user, "the newest speech survived"
    # The subject cap keeps the most recently visited subjects…
    assert "Topic number 59" in user and "Topic number 0\"" not in user
    # …and only the most recent of them carry their points within the budget.
    assert "A long decision about topic 59" in user
    assert "A long decision about topic 44" not in user
    assert "Subjects listed without points keep the points" in user
    # And the map that comes back is capped too.
    assert len(resp.json()["subjects"]) <= livemap.MAX_SUBJECTS



def test_the_rebuild_prompt_fits_a_small_context_window(client, monkeypatch):
    """The rebuild is one prompt, never chunked, and Ollama does not refuse a
    prompt that is too long: it drops the START, which is the instructions and
    the map to keep. On an 8k window the excerpt and the previous map shrink
    to fit, and the laptop is told the smaller excerpt so it catches up over
    more rebuilds instead of skipping speech."""
    from app.config import get_settings
    from app.pipeline import _ollama, extract, livemap

    seen = {}

    async def spy(client_, settings, system, user, **kwargs):
        seen["system"], seen["user"], seen["num_predict"] = system, user, kwargs["num_predict"]
        # A map answer at all: one with no subjects over a map is refused.
        return {"subjects": [{"id": "s1", "title": "Topic number 1", "visits": [3]}]}

    monkeypatch.setattr(extract._ollama, "chat_json", spy)
    # At the default 32k window, with the default map settings, nothing shrinks.
    from app.config import Settings

    fields = Settings.model_fields
    defaults = get_settings().model_copy(update={
        k: fields[k].default for k in (
            "NUM_CTX", "LIVE_MAP_REBUILD_NUM_PREDICT",
            "LIVE_MAP_EXCERPT_CHARS", "LIVE_MAP_PREVIOUS_CHARS",
        )
    })
    assert defaults.NUM_CTX == 32768
    assert livemap.prompt_budget(defaults) == (
        defaults.LIVE_MAP_EXCERPT_CHARS, defaults.LIVE_MAP_PREVIOUS_CHARS,
    )

    monkeypatch.setenv("NUM_CTX", "8192")
    _clear_all_settings_caches()
    try:
        settings = get_settings()
        excerpt, previous_chars = livemap.prompt_budget(settings)
        assert excerpt < settings.LIVE_MAP_EXCERPT_CHARS
        assert client.get("/live/config", headers=AUTH).json()["map"]["windowChars"] == excerpt

        subjects = [
            _subj(f"s{i}", f"Topic number {i}", [i * 3],
                  _pt("decided", f"A long decision about topic {i} " + "word " * 12, i * 3))
            for i in range(30)
        ]
        resp = client.post(
            "/live/map",
            json=_payload(previous={"subjects": subjects, "upTo": 90},
                          transcriptWindow=WINDOW * 400, elapsedMin=100),
            headers=AUTH,
        )
        assert resp.status_code == 200
        used = _ollama.estimate_tokens(seen["system"]) + _ollama.estimate_tokens(seen["user"])
        assert used + seen["num_predict"] <= settings.NUM_CTX, "the whole ask fits the window"
        assert "hold the signature" in seen["user"], "the newest speech survived"
    finally:
        # Unset BEFORE clearing, or the next test re-caches the 8k settings.
        monkeypatch.delenv("NUM_CTX")
        _clear_all_settings_caches()


def test_the_map_runs_on_ollama_with_its_own_model(client, monkeypatch):
    """Not _provider, and on MAP_MODEL (both the rebuild and the Now line).

    The owner's call, v0.25.0: the map rebuild on the summary-sized model took
    long enough to feel broken, so the map gets its own, smaller model — a
    4-bit Gemma 4 12B by default. The price is a second model in VRAM; the
    GPU lock still keeps the two loops from asking at once. A rebuild gets a
    longer budget than a questions ask, because it answers with a whole map.
    """
    from app.config import get_settings
    from app.pipeline import extract, livemap

    seen = {}

    async def spy(client_, settings, system, user, **kwargs):
        seen.update(kwargs)
        seen["timeout"] = client_.timeout.read
        seen["system"] = system
        if "NOW line" in system:
            return {"subject": "", "title": "", "gist": ""}
        return {"subjects": []}

    monkeypatch.setattr(extract._ollama, "chat_json", spy)
    monkeypatch.setenv("LIVE_MODEL", "tiny-live-model")
    monkeypatch.setenv("MAP_MODEL", "tiny-map-model")
    get_settings.cache_clear()
    try:
        assert client.post("/live/map", json=_payload(), headers=AUTH).status_code == 200
        assert seen["model"] == "tiny-map-model"
        assert seen["keep_alive"]
        assert seen["num_predict"] == get_settings().LIVE_MAP_REBUILD_NUM_PREDICT
        assert seen["timeout"] >= livemap.MAP_TIMEOUT_FLOOR_SEC

        assert client.post("/live/now", json=_now_payload(), headers=AUTH).status_code == 200
        assert "NOW line" in seen["system"]
        assert seen["model"] == "tiny-map-model"
        assert seen["num_predict"] == livemap.NOW_NUM_PREDICT

        cfg = client.get("/live/config", headers=AUTH).json()
        assert cfg["model"] == "tiny-live-model"
        assert cfg["map"]["model"] == "tiny-map-model"

        # Blank falls back to the live model, never to nothing.
        monkeypatch.setenv("MAP_MODEL", "")
        get_settings.cache_clear()
        assert client.post("/live/map", json=_payload(), headers=AUTH).status_code == 200
        assert seen["model"] == "tiny-live-model"
    finally:
        get_settings.cache_clear()


def test_the_map_model_defaults_to_a_4bit_gemma_4_12b():
    """Gemma 4, not 3 (the owner's call), and named by its explicit 4-bit tag:
    the plain `gemma4:12b` tag does not say which quantization it is."""
    from app.config import Settings

    assert Settings.model_fields["MAP_MODEL"].default == "gemma4:12b-it-q4_K_M"


def test_garbage_from_the_model_costs_one_subject_not_the_rebuild(client, monkeypatch):
    from app.pipeline import extract

    async def junk(client_, settings, system, user, **kwargs):
        return {
            "subjects": [
                {"id": "s1", "title": "Kept", "visits": [12], "points": [
                    {"kind": "DECISION", "text": "Hold the **signature**", "at": "13"},
                    {"kind": "nonsense", "text": "an unknown kind is a plain point"},
                    {"kind": "open"},                     # no text: dropped
                    "a bare string is a plain point",
                    42,                                    # not a point at all
                ]},
                "not an object",
                {"id": "s2", "visits": [13]},              # new and untitled
                {"id": "s3", "title": "Visits as a scalar", "visits": "12"},
                {"id": "s4", "title": "No visits, one point",
                 "points": [{"kind": "point", "text": "said at 13", "at": 13}]},
            ]
        }

    monkeypatch.setattr(extract._ollama, "chat_json", junk)
    resp = client.post("/live/map", json=_payload(), headers=AUTH)
    assert resp.status_code == 200
    subjects = {s["id"]: s for s in resp.json()["subjects"]}
    assert set(subjects) == {"s1", "s3", "s4"}
    points = subjects["s1"]["points"]
    decided = [p for p in points if p["kind"] == "decided"]
    assert decided == [{"kind": "decided", "text": "Hold the signature", "short": "",
                        "who": "", "link": "", "at": 13}]
    # The other two are plain points, said at the subject's visit (no "at").
    assert [(p["kind"], p["at"]) for p in points if p is not decided[0]] == [
        ("point", 12), ("point", 12),
    ]
    assert subjects["s3"]["visits"] == [12]
    assert subjects["s4"]["visits"] == [13]


def test_now_line_happy_path(client):
    resp = client.post("/live/now", json=_now_payload(), headers=AUTH)
    assert resp.status_code == 200
    assert resp.json() == {
        "subject": "s1", "title": "Renewal quote", "gist": "Holding the signature",
    }


def test_now_line_checks_the_subject_it_names(client, monkeypatch):
    """The same small-model habit as on the map: an id reused for something
    else is not that subject."""
    from app.pipeline import extract

    answers = iter([
        # A known id with an unrelated title: a new subject, not s1.
        {"subject": "s1", "title": "Patient transport", "gist": "Porters short at night"},
        # The wrong id, but a title that is word for word another subject's.
        {"subject": "s9", "title": "Holiday coverage", "gist": "Who takes Dec 25"},
        # The right id, a reworded title: the map's title wins.
        {"subject": "s1", "title": "The renewal", "gist": "Quote is 12% up"},
        # Nothing substantive is being said.
        {"subject": "s1", "title": "Renewal quote", "gist": ""},
    ])

    async def scripted(client_, settings, system, user, **kwargs):
        return next(answers)

    monkeypatch.setattr(extract._ollama, "chat_json", scripted)
    subjects = [{"id": "s1", "title": "Renewal quote"}, {"id": "s2", "title": "Holiday coverage"}]
    got = [
        client.post("/live/now", json=_now_payload(subjects=subjects), headers=AUTH).json()
        for _ in range(4)
    ]
    assert got[0] == {"subject": "", "title": "Patient transport", "gist": "Porters short at night"}
    assert got[1]["subject"] == "s2" and got[1]["title"] == "Holiday coverage"
    assert got[2] == {"subject": "s1", "title": "Renewal quote", "gist": "Quote is 12% up"}
    assert got[3] == {"subject": "", "title": "", "gist": ""}


def test_the_map_switches_off_independently_of_the_questions_rail(client, monkeypatch):
    """The two live features share a transport, not a switch. The Now line is
    part of the map and goes with it."""
    from app.config import get_settings

    monkeypatch.setenv("LIVE_MAP", "false")
    get_settings.cache_clear()
    try:
        cfg = client.get("/live/config", headers=AUTH).json()
        assert cfg["map"]["enabled"] is False
        assert cfg["enabled"] is True, "the questions rail is untouched"

        for path, body in (("/live/map", _payload()), ("/live/now", _now_payload())):
            resp = client.post(path, json=body, headers=AUTH)
            assert resp.status_code == 503
            assert "turned off" in resp.json()["detail"]

        questions = client.post(
            "/live/questions",
            json={"transcriptWindow": WINDOW, "attendees": [], "alreadyFlagged": []},
            headers=AUTH,
        )
        assert questions.status_code == 200
    finally:
        get_settings.cache_clear()


def test_the_questions_rail_switches_off_without_taking_the_map(client, monkeypatch):
    from app.config import get_settings

    monkeypatch.setenv("LIVE_SUGGESTIONS", "false")
    get_settings.cache_clear()
    try:
        cfg = client.get("/live/config", headers=AUTH).json()
        assert cfg["enabled"] is False
        assert cfg["map"]["enabled"] is True
        assert client.post(
            "/live/questions",
            json={"transcriptWindow": WINDOW, "attendees": [], "alreadyFlagged": []},
            headers=AUTH,
        ).status_code == 503
        assert client.post("/live/map", json=_payload(), headers=AUTH).status_code == 200
        assert client.post("/live/now", json=_now_payload(), headers=AUTH).status_code == 200
    finally:
        get_settings.cache_clear()


def test_ollama_unreachable_is_a_502(client, monkeypatch):
    from app.config import get_settings

    monkeypatch.setenv("OLLAMA_URL", "http://127.0.0.1:9")
    get_settings.cache_clear()
    try:
        resp = client.post("/live/map", json=_payload(), headers=AUTH)
        assert resp.status_code == 502
        assert "Meeting map failed" in resp.json()["detail"]
        resp = client.post("/live/now", json=_now_payload(), headers=AUTH)
        assert resp.status_code == 502
        assert "Now line failed" in resp.json()["detail"]
    finally:
        get_settings.cache_clear()


def test_a_busy_gpu_is_a_409_not_a_failure(client):
    """Same rule as the questions path: standing aside is not failing."""
    from app.main import store
    from app.models import JobState, MeetingDetails, MeetingMeta

    job = store.create(MeetingMeta(details=MeetingDetails(title="Busy GPU")))
    try:
        for busy in (JobState.transcribing, JobState.summarizing):
            store.update(job, state=busy)
            for path, body in (("/live/map", _payload()), ("/live/now", _now_payload())):
                resp = client.post(path, json=body, headers=AUTH)
                assert resp.status_code == 409
                assert "busy" in resp.json()["detail"]
    finally:
        store.update(job, state=JobState.failed)


def test_config_tells_the_laptop_how_to_run_the_map(client):
    from app.config import get_settings
    from app.pipeline import livemap

    top = client.get("/live/config", headers=AUTH).json()
    cfg = top["map"]
    assert cfg["enabled"] is True
    # A laptop that does not know this word must not draw what comes back.
    assert cfg["style"] == "rebuild"
    assert cfg["intervalSec"] == 600, "a rebuild every ten minutes by default"
    assert cfg["nowIntervalSec"] == 120
    assert cfg["windowChars"] >= 9000, "ten minutes of speech fits"
    assert 0 < cfg["nowWindowChars"] <= 4000
    # The laptop must always be the MORE patient of the two, and a rebuild
    # waits longer than a questions ask.
    assert cfg["clientTimeoutSec"] > livemap.map_timeout_sec(get_settings())
    assert cfg["clientTimeoutSec"] > top["clientTimeoutSec"]
    assert cfg["nowClientTimeoutSec"] > top["timeoutSec"]


# ---- reconcile_map: one test per rule ----------------------------------------

def test_rule1_a_forgotten_subject_comes_back_whole():
    prev = _map(
        _subj("s1", "Holiday coverage", [0], _pt("open", "3 night shifts still open", 3)),
        _subj("s2", "Vacation requests", [8], _pt("point", "14 requests waiting", 10)),
    )
    report = {}
    out = _reconcile(prev, [_subj("s2", "Vacation requests", [8])], report=report)
    ids = _by_id(out)
    assert list(ids) == ["s1", "s2"], "timeline order, by first visit"
    assert ids["s1"].points[0].text == "3 night shifts still open"
    assert report["restored"] == ["s1"]


def test_rule1_merged_folds_one_subject_into_another():
    prev = _map(
        _subj("s1", "Agency spend", [0], _pt("decided", "No new agency contracts", 2)),
        _subj("s2", "Agency costs", [8], _pt("action", "Send the cost breakdown", 9, who="Dev")),
    )
    out = _reconcile(prev, [{**_subj("s1", "Agency spend", [0]), "merged": ["s2"]}])
    ids = _by_id(out)
    assert list(ids) == ["s1"], "s2 is folded in, not restored"
    assert ids["s1"].visits == [0], "and its visit right after s1's is the same chapter"
    assert {p.text for p in ids["s1"].points} == {
        "No new agency contracts", "Send the cost breakdown",
    }


def test_rule2_a_reused_id_for_something_new_gets_a_fresh_id():
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom takes Dec 25", 2)))
    report = {}
    out = _reconcile(prev, [_subj("s1", "Patient transport", [14])], report=report)
    ids = _by_id(out)
    assert ids["s1"].title == "Holiday coverage" and ids["s1"].visits == [0]
    assert ids["s2"].title == "Patient transport" and ids["s2"].visits == [14]
    assert report["renumbered"] == ["s1"]


def test_rule2_a_better_title_is_allowed():
    prev = _map(
        _subj("s1", "Holiday coverage", [0]),
        _subj("s2", "Badge thing", [5]),
    )
    out = _reconcile(prev, [
        _subj("s1", "Holiday shift coverage", [0]),         # shares a word
        _subj("s2", "New door access system", [5]),          # shares its visit
    ])
    ids = _by_id(out)
    assert ids["s1"].title == "Holiday shift coverage"
    assert ids["s2"].title == "New door access system"
    assert set(ids) == {"s1", "s2"}


def test_rule3_a_new_id_for_an_existing_title_is_that_subject():
    prev = _map(_subj("s1", "Vacation requests", [0]), _subj("s2", "Agency spend", [5]))
    out = _reconcile(prev, [
        _subj("s1", "Vacation requests", [0]),
        _subj("s2", "Agency spend", [5]),
        _subj("s7", "Vacation request", [14], _pt("decided", "Backlog cleared by Friday", 15)),
    ])
    ids = _by_id(out)
    assert set(ids) == {"s1", "s2"}
    assert ids["s1"].visits == [0, 14], "coming back to it is a second chapter"
    assert ids["s1"].points[0].text == "Backlog cleared by Friday"


def test_rule4_visits_never_unhappen_and_new_ones_are_not_in_the_past():
    from app.pipeline import livemap

    prev = _map(
        _subj("s1", "Holiday coverage", [0]),
        _subj("s2", "Vacation requests", [8]),
        up_to=20,
    )
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [3]),           # moved: 0 stays, 3 is dropped
        _subj("s2", "Vacation requests", [8, 19, 24]),  # 19 is inside the overlap
        _subj("s3", "Agency spend", [4, 22]),           # new: 4 is before the mark
    ], up_to=30)
    # s2 at 19 directly follows s2 at 8, so it is the same chapter; 24 comes
    # after s3 and is a genuine return.
    assert livemap.chapters(out.subjects) == [(0, "s1"), (8, "s2"), (22, "s3"), (24, "s2")]
    ids = _by_id(out)
    assert ids["s1"].visits == [0]
    assert ids["s2"].visits == [8, 24]
    assert ids["s3"].visits == [22]


def test_rule4_a_new_subject_with_only_past_visits_lands_at_the_mark():
    prev = _map(_subj("s1", "Holiday coverage", [0]), up_to=20)
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0]),
        _subj("s2", "Agency spend", [3], _pt("point", "12% over budget", 23)),
        _subj("s3", "Badge-in system", [4]),
    ], up_to=30)
    ids = _by_id(out)
    assert ids["s2"].visits == [23], "the earliest point said since the mark"
    assert ids["s3"].visits == [20], "or the mark itself"


def test_rule5_decisions_and_actions_are_sticky_questions_are_not():
    prev = _map(_subj(
        "s1", "Holiday coverage", [0],
        _pt("decided", "Per-diem covers Dec 24 and 26", 4),
        _pt("action", "ask the per-diem pool", 6, who="Maria"),
        _pt("open", "3 night shifts still open", 3),
    ))
    # The meeting came back to the subject at minute 12, so the question may
    # have been answered there.
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 12],
                                  _pt("decided", "Per-diem covers Dec 24 and 26", 4))])
    kinds = sorted(p.kind for p in _by_id(out)["s1"].points)
    assert kinds == ["action", "decided"], "the action comes back; the answered question may go"


def test_rule5_a_subject_nobody_came_back_to_keeps_its_question():
    """Found by review: a subject copied forward with only some of its points
    lost its open question, though nothing was said about it since the last
    map and so nothing could have answered it."""
    prev = _map(_subj(
        "s1", "Patient transport delays", [2],
        _pt("point", "ED-to-floor waits up to 3 hours", 3),
        _pt("open", "Are we short of beds or porters?", 5),
    ), _subj("s2", "Flu vaccine clinic", [9]), up_to=10)
    out = _reconcile(prev, [
        _subj("s1", "Patient transport delays", [2], _pt("point", "ED-to-floor waits up to 3 hours", 3)),
        _subj("s2", "Flu vaccine clinic", [9, 12], _pt("point", "Clinic runs Nov 3 to Nov 14", 13)),
    ])
    assert [p.kind for p in _by_id(out)["s1"].points] == ["point", "open"]
    # Kept in other words, it is not brought back beside itself.
    out = _reconcile(prev, [
        _subj("s1", "Patient transport delays", [2],
              _pt("point", "ED-to-floor waits up to 3 hours", 3),
              _pt("point", "Beds or porters unclear", 5)),
        _subj("s2", "Flu vaccine clinic", [9, 12]),
    ])
    assert [p.text for p in _by_id(out)["s1"].points] == [
        "ED-to-floor waits up to 3 hours", "Beds or porters unclear"]


def test_rule6_two_rewordings_of_one_figure_are_one_point():
    """Found by review: two subjects merged, and "14 PTO requests pending
    approval" and "14 vacation requests still pending" both stayed, taking
    two of the subject's three places. The same figure in two wards is still
    two facts."""
    prev = _map(_subj("s1", "Vacation requests", [2], _pt("point", "14 vacation requests still pending", 3)),
                _subj("s2", "PTO approvals", [6]), up_to=10)
    out = _reconcile(prev, [
        {**_subj("s2", "PTO approvals", [6, 12], _pt("point", "14 PTO requests pending approval", 13)),
         "merged": ["s1"]},
    ])
    assert [p.text for p in out.subjects[0].points] == ["14 PTO requests pending approval"]
    out = _reconcile(_map(_subj("s1", "Patient flow", [2],
                                _pt("point", "ED waits up to 3 hours", 3),
                                _pt("point", "Floor waits up to 3 hours", 4))),
                     [_subj("s1", "Patient flow", [2, 12])])
    assert len(out.subjects[0].points) == 2
    # Without a figure, most of the words is not enough: nights and weekends.
    out = _reconcile(_map(_subj("s1", "Bed capacity", [2],
                                _pt("point", "Bed shortage on nights", 3),
                                _pt("point", "Bed shortage on weekends", 4))),
                     [_subj("s1", "Bed capacity", [2, 12])])
    assert len(out.subjects[0].points) == 2


def test_rule5_a_subject_copied_with_no_points_keeps_them():
    """Found by review: copying a subject forward bare dropped its open
    question though nothing answered it."""
    prev = _map(_subj(
        "s1", "Sepsis bundle compliance", [0],
        _pt("point", "Compliance fell to 71% in October", 2),
        _pt("open", "Is the order set the problem?", 6),
    ))
    out = _reconcile(prev, [_subj("s1", "Sepsis bundle compliance", [0])])
    kinds = sorted(p.kind for p in _by_id(out)["s1"].points)
    assert kinds == ["open", "point"]


def test_rule5_a_reworded_decision_replaces_the_old_one():
    """Found by review: "Agency nurses barred from ICU" came back as "No
    agency nurses in ICU", the old one was restored beside it, and the pair
    pushed a third decision off the map."""
    prev = _map(_subj(
        "s1", "Holiday coverage", [0],
        _pt("decided", "Per-diem pool covers Dec 24 nights", 3),
        _pt("decided", "Agency nurses barred from ICU over holidays", 8),
    ), up_to=20)
    out = _reconcile(prev, [_subj(
        "s1", "Holiday coverage", [0, 24],
        _pt("decided", "Per-diem pool covers Dec 24 nights", 3),
        _pt("decided", "No agency nurses in ICU during holidays", 8),
        _pt("decided", "Overtime capped at 12 hours a week", 26),
    )], up_to=30)
    texts = [p.text for p in _by_id(out)["s1"].points]
    assert texts == [
        "Per-diem pool covers Dec 24 nights",
        "No agency nurses in ICU during holidays",
        "Overtime capped at 12 hours a week",
    ]


def test_rule5_an_overturned_decision_gives_way_to_the_new_one():
    prev = _map(_subj("s1", "Holiday coverage", [0],
                      _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22],
                                  _pt("decided", "Tom will not cover Dec 25; Ana will", 23, who="Ana"))],
                     up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == ["Tom will not cover Dec 25; Ana will"]


@pytest.mark.parametrize("new", [
    "Per-diem pool covers Dec 26 nights",  # other figures: another decision
    "Overtime capped at 12 hours a week",  # about something else
])
def test_rule5_a_different_new_decision_does_not_replace_a_dropped_one(new):
    prev = _map(_subj("s1", "Holiday coverage", [0],
                      _pt("decided", "Per-diem pool covers Dec 24 nights", 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22], _pt("decided", new, 23))], up_to=30)
    texts = sorted(p.text for p in _by_id(out)["s1"].points)
    assert texts == sorted(["Per-diem pool covers Dec 24 nights", new])


@pytest.mark.parametrize("kind,old,new,who", [
    ("decided", "Q1 budget capped at $2.1M", "Q1 budget capped at $2.3M", ""),
    ("decided", "Badge go-live set for Jan 12", "Badge go-live moved to Feb 2", ""),
    ("decided", "Go-live on Jan 12", "Go-live on Feb 2", ""),
    ("decided", "Hire 2 night porters", "Hire 3 night porters", ""),
    ("decided", "Cut agency spend by 10%", "Cut agency spend by 15%", ""),
    # The holiday spelled out is the same date. (A word swapped, "pool" for
    # "staff", is two decisions here as under rule 6.)
    ("decided", "Per-diem pool covers Dec 24 nights", "Per diem pool covers Christmas Eve nights", ""),
    # All but one of four or more words, and the date moved.
    ("decided", "Per-diem pool covers Dec 24 nights", "Per diem staff cover Dec 23 nights instead", ""),
    ("action", "Minutes out by Friday", "Minutes out by Monday", "Lena"),
])
def test_rule5_a_revised_figure_replaces_the_decision(kind, old, new, who):
    """Found by review: a decision revised by its figure — a sum, a count, a
    date moved, a deadline put back — stood beside the one it replaced, and
    the room read two budgets, two go-live dates."""
    prev = _map(_subj("s1", "Budget review", [0], _pt(kind, old, 3, who=who)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Budget review", [0, 22], _pt(kind, new, 23, who=who))], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == [new]


@pytest.mark.parametrize("kind,old,new,old_who,new_who", [
    ("decided", "Hire 2 night porters", "Hire 3 day porters", "", ""),
    ("decided", "Cut agency spend by 10%", "Cut overtime spend by 15%", "", ""),
    ("decided", "Ward 4B gets 2 float nurses", "Ward 5B gets 2 float nurses", "", ""),
    ("decided", "Q1 budget capped at $2.1M", "Q2 budget capped at $2.3M", "", ""),
    ("decided", "Room 12 reopens for overflow", "Room 14 reopens for overflow", "", ""),
    ("decided", "Per-diem pool covers Dec 24 nights", "Per-diem pool covers Dec 31 nights", "", ""),
    ("decided", "Go-live on Jan 12", "Pharmacy go-live on Feb 2", "", ""),
    ("action", "Minutes out by Friday", "Minutes out by Monday", "Lena", "Ana"),
])
def test_rule5_a_new_figure_on_another_thing_is_another_decision(kind, old, new, old_who, new_who):
    """The other side of the revision rule: another shift, another budget
    line, another ward, room or quarter, two nights covered, or another
    owner's deadline is a second decision, and the one the model dropped
    comes back."""
    prev = _map(_subj("s1", "Budget review", [0], _pt(kind, old, 3, who=old_who)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Budget review", [0, 22], _pt(kind, new, 23, who=new_who))],
                     up_to=30)
    assert sorted(p.text for p in _by_id(out)["s1"].points) == sorted([old, new])


@pytest.mark.parametrize("kind,new,replaced", [
    ("open", "Do we still need two more night porters?", True),
    ("point", "Two more night porters on hold until the budget review", True),
    # Without a word that takes it back, a question or a point about the
    # decision follows it up; the decision stands.
    ("open", "Who interviews the two more night porters?", False),
    ("point", "Two more night porters start in January", False),
])
def test_rule5_a_decision_asked_again_or_called_off_gives_way(kind, new, replaced):
    """Found by review: a decision the meeting reopened or put on hold stood
    beside the question or the hold, so the TV said both "decided" and "not
    decided"."""
    old = "Hire two more night porters"
    prev = _map(_subj("s1", "Porter staffing", [0], _pt("decided", old, 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Porter staffing", [0, 22], _pt(kind, new, 23))], up_to=30)
    texts = sorted(p.text for p in _by_id(out)["s1"].points)
    assert texts == ([new] if replaced else sorted([old, new]))


def test_rule5_an_action_does_not_replace_a_dropped_decision():
    """An action about a decision carries it out; it does not overturn it."""
    prev = _map(_subj("s1", "Holiday coverage", [0],
                      _pt("decided", "Agency nurses barred from ICU over holidays", 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22],
                                  _pt("action", "Tell agency nurses about ICU over holidays", 23, who="Dev"))],
                     up_to=30)
    assert sorted(p.kind for p in _by_id(out)["s1"].points) == ["action", "decided"]


def test_rule5_one_new_decision_stands_in_for_one_old_one_at_most():
    prev = _map(_subj("s1", "Holiday coverage", [0],
                      _pt("decided", "Agency nurses barred from ICU over holidays", 3),
                      _pt("decided", "Agency nurses barred from ED over holidays", 5)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22],
                                  _pt("decided", "No agency nurses in ICU over holidays", 23))], up_to=30)
    assert len(_by_id(out)["s1"].points) == 2


def test_rule5_points_the_model_never_saw_stay_put():
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("open", "3 night shifts still open", 3)))
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0])], shown=set())
    assert _by_id(out)["s1"].points[0].text == "3 night shifts still open"


def test_rule6_rewordings_collapse_and_the_more_important_kind_wins():
    prev = _map(_subj(
        "s1", "Badge-in system", [0],
        _pt("open", "Training for the night shift?", 3),
        _pt("decided", "Goes live January 12", 2),
    ))
    out = _reconcile(prev, [_subj(
        "s1", "Badge-in system", [0],
        _pt("decided", "Night shift training starts in January", 14),
        _pt("decided", "Go-live January 12", 2),
    )])
    texts = [p.text for p in _by_id(out)["s1"].points]
    assert texts == ["Go-live January 12", "Night shift training starts in January"]


def test_rule6_at_most_three_points_most_important_first():
    out = _reconcile(_map(), [_subj(
        "s1", "Patient transport", [0],
        _pt("point", "ED-to-floor waits up to 3 hours", 1),
        _pt("open", "Short of beds, or of porters?", 2),
        _pt("action", "track ED-to-floor times", 3, who="Priya"),
        _pt("decided", "Add a night porter", 4),
        _pt("point", "Porters cover two floors", 5),
    )])
    points = _by_id(out)["s1"].points
    assert [p.kind for p in points] == ["open", "action", "decided"]
    assert [p.at for p in points] == [2, 3, 4], "back in the order they were said"



def test_rule6_points_whose_numbers_differ_are_two_points():
    """"Dec 24" and "Dec 26" share every other word, and are two decisions.
    Collapsing them took a decision off the TV — rule 5 says it may not go."""
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Per-diem covers Dec 24", 2)))
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0, 12],
              _pt("decided", "Per-diem covers Dec 26", 13),
              _pt("decided", "Tom covers Dec 31 night", 14),
              _pt("decided", "Tom covers Dec 31 night shift", 15)),
    ])
    texts = sorted(p.text for p in _by_id(out)["s1"].points)
    assert "Per-diem covers Dec 24" in texts, "the earlier decision stays"
    assert "Per-diem covers Dec 26" in texts
    assert sum("Dec 31" in t for t in texts) == 1, "a true rewording still collapses"


def test_rule6_two_peoples_actions_are_two_actions():
    prev = _map(_subj("s1", "Agency spend", [0],
                      _pt("action", "send the cost breakdown", 2, who="Dev")))
    out = _reconcile(prev, [
        _subj("s1", "Agency spend", [0, 12],
              _pt("action", "send the cost breakdown by Friday", 13, who="Maria")),
    ])
    owners = sorted(p.who for p in _by_id(out)["s1"].points)
    assert owners == ["Dev", "Maria"]


def test_rule6_a_decision_handed_on_folds_into_the_one_it_replaces():
    """Two owners' decisions stay apart, unless the new one names the old
    owner: then it is the same decision handed on."""
    prev = _map(_subj("s1", "Holiday coverage", [0],
                      _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")))
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 15],
                                  _pt("decided", "Ana covers the Dec 25 night instead of Tom", 16, who="Ana"))])
    assert [(p.who, p.text) for p in _by_id(out)["s1"].points] == [
        ("Ana", "Ana covers the Dec 25 night instead of Tom")]


def test_rule3_a_new_id_with_most_of_the_title_and_a_shared_visit_is_a_rename():
    """Found by review: "Contract labor costs" came back as "Agency and
    contract labor" under a new id with no points, and the TV showed both,
    the copy as a chapter at a minute nothing was said."""
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers the Dec 25 night", 3)),
                _subj("s2", "Contract labor costs", [5], _pt("decided", "No new agency contracts", 6)))
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0]),
        _subj("s3", "Agency and contract labor", [5]),
        _subj("s4", "Patient transport", [14], _pt("point", "ED waits up to 3 hours", 15)),
    ])
    ids = _by_id(out)
    assert set(ids) == {"s1", "s2", "s4"}
    assert ids["s2"].title == "Agency and contract labor"
    assert ids["s2"].visits == [5]
    assert [p.text for p in ids["s2"].points] == ["No new agency contracts"]


def test_rule4_a_past_copy_of_a_subject_still_on_the_map_is_dropped():
    prev = _map(_subj("s1", "Sepsis bundle compliance", [0], _pt("point", "Compliance fell to 71%", 2)),
                up_to=20)
    out = _reconcile(prev, [
        _subj("s1", "Sepsis bundle compliance", [0]),
        _subj("s2", "Sepsis bundle", [1]),
    ], up_to=30)
    assert [s.title for s in out.subjects] == ["Sepsis bundle compliance"]


def test_rule2_one_shared_generic_word_does_not_make_a_rename():
    """A reused id on "Pharmacy review" is not a better name for "Coverage
    review": they share only "review", and no visit."""
    prev = _map(_subj("s1", "Coverage review", [0], _pt("decided", "Tom takes Dec 25", 2)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Pharmacy review", [25])], up_to=30)
    titles = {s.title: s for s in out.subjects}
    assert set(titles) == {"Coverage review", "Pharmacy review"}
    assert titles["Coverage review"].id == "s1"
    assert titles["Coverage review"].points[0].text == "Tom takes Dec 25"
    assert titles["Pharmacy review"].id != "s1"
    # A real rename that keeps the visits still keeps the subject.
    renamed = _reconcile(prev, [_subj("s1", "Holiday cover rota", [0, 25])], up_to=30)
    assert [s.title for s in renamed.subjects] == ["Holiday cover rota"]


def test_rule7_a_link_must_name_another_subject():
    prev = _map(_subj("s1", "Holiday coverage", [0]), _subj("s2", "Badge-in system", [5]))
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0]),
        _subj("s2", "Badge-in system", [5]),
        _subj(
            "s3", "Agency spend", [14],
            _pt("decided", "No new agency contracts", 15, link="s1"),
            _pt("action", "Linked by title", 16, link="Badge-in system"),
            _pt("open", "Linked to itself", 17, link="s3"),
        ),
        _subj("s4", "Patient transport", [18], _pt("point", "Linked to nothing", 18, link="s99")),
    ])
    ids = _by_id(out)
    links = {p.text: p.link for p in ids["s3"].points}
    assert links == {
        "No new agency contracts": "s1",
        "Linked by title": "s2",
        "Linked to itself": "",
    }
    assert ids["s4"].points[0].link == ""


def test_rule7_links_follow_the_models_renumbering():
    prev = _map(_subj("s1", "Holiday coverage", [0]))
    out = _reconcile(prev, [
        _subj("s1", "Patient transport", [14]),        # becomes s2
        _subj("s5", "Bed capacity", [16], _pt("point", "Ties to transport", 16, link="s1")),
    ])
    ids = _by_id(out)
    transport = next(s for s in out.subjects if s.title == "Patient transport")
    assert ids["s5"].points[0].link == transport.id != "s1"


def test_rule8_adjacent_visits_to_one_subject_are_one_chapter():
    out = _reconcile(_map(), [
        _subj("s1", "Holiday coverage", [0, 4]),
        _subj("s2", "Vacation requests", [8]),
        _subj("s3", "Holiday coverage extras", [9]),
    ])
    ids = _by_id(out)
    assert ids["s1"].visits == [0]


def test_rule8_the_chapter_count_is_capped_oldest_returns_first():
    from app.pipeline import livemap

    # Two subjects alternating every minute: 60 chapters.
    out = _reconcile(_map(), [
        _subj("s1", "Holiday coverage", range(0, 60, 2)),
        _subj("s2", "Vacation requests", range(1, 60, 2)),
    ], up_to=60)
    chs = livemap.chapters(out.subjects)
    assert len(chs) <= livemap.MAX_CHAPTERS
    assert chs[-1] == (59, "s2"), "the latest chapters survive"


def test_rule8_the_subject_count_is_capped_keeping_decisions():
    from app.pipeline import livemap

    proposed = [_subj(f"s{i}", f"Subject {i} title", [i]) for i in range(1, 25)]
    proposed[0]["points"] = [_pt("decided", "An early decision", 1)]
    out = _reconcile(_map(), proposed, up_to=30)
    ids = _by_id(out)
    assert len(ids) == livemap.MAX_SUBJECTS
    assert "s1" in ids, "a subject with a decision outlives newer ones without"
    assert "s24" in ids and "s2" not in ids



def test_rule8_the_cap_never_drops_what_the_room_is_discussing_now():
    """Sixteen subjects, each with a decision, and the meeting moves on to a
    seventeenth where nothing is decided yet. "Undecided goes first" must not
    throw out the subject being discussed, nor one just returned to."""
    from app.pipeline import livemap

    words = ["coverage", "vacation", "agency", "badge", "transport", "beds",
             "parking", "payroll", "training", "audit", "pharmacy", "laundry",
             "security", "catering", "linen", "radiology"]
    prev_subjects = [
        _subj(f"s{i + 1}", f"{w.title()} review", [i * 5], _pt("decided", f"{w} settled", i * 5 + 1))
        for i, w in enumerate(words)
    ]
    # s1 has no decision of its own: returned to in the new speech, it is
    # fresh, so it outlives older subjects that do have one.
    prev_subjects[0]["points"] = [_pt("point", "coverage discussed", 1)]
    prev = _map(*prev_subjects, up_to=80)
    proposed = [dict(s) for s in prev_subjects]
    proposed[0] = _subj("s1", "Coverage review", [0, 82], _pt("point", "coverage discussed", 1))
    proposed.append(_subj("s17", "Elevator outage", [86]))
    out = _reconcile(prev, proposed, up_to=90)
    ids = _by_id(out)
    assert len(ids) == livemap.MAX_SUBJECTS
    assert "s17" in ids, "the subject being discussed now stays"
    assert "s1" in ids, "and so does the one just returned to"
    assert "s2" not in ids, "the oldest one not touched since goes instead"


def test_garbage_leaves_the_previous_map_standing():
    from app.pipeline import livemap

    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom takes Dec 25", 2)))
    for parsed in (None, [], "text", {"subjects": "nope"}, {"other": 1}, [1, 2]):
        out = livemap.reconcile_map(prev, parsed, 20)
        assert [s.id for s in out.subjects] == ["s1"]
        assert out.subjects[0].points[0].text == "Tom takes Dec 25"
        assert out.upTo == 20


def test_sanitize_cleans_what_the_laptop_sends_back():
    m = _map(
        _subj("S1!", "Holiday   coverage", [999, -4], _pt("weird", "a point", 3, link="s2")),
        _subj("s1", "Duplicate id", [5]),
        _subj("s2", "", [6]),
        _subj("s3", "Badge-in system", []),
        up_to=10,
    )
    from app.pipeline import livemap

    m = livemap.sanitize_map(m, 10)
    ids = _by_id(m)
    assert set(ids) == {"s1", "s3"}
    assert ids["s1"].title == "Holiday coverage"
    assert ids["s1"].points[0].kind == "point"
    assert ids["s1"].points[0].link == "", "s2 is not on the map"


def test_render_previous_lists_every_subject_and_points_within_budget():
    from app.pipeline import livemap

    prev = _map(
        _subj("s1", "Old subject", [0], _pt("decided", "x " * 30, 1)),
        _subj("s2", "New subject", [9], _pt("decided", "y " * 30, 9)),
    )
    text, shown = livemap.render_previous(prev, 260)
    assert "Old subject" in text and "New subject" in text
    assert shown == {"s2"}, "the most recent subject gets the budget first"
    text, shown = livemap.render_previous(prev, 10000)
    assert shown == {"s1", "s2"}


# ---- Settings ----------------------------------------------------------------

def test_save_map_params_clamps_and_retires_the_old_keys(client):
    """The v0.22-era keys meant something else; a server.env that still holds
    them must not steer the rebuild, and the next save drops them."""
    from fastapi.testclient import TestClient

    from app import config as app_config
    from app.main import app

    app_config.ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    existing = (
        app_config.ENV_FILE.read_text(encoding="utf-8")
        if app_config.ENV_FILE.exists() else ""
    )
    app_config.ENV_FILE.write_text(
        existing + "LIVE_MAP_INTERVAL_SEC=90\nLIVE_MAP_NUM_PREDICT=900\n", encoding="utf-8"
    )
    _clear_all_settings_caches()

    local = TestClient(app, base_url="http://127.0.0.1:8080", client=("127.0.0.1", 40031))
    before = local.get("/setup/state").json()
    assert before["liveParams"]["liveMapRebuildSec"] == 600

    resp = local.post("/setup/save", json={
        "recipients": before.get("recipients") or [],
        "emailTemplate": before.get("emailTemplate") or "",
        "liveMapRebuildSec": 30,             # clamped up to 120
        "liveMapExcerptChars": 999999,       # clamped down to 24000
        "liveMapRebuildNumPredict": 100,     # clamped up to 512
        "liveMapPreviousChars": 5000,
        "liveNowIntervalSec": 5,             # clamped up to 30
    })
    assert resp.status_code == 200, resp.text
    env_text = app_config.ENV_FILE.read_text(encoding="utf-8")
    assert "LIVE_MAP_INTERVAL_SEC" not in env_text
    assert "LIVE_MAP_NUM_PREDICT=" not in env_text

    _clear_all_settings_caches()
    after = local.get("/setup/state").json()["liveParams"]
    assert after["liveMapRebuildSec"] == 120
    assert after["liveMapExcerptChars"] == 24000
    assert after["liveMapRebuildNumPredict"] == 512
    assert after["liveMapPreviousChars"] == 5000
    assert after["liveNowIntervalSec"] == 30

    cfg = client.get("/live/config", headers=AUTH).json()["map"]
    assert cfg["intervalSec"] == 120 and cfg["nowIntervalSec"] == 30

    # Put the defaults back for the tests that follow.
    local.post("/setup/save", json={
        "recipients": before.get("recipients") or [],
        "emailTemplate": before.get("emailTemplate") or "",
        "liveMapRebuildSec": 600, "liveMapExcerptChars": 14000,
        "liveMapRebuildNumPredict": 1600, "liveMapPreviousChars": 6000,
        "liveNowIntervalSec": 120,
    })
    _clear_all_settings_caches()


def test_live_map_test_endpoint_reports_what_it_had_to_repair(client):
    """The dashboard's "Test live map" runs the REAL rebuild over a fixed map
    and excerpt, never raises, and says what the server had to repair. The
    canned model returns a map without the sample's subject, so the server
    must report putting it back."""
    from fastapi.testclient import TestClient

    from app.main import app

    local = TestClient(app, base_url="http://127.0.0.1:8080", client=("127.0.0.1", 40032))
    result = local.post("/setup/live-map-test", json={}).json()
    assert set(result) >= {
        "ok", "enabled", "model", "latencyMs", "intervalSec", "slowerThanInterval",
        "subjects", "proposed", "restored", "renumbered", "answeredQuestion", "error",
    }
    assert result["ok"] is True and result["error"] is None
    assert result["proposed"] == 1
    # The canned answer reuses s1 for "Renewal quote" at minute 0. The sample's
    # s1 is "Vendor renewal" at minute 2: one shared word of two, and no shared
    # visit, so rule 2 makes the answer a new subject and the sample's subject
    # comes back — and the test says so, which is what the operator needs to
    # see when a model does this.
    assert result["restored"] == ["s1"]
    assert result["renumbered"] == ["s1"]
    titles = sorted(s["title"] for s in result["subjects"])
    assert titles == ["Renewal quote", "Vendor renewal"]

    remote = TestClient(app, client=("203.0.113.9", 40033))
    assert remote.post("/setup/live-map-test", json={}).status_code == 403


def test_rule6_the_more_important_kind_wins_whichever_comes_first():
    """The same words as a point and as a decision are one decision, in either
    order — the kind's priority, not the order of arrival, decides."""
    for first, second in (("point", "decided"), ("decided", "point")):
        out = _reconcile(_map(), [_subj(
            "s1", "Rota", [0],
            _pt(first, "Rota posted Monday", 2),
            _pt(second, "Rota is posted Monday", 3),
        )])
        points = _by_id(out)["s1"].points
        assert [p.kind for p in points] == ["decided"], (first, second)


def test_two_letter_codes_and_numbers_keep_subjects_and_points_apart():
    """"ED" and "OR", "4B" and "5B", Q1 and Q2 are what tell these apart; read
    as noise, each pair became one subject or one point."""
    from app.pipeline import livemap

    out = _reconcile(_map(), [
        _subj("s1", "ED staffing", [0], _pt("decided", "Two more ED nurses", 2)),
        _subj("s2", "OR staffing", [12], _pt("decided", "OR keeps its rota", 13)),
    ])
    assert sorted(s.title for s in out.subjects) == ["ED staffing", "OR staffing"]
    prev = _map(_subj("s1", "Ward closures", [0], _pt("decided", "Ward 4B closes Friday", 2)))
    out = _reconcile(prev, [_subj("s1", "Ward closures", [0, 12],
                                  _pt("decided", "Ward 5B closes Friday", 13))])
    assert sorted(p.text for p in _by_id(out)["s1"].points) == ["Ward 4B closes Friday", "Ward 5B closes Friday"]
    out = _reconcile(_map(), [_subj("s1", "Targets", [0],
                                    _pt("decided", "Q1 target met", 2),
                                    _pt("open", "Q2 target met?", 3))])
    assert [p.kind for p in _by_id(out)["s1"].points] == ["decided", "open"]
    # The Now line tells them apart too.
    subjects = [{"id": "s1", "title": "ED staffing"}, {"id": "s2", "title": "OR staffing"}]
    now = livemap.reconcile_now({"subject": "s1", "title": "OR staffing", "gist": "x"}, subjects)
    assert now.subject == "s2"
    # …and ordinary short words are still noise.
    assert livemap._words("Plan of the day") == {"plan", "day"}


def test_rule4_listing_the_same_subjects_in_another_order_keeps_every_visit():
    """Two subjects visited in the same minute: the chapter order may not
    depend on the order the model listed them in, or a return visit between
    two visits to one subject folds away."""
    from app.pipeline import livemap

    prev = _map(_subj("s1", "Holiday coverage", [4, 5]), _subj("s2", "Badge system", [4]))
    before = livemap.chapters(prev.subjects)
    assert [sid for _, sid in before] == ["s1", "s2", "s1"]
    out = _reconcile(prev, [_subj("s2", "Badge system", [4]), _subj("s1", "Holiday coverage", [4, 5])], up_to=12)
    assert _by_id(out)["s1"].visits == [4, 5]
    assert livemap.chapters(out.subjects) == before


def test_the_budget_counts_other_scripts_as_the_tokens_they_are():
    """A non-ASCII character is about a token; counted as one character, a
    meeting in another script overflowed the window."""
    from app.pipeline import _ollama, livemap

    assert livemap.units("abc") == 3
    assert livemap.units("会議") == 6
    assert livemap.units("café") == 6
    text = "x" * 50 + "会議" * 50
    assert livemap.units(livemap.tail_within(text, 30)) <= 30
    assert livemap.tail_within(text, 30) == "会議" * 5
    assert livemap.tail_within("short", 30) == "short"
    # The previous map in another script stays inside its budget too.
    prev = _map(*[
        _subj(f"s{i}", f"会議の議題 {i}", [i], _pt("decided", "決定事項はこれです" * 3, i))
        for i in range(1, 9)
    ], up_to=20)
    text, shown = livemap.render_previous(prev, 1000)
    bare = sum(livemap.units(line) + 1 for line in text.split("\n") if '"points"' not in line)
    assert livemap.units(text) <= max(1000, bare)
    assert _ollama.estimate_tokens(text) * 3 <= livemap.units(text) + 3


def test_the_route_trims_an_overlong_window_by_units(client, monkeypatch):
    """The route keeps the newest speech that fits, measured as the model
    will be charged for it."""
    from app.pipeline import livemap

    seen = {}

    async def fake_run_map(window, attendees, previous, elapsed, settings, **kw):
        seen["window"] = window
        from app.models import TimelineMap
        return TimelineMap(subjects=[], upTo=elapsed)

    monkeypatch.setattr(livemap, "run_map", fake_run_map)
    from app.config import get_settings
    from app.routes import live as live_route

    # The budget the route itself trims to, not a looser one: a character
    # slice would pass a loose bound while sending three times the tokens.
    budget = livemap.prompt_budget(get_settings(), live_route._MAX_MAP_WINDOW_CHARS)[0]
    window = "[00] " + "会" * budget
    r = client.post("/live/map", json=_payload(transcriptWindow=window), headers=AUTH)
    assert r.status_code == 200, r.text
    assert livemap.units(seen["window"]) <= budget
    assert livemap.units(seen["window"]) > budget - 3, "as much of the newest as fits"
    assert seen["window"].endswith("会")


def test_rule3_swapped_ids_on_two_similar_titles_keep_each_title_with_its_history():
    """Rule 3 before the same-id test: "Holiday coverage" and "Holiday
    coverage extras" share most of their words, so a model that swapped their
    ids looked like two renames."""
    prev = _map(_subj("s1", "Holiday coverage", [0]), _subj("s2", "Holiday coverage extras", [5]))
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage extras", [5]),
        _subj("s2", "Holiday coverage", [0]),
    ])
    ids = _by_id(out)
    assert (ids["s1"].title, ids["s1"].visits) == ("Holiday coverage", [0])
    assert (ids["s2"].title, ids["s2"].visits) == ("Holiday coverage extras", [5])
    # s1 reused for the other's exact title: that subject, and s1 comes back.
    out = _reconcile(prev, [_subj("s1", "Holiday coverage extras", [5])])
    assert sorted(s.title for s in out.subjects) == ["Holiday coverage", "Holiday coverage extras"]


def test_rule4_a_new_subject_said_in_the_overlap_keeps_its_minute():
    """The laptop's window starts a little before the previous mark, so a
    subject raised in that overlap is real and keeps when it was raised."""
    prev = _map(_subj("s1", "Holiday coverage", [0]), _subj("s2", "Vacation requests", [8]), up_to=20)
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0]),
        _subj("s2", "Vacation requests", [8]),
        _subj("s3", "Agency spend", [19]),
    ], up_to=30)
    assert _by_id(out)["s3"].visits == [19]


def test_sanitize_cleans_link_ids_it_can_still_follow():
    from app.pipeline import livemap

    m = livemap.sanitize_map(_map(
        _subj("s1", "Holiday coverage", [0], _pt("decided", "Per-diem covers it", 1, link=" S3! ")),
        _subj("s3", "Agency spend", [5]),
    ), 10)
    assert _by_id(m)["s1"].points[0].link == "s3"


def test_the_whole_rebuild_fits_a_small_window_whatever_the_script(monkeypatch):
    """Every title always goes in, and other scripts cost three times as much:
    at the smallest NUM_CTX the setup page allows, the OLDEST speech gives way,
    never the instructions or the map (Ollama drops the start of an overlong
    prompt). Fifty attendees are counted, not listed."""
    import asyncio

    from app.config import Settings
    from app.models import TimelineMap
    from app.pipeline import _ollama, livemap

    seen = {}

    async def spy(client_, settings, system, user, **kwargs):
        seen["system"], seen["user"], seen["np"] = system, user, kwargs["num_predict"]
        # A map answer at all: one with no subjects over a map is refused.
        return {"subjects": [{"id": "s1", "title": "Topic number 1", "visits": [3]}]}

    monkeypatch.setattr(livemap._ollama, "chat_json", spy)
    subjects = [
        {"id": f"s{i + 1}", "title": "会议" * 24, "visits": [i * 5],
         "points": [{"kind": "decided", "text": "决定" * 45, "at": i * 5}]}
        for i in range(16)
    ]
    prev = TimelineMap.model_validate({"subjects": subjects, "upTo": 100})
    # Pinned, not read from whatever an earlier test saved: with this answer
    # size, 3688 is the smallest NUM_CTX the setup page accepts.
    from app.setup.routes import min_context

    answer = 1600
    assert min_context({"LIVE_MAP": "true", "LIVE_MAP_REBUILD_NUM_PREDICT": answer},
                       Settings(BEARER_TOKEN="x")) == 3688
    for num_ctx in (3688, 4096, 8192):
        settings = Settings(NUM_CTX=num_ctx, LIVE_MAP_REBUILD_NUM_PREDICT=answer, BEARER_TOKEN="x")
        window = livemap.tail_within(("[99] " + "会" * 50 + " ") * 400, livemap.prompt_budget(settings)[0])
        names = [f"Attendee number {i} " + "名" * 10 for i in range(50)]
        asyncio.run(livemap.run_map(window, names, prev, 110, settings))
        used = _ollama.estimate_tokens(seen["system"]) + _ollama.estimate_tokens(seen["user"])
        assert used + seen["np"] <= num_ctx, f"NUM_CTX={num_ctx}: {used} + {seen['np']}"
        assert seen["user"].rstrip().endswith("会"), "the newest speech is what stays"
        assert "more" in seen["user"].split("\n", 1)[0], "attendees past the line are counted"


def test_the_suite_never_touches_the_real_config_home():
    """Saving settings in a test must not reach the operator's server.env."""
    import os
    from pathlib import Path

    from app import config as app_config

    home = Path(os.environ["MEETING_MASTER_HOME"])
    assert "meeting-master-tests-" in str(home)
    assert app_config.ENV_FILE.parent == home


# ---- Round 6: rule 6 keeps different decisions apart, and the rest ---------

# Pairs that share most of their words and are two decisions. Each collapsed
# to one before: the one listed first survived, so with the previous map's
# decision listed first ("Keep earlier decisions"), the NEW one was lost — in
# the reversal case the TV kept "Approve overtime" after the room said no.
_TWO_DECISIONS = (
    ("Night porter added on weekdays", "Night porter added on weekends"),
    ("Per-diem nurses cover Christmas Eve", "Per-diem nurses cover Christmas night"),
    ("Tom covers the Christmas Eve night shift", "Maria covers the Christmas Eve night shift"),
    # A reversal with anything else changed is a second decision, not the
    # first taken back.
    ("Approve overtime for weekdays", "Do not approve overtime for weekends"),
    ("Approve overtime for the ED", "Do not approve overtime for the ED on weekends"),
)


@pytest.mark.parametrize("old,new", _TWO_DECISIONS)
def test_rule6_two_decisions_one_word_apart_are_two_decisions(old, new):
    # Across rebuilds, the earlier decision listed first as the prompt asks.
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", old, 2)))
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 12],
                                  _pt("decided", old, 2), _pt("decided", new, 13))])
    assert sorted(p.text for p in _by_id(out)["s1"].points) == sorted([old, new])
    # And inside one answer, even the first build with no map before it.
    first = _reconcile(_map(), [_subj("s1", "Holiday coverage", [0],
                                      _pt("decided", old, 2), _pt("decided", new, 3))])
    assert len(_by_id(first)["s1"].points) == 2


@pytest.mark.parametrize("kind", ["action", "open"])
def test_rule6_actions_and_open_questions_are_held_to_the_same(kind):
    out = _reconcile(_map(), [_subj("s1", "Holiday coverage", [0],
                                    _pt(kind, "Check agency rates for weekdays", 2),
                                    _pt(kind, "Check agency rates for weekends", 3))])
    assert len(_by_id(out)["s1"].points) == 2


def test_rule6_a_restated_decision_is_still_one_and_keeps_its_detail():
    prev = _map(_subj("s1", "Overtime", [0], _pt("decided", "Approve overtime for the ED", 2)))
    reworded = _reconcile(prev, [_subj("s1", "Overtime", [0],
                                       _pt("decided", "Overtime for the ED approved", 2))])
    assert len(_by_id(reworded)["s1"].points) == 1
    detail = _reconcile(prev, [_subj("s1", "Overtime", [0, 12],
                                     _pt("decided", "Approve overtime for the ED", 2),
                                     _pt("decided", "Approve overtime for the ED on weekends", 13))])
    assert [p.text for p in _by_id(detail)["s1"].points] == [
        "Approve overtime for the ED on weekends"
    ], "one decision, with the detail the restatement added"


def test_rule6_an_answered_question_still_gives_way_to_its_decision():
    prev = _map(_subj("s1", "Weekend cover", [0], _pt("open", "Who covers weekends?", 2)))
    out = _reconcile(prev, [_subj("s1", "Weekend cover", [0, 12],
                                  _pt("decided", "Tom covers weekends", 13))])
    assert [(p.kind, p.text) for p in _by_id(out)["s1"].points] == [
        ("decided", "Tom covers weekends")
    ]


def test_rule6_plain_points_merge_at_three_fifths_of_their_words():
    """The threshold for plain points, pinned from both sides: 3 shared of 5
    is one point; 4 shared of 7 is two."""
    same = _reconcile(_map(), [_subj("s1", "Porters", [0],
                                     _pt("point", "porters cover east wing", 1),
                                     _pt("point", "porters cover west wing", 2))])
    assert len(_by_id(same)["s1"].points) == 1  # {porter, cover, wing} of 5
    apart = _reconcile(_map(), [_subj("s1", "Porters", [0],
                                      _pt("point", "porters cover east wing beds daily", 1),
                                      _pt("point", "porters cover west wing beds nightly", 2))])
    assert len(_by_id(apart)["s1"].points) == 2  # 4 of 8: below 0.6
    # The subset rule: everything the shorter one says, in the longer.
    subset = _reconcile(_map(), [_subj("s1", "Porters", [0],
                                       _pt("point", "porters cover two floors", 1),
                                       _pt("point", "porters cover two floors after midnight on weekdays", 2))])
    assert len(_by_id(subset)["s1"].points) == 1


def test_rule5_a_subject_keeps_the_newest_three_of_its_decisions():
    prev = _map(_subj("s1", "Holiday coverage", [0],
                      _pt("decided", "Tom takes Dec 24", 2),
                      _pt("decided", "Maria takes Dec 25", 5),
                      _pt("decided", "Dev takes Dec 26", 8)), up_to=10)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 12],
                                  _pt("decided", "Priya takes Dec 31", 13))])
    assert [p.at for p in _by_id(out)["s1"].points] == [5, 8, 13], "the oldest goes"


def test_rule8_the_chapter_cap_is_24_and_the_oldest_chapters_go():
    from app.pipeline import livemap

    assert (livemap.MAX_CHAPTERS, livemap.MAX_SUBJECTS) == (24, 16)
    out = _reconcile(_map(), [
        _subj("s1", "Holiday coverage", range(0, 60, 2)),
        _subj("s2", "Vacation requests", range(1, 60, 2)),
    ], up_to=60)
    chs = livemap.chapters(out.subjects)
    assert chs == [(m, "s1" if m % 2 == 0 else "s2") for m in range(36, 60)]


def test_rule3_a_subject_renamed_under_a_new_id_is_not_shown_twice():
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Per-diem covers Dec 24", 2)),
                _subj("s2", "Parking", [5]))
    out = _reconcile(prev, [
        _subj("s3", "Christmas staffing plan", [0, 12],
              _pt("decided", "Per-diem covers Dec 24", 2)),
        _subj("s2", "Parking", [5]),
    ])
    ids = _by_id(out)
    assert set(ids) == {"s1", "s2"}
    assert ids["s1"].title == "Christmas staffing plan"
    assert ids["s1"].visits == [0, 12]
    assert [p.text for p in ids["s1"].points] == ["Per-diem covers Dec 24"]


def test_rule3_a_shared_minute_with_a_point_of_its_own_or_a_shared_point_at_another_time_is_not_a_rename():
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Per-diem covers Dec 24", 2)))
    # Same minute, nothing in common: a second subject that started then.
    visit = _reconcile(prev, [_subj("s3", "Parking garage", [0], _pt("point", "Level 2 closes", 1))])
    assert {s.title for s in visit.subjects} == {"Holiday coverage", "Parking garage"}
    # Same point, never the same minute: not enough either.
    point = _reconcile(prev, [_subj("s3", "Budget review", [14],
                                    _pt("decided", "Per-diem covers Dec 24", 15))], up_to=20)
    assert {s.title for s in point.subjects} == {"Holiday coverage", "Budget review"}


_RENAME_PREV = dict(
    s1=("Holiday staffing", [0], ("decided", "Per-diem pool covers Dec 24 nights", 9)),
    s2=("Vacation requests", [11], ("point", "14 vacation requests still pending", 12)),
)


@pytest.mark.parametrize("proposal", [
    # A new id, the same minute, its point reworded.
    _subj("s3", "PTO approval backlog", [11], _pt("point", "14 PTO requests pending approval", 12)),
    # A new id, the minute copied a minute out, no points.
    _subj("s3", "PTO approval backlog", [12]),
    # The same id, renamed, the minute a minute out.
    _subj("s2", "PTO approval backlog", [12], _pt("point", "14 PTO requests pending approval", 12)),
    # The same id, renamed, no visits, its point reworded.
    _subj("s2", "PTO approval backlog", [], _pt("point", "14 PTO requests pending approval", 12)),
    # A new id that keeps one title word, a minute out.
    _subj("s3", "Vacation approval backlog", [12]),
    # A new id, the old minute, and a return with something new decided.
    _subj("s3", "PTO approval backlog", [11, 20], _pt("decided", "Approve PTO in order received", 21)),
])
def test_rule3_a_rename_with_a_second_slip_is_still_a_rename(proposal):
    """Found by review: a rename that also copied the minute a minute out,
    reworded the point or dropped the visits, split the subject in two on
    the TV — the old title restored beside the new."""
    prev = _map(*[_subj(sid, t, v, _pt(*pt)) for sid, (t, v, pt) in _RENAME_PREV.items()], up_to=15)
    out = _reconcile(prev, [
        _subj("s1", "Holiday staffing", [0], _pt("decided", "Per-diem pool covers Dec 24 nights", 9)),
        proposal,
    ], up_to=25)
    ids = _by_id(out)
    assert set(ids) == {"s1", "s2"}
    assert ids["s2"].title == proposal["title"]
    assert ids["s2"].visits[0] == 11


def test_rule3_a_rename_takes_the_subject_at_its_exact_minute_first():
    """Two subjects left out a minute apart: the copy is the one it shares the
    minute with, not the one it is a minute off."""
    prev = _map(_subj("s1", "Holiday staffing", [0]),
                _subj("s2", "Parking garage", [12]),
                _subj("s3", "Vacation requests", [11]), up_to=15)
    out = _reconcile(prev, [
        _subj("s1", "Holiday staffing", [0]),
        _subj("s9", "PTO approval backlog", [11]),
    ], up_to=25)
    ids = _by_id(out)
    assert ids["s3"].title == "PTO approval backlog"
    assert ids["s2"].title == "Parking garage"


def test_rule3_a_minute_out_after_the_mark_with_nothing_shared_is_not_a_rename():
    """A minute apart after the mark is two subjects that came up together,
    unless a title or a point says otherwise."""
    prev = _map(_subj("s1", "Holiday staffing", [0]),
                _subj("s2", "Vacation requests", [19], _pt("point", "14 requests still pending", 19)),
                up_to=20)
    out = _reconcile(prev, [
        _subj("s1", "Holiday staffing", [0]),
        _subj("s3", "Parking garage", [20], _pt("point", "Level 2 closes", 21)),
    ], up_to=30)
    assert {s.title for s in out.subjects} == {"Holiday staffing", "Vacation requests", "Parking garage"}


def test_rule1_a_subject_listed_on_its_own_is_not_merged_away():
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom takes Dec 24", 2)),
                _subj("s2", "Vacation requests", [5], _pt("decided", "Requests close Nov 30", 6)))
    out = _reconcile(prev, [
        {**_subj("s1", "Holiday coverage", [0]), "merged": ["s2"]},
        _subj("s2", "Vacation requests", [5]),
    ])
    ids = _by_id(out)
    assert set(ids) == {"s1", "s2"}
    assert [p.text for p in ids["s1"].points] == ["Tom takes Dec 24"]


def test_a_subject_listed_twice_is_one_subject_with_both_halves():
    out = _reconcile(_map(), [
        _subj("s1", "Holiday coverage", [0], _pt("decided", "Tom takes Dec 24", 2)),
        _subj("s1", "Holiday coverage plan", [0], _pt("action", "post the rota", 3, who="Dev")),
    ])
    assert len(out.subjects) == 1
    assert sorted(p.kind for p in out.subjects[0].points) == ["action", "decided"]


def test_sanitize_reads_the_newest_end_of_an_overlong_map():
    from app.models import TimelineMap
    from app.pipeline import livemap

    m = TimelineMap.model_validate({
        "subjects": [{"id": f"s{i}", "title": f"Subject {i} title", "visits": [i], "points": []}
                     for i in range(1, 101)],
        "upTo": 120,
    })
    ids = {s.id for s in livemap.sanitize_map(m, 24 * 60).subjects}
    assert "s100" in ids and "s1" not in ids


# ---- The answer's own budget -------------------------------------------------

def test_the_default_answer_budget_holds_a_map_at_every_cap():
    """A rebuild answer cut off mid-object parses to nothing, and the next
    rebuild, carrying the same map, is cut off in the same place. 1600 tokens
    held about seven full subjects."""
    import json

    from app.config import Settings
    from app.pipeline import livemap

    answer = livemap.full_map_answer()
    parsed = json.loads(answer)
    # It really is at the caps: every subject and point survives reconcile.
    out = livemap.reconcile_map(_map(), parsed, 300)
    assert len(out.subjects) == livemap.MAX_SUBJECTS
    assert all(len(s.points) == livemap.MAX_POINTS_PER_SUBJECT for s in out.subjects)
    assert len(livemap.chapters(out.subjects)) == livemap.MAX_CHAPTERS
    assert Settings.model_fields["LIVE_MAP_REBUILD_NUM_PREDICT"].default >= livemap.full_map_answer_tokens()


def test_the_rebuild_asks_for_a_compact_answer():
    from app.pipeline import livemap

    assert "one subject per line" in livemap.MAP_SYSTEM_PROMPT
    assert "only when they have something in them" in livemap.MAP_SYSTEM_PROMPT
    # An answer that leaves the empty keys out is read as a whole one.
    out = livemap.reconcile_map(_map(), {"subjects": [
        {"id": "s1", "title": "Holiday coverage", "visits": [0],
         "points": [{"kind": "decided", "text": "Tom takes Dec 24", "short": "Tom: Dec 24", "at": 2}]},
    ]}, 10)
    assert out.subjects[0].points[0].who == "" and out.subjects[0].points[0].link == ""


def test_an_answer_cut_off_at_its_limit_says_so():
    """Ollama's /api/chat reports done_reason "length" when num_predict ran
    out (its API documentation). "Not parseable" sent the operator to the
    model when the fix is the stage's max output tokens."""
    import asyncio

    import httpx

    from app.config import get_settings
    from app.pipeline import _ollama

    def handler(request):
        if request.url.path == "/api/show":
            return httpx.Response(200, json={"capabilities": ["completion"]})
        return httpx.Response(200, json={
            "message": {"role": "assistant", "content": '{"subjects": [{"id": "s1", "ti'},
            "done": True, "done_reason": "length",
        })

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            return await _ollama.chat_json(c, get_settings(), "sys", "user",
                                           num_predict=4096, temperature=0.1)

    with pytest.raises(ValueError, match="cut off at its 4096-token output limit"):
        asyncio.run(go())


def test_the_context_check_counts_the_maps_answer_only_while_the_map_is_on(client):
    from fastapi.testclient import TestClient

    local = TestClient(client.app, base_url="http://127.0.0.1:8080", client=("127.0.0.1", 40777))
    before = local.get("/setup/state").json()
    base = {"recipients": before.get("recipients") or [],
            "emailTemplate": before.get("emailTemplate") or "",
            "numCtx": 4096, "summaryNumPredict": 1400,
            "extractNumPredict": 1500, "liveExtractNumPredict": 600,
            # Sent, not assumed: an earlier test leaves a smaller one saved.
            "liveMapRebuildNumPredict": 4096}
    on = local.post("/setup/save", json={**base, "liveMap": True})
    assert on.status_code == 422
    assert "meeting map" in on.json()["detail"]
    assert "turn the meeting map off" in on.json()["detail"]
    off = local.post("/setup/save", json={**base, "liveMap": False})
    assert off.status_code == 200, off.text
    # Back as it was for the tests after this one.
    local.post("/setup/save", json={**base, "numCtx": 32768, "liveMap": True})


def test_fit_to_your_gpu_never_suggests_a_window_save_would_refuse(client):
    """Found by review: with the map on, Save refused 4096 and pointed to Fit,
    which could itself suggest 4096."""
    from fastapi.testclient import TestClient

    from app import config
    from app.setup import modelfit, routes

    need = routes.min_context({"LIVE_MAP": True, "LIVE_MAP_REBUILD_NUM_PREDICT": 4096}, config.get_settings())
    assert need > modelfit.MIN_USABLE_CTX
    info = {"llama.block_count": 32, "llama.attention.head_count_kv": 8,
            "llama.attention.key_length": 128, "llama.attention.value_length": 128,
            "llama.context_length": 131072}
    kv = modelfit.kv_bytes_per_token(info, "f16")
    # A card with room for a little over 4096 tokens, but not for the map.
    weights = 4 * modelfit.GB
    small = weights + modelfit.HEADROOM_BYTES + int(kv * 5000)
    plan = modelfit.plan_model(name="m", weights_bytes=weights, model_info=info,
                               vram_bytes=small, min_ctx=need)
    assert plan["verdict"] == "too big" and "meeting map off" in plan["note"]
    roomy = weights + modelfit.HEADROOM_BYTES + int(kv * (need + 1200))
    plan = modelfit.plan_model(name="m", weights_bytes=weights, model_info=info,
                               vram_bytes=roomy, min_ctx=need)
    assert plan["recommendedCtx"] >= need

    # And the number is Save's own: one token short is refused, it is accepted.
    local = TestClient(client.app, base_url="http://127.0.0.1:8080", client=("127.0.0.1", 40777))
    before = local.get("/setup/state").json()
    base = {"recipients": before.get("recipients") or [],
            "emailTemplate": before.get("emailTemplate") or "",
            "summaryNumPredict": 1400, "extractNumPredict": 1500, "liveExtractNumPredict": 600,
            "liveMapRebuildNumPredict": 4096, "liveMap": True}
    assert local.post("/setup/save", json={**base, "numCtx": need - 1}).status_code == 422
    ok = local.post("/setup/save", json={**base, "numCtx": need})
    assert ok.status_code == 200, ok.text
    local.post("/setup/save", json={**base, "numCtx": 32768})


# ---- The Now ask -------------------------------------------------------------

def test_the_now_ask_is_bounded_whatever_the_laptop_sends(client, monkeypatch):
    from app.pipeline import _ollama

    seen = {}

    async def fake_chat_json(client_, settings, system, user, **kw):
        seen["user"] = user
        return {"subject": "", "title": "", "gist": ""}

    monkeypatch.setattr(_ollama, "chat_json", fake_chat_json)
    window = "[00] " + "x" * 20000 + " [09] the end"
    r = client.post("/live/now", json=_now_payload(
        transcriptWindow=window, attendees=["N" * 200 + str(i) for i in range(50)],
    ), headers=AUTH)
    assert r.status_code == 200, r.text
    assert seen["user"].endswith("the end"), "the newest speech is what it reads"
    from app.routes import live as live_route
    assert len(seen["user"]) < live_route._MAX_NOW_WINDOW_CHARS + 1500
    assert "more" in seen["user"], "names past the attendee budget are counted, not listed"


# ---- Round 6 ------------------------------------------------------------------

@pytest.mark.parametrize("old_title,new_title", [
    ("Ward 4B staffing", "Ward 5B staffing"),
    ("ED nurse staffing", "OR nurse staffing"),
    ("Pharmacy budget review", "Nursing budget review"),
    ("Q1 budget review", "Q2 budget review"),
])
def test_rule2_a_reused_id_on_another_ward_unit_or_quarter_is_a_new_subject(old_title, new_title):
    """Found by review: three-word titles sharing two words read as one
    subject, so the old title vanished and its decision showed under the new
    one — the overwrite rule 2 exists to stop."""
    prev = _map(_subj("s1", old_title, [2], _pt("decided", "Add two night nurses", 8)), up_to=20)
    out = _reconcile(prev, [_subj("s1", new_title, [24], _pt("open", "Can it borrow float pool nurses?", 25))],
                     up_to=30)
    titles = {s.title: s for s in out.subjects}
    assert set(titles) == {old_title, new_title}
    assert [p.kind for p in titles[old_title].points] == ["decided"]
    assert titles[old_title].visits == [2]
    assert [p.kind for p in titles[new_title].points] == ["open"]


def test_rule2_a_title_that_only_adds_a_word_is_still_the_same_subject():
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers Dec 24", 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage plan", [24])], up_to=30)
    # One subject, renamed; its two visits with nothing between are one chapter.
    assert [(s.id, s.title) for s in out.subjects] == [("s1", "Holiday coverage plan")]
    assert [p.text for p in out.subjects[0].points] == ["Tom covers Dec 24"]


@pytest.mark.parametrize("old_title,new_title", [
    ("Ward 4B staffing", "Ward 5B staffing"),
    # No ward, unit or quarter to tell them apart: only the strict title test.
    ("Pharmacy budget review", "Nursing budget review"),
])
def test_rule2_listed_twice_under_one_id_for_two_wards_is_two_subjects(old_title, new_title):
    prev = _map(_subj("s1", old_title, [2], _pt("decided", "Add two night nurses", 8)), up_to=20)
    out = _reconcile(prev, [
        _subj("s1", old_title, [2]),
        _subj("s1", new_title, [24], _pt("open", "Can it borrow float pool nurses?", 25)),
    ], up_to=30)
    assert sorted(s.title for s in out.subjects) == sorted([old_title, new_title])


@pytest.mark.parametrize("old_title,new_title", [
    ("ED nurse staffing", "OR nurse staffing"),
    ("Pharmacy budget review", "Nursing budget review"),
])
def test_the_now_line_does_not_put_talk_about_the_or_under_the_ed(old_title, new_title):
    from app.pipeline import livemap

    subjects = [{"id": "s1", "title": old_title}]
    now = livemap.reconcile_now({"subject": "s1", "title": new_title, "gist": "a second circulator"},
                                subjects)
    assert (now.subject, now.title) == ("", new_title)
    shorter = " ".join(old_title.split()[::2])  # "ED staffing", "Pharmacy review"
    same = livemap.reconcile_now({"subject": "s1", "title": shorter, "gist": "night charge nurse"}, subjects)
    assert same.subject == "s1"


def test_rule4_a_made_up_minute_is_dropped_not_drawn_as_a_return_now():
    prev = _map(_subj("s1", "Holiday coverage", [0]), _subj("s2", "Supply orders", [12]), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 900]), _subj("s2", "Supply orders", [12])],
                     up_to=30)
    from app.pipeline import livemap

    assert livemap.chapters(out.subjects) == [(0, "s1"), (12, "s2")]
    # A slip of a minute past the newest marker is still now.
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 31])], up_to=30)
    assert _by_id(out)["s1"].visits == [0, 30]


def test_rule1_a_point_moved_by_an_undeclared_merge_shows_once():
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers Dec 24", 3)),
                _subj("s2", "Christmas rota", [10], _pt("decided", "Maria covers Dec 26", 12)))
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0],
                                  _pt("decided", "Tom covers Dec 24", 3),
                                  _pt("decided", "Maria covers Dec 26", 12))])
    everywhere = [p.text for s in out.subjects for p in s.points]
    assert everywhere.count("Maria covers Dec 26") == 1
    assert "s2" in _by_id(out), "the subject itself is history, and stays"


def test_rule6_plain_points_whose_figures_differ_are_two_points():
    prev = _map(_subj("s1", "ED flow", [0], _pt("point", "ED-to-floor waits up to 3 hours", 2)))
    out = _reconcile(prev, [_subj("s1", "ED flow", [0],
                                  _pt("point", "ED-to-floor waits up to 3 hours", 2),
                                  _pt("point", "ED-to-floor waits up to 5 hours", 4))])
    assert len(_by_id(out)["s1"].points) == 2


def test_rule6_short_words_must_share_five_letters_to_be_one_word():
    """"staff" and "start" share three letters: two different decisions."""
    prev = _map(_subj("s1", "Front desk", [0], _pt("decided", "Staff the front desk Monday", 2)))
    out = _reconcile(prev, [_subj("s1", "Front desk", [0],
                                  _pt("decided", "Staff the front desk Monday", 2),
                                  _pt("decided", "Start the front desk Monday", 4))])
    assert len(_by_id(out)["s1"].points) == 2


def test_the_map_prompt_states_the_subject_cap_the_answer_budget_is_sized_for():
    from app.pipeline import livemap

    assert f"At most {livemap.MAX_SUBJECTS} subjects" in livemap.MAP_SYSTEM_PROMPT


def test_rule3_a_new_id_for_another_ward_in_the_same_minute_is_not_a_rename():
    """Two wards taken together share a minute and most title words; a rename
    still needs the same ward."""
    prev = _map(_subj("s1", "Ward 4B staffing", [2], _pt("decided", "Add two night nurses to Ward 4B", 8)))
    out = _reconcile(prev, [_subj("s2", "Ward 5B staffing", [2], _pt("open", "Can Ward 5B borrow float nurses?", 3))])
    assert sorted(s.title for s in out.subjects) == ["Ward 4B staffing", "Ward 5B staffing"]


# ---- Round 7 ------------------------------------------------------------------

@pytest.mark.parametrize("forgotten,elsewhere", [
    # An open question asking the same thing is not the decision moved.
    (_pt("decided", "Pharmacy budget approved", 3), _pt("open", "Is the pharmacy budget approved?", 23)),
    # Nor is a wider decision said later...
    (_pt("decided", "Approve overtime", 3), _pt("decided", "Overtime approved for weekends", 23)),
    # ...a plain point with the words...
    (_pt("decided", "Approve overtime", 3), _pt("point", "Overtime was approved last year", 23)),
    # ...another person's action in the same words...
    (_pt("action", "Send the order list", 3, who="Dev"), _pt("action", "Send the order list", 23, who="Maria")),
    # ...or the same words decided about another budget at another time.
    (_pt("decided", "Budget approved", 3), _pt("decided", "Budget approved", 12)),
    # The same minute is not enough either: not the same kind...
    (_pt("decided", "Pharmacy budget approved", 3), _pt("open", "Pharmacy budget approved?", 3)),
    # ...nor the same owner.
    (_pt("action", "Send the order list", 3, who="Dev"), _pt("action", "Send the order list", 3, who="Maria")),
])
def test_rule1_a_forgotten_subject_keeps_what_another_subject_only_resembles(forgotten, elsewhere):
    """Found by review: restoring a forgotten subject dropped any point that
    looked like one elsewhere, whatever its kind, owner or minute — silently
    deleting decisions and actions."""
    prev = _map(_subj("s1", "Pharmacy budget", [0], forgotten),
                _subj("s2", "Board agenda", [10], _pt("point", "Board meets in March", 12)), up_to=20)
    out = _reconcile(prev, [_subj("s2", "Board agenda", [10, 22], elsewhere),
                            _subj("s3", "Parking", [24], _pt("point", "Level 2 shut", 25))], up_to=30)
    subjects = _by_id(out)
    assert [(p.kind, p.text, p.who) for p in subjects["s1"].points] == [
        (forgotten["kind"], forgotten["text"], forgotten.get("who", ""))
    ]
    assert elsewhere["text"] in [p.text for p in subjects["s2"].points]


_MOVED_PREV = (
    _subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers Dec 24", 3)),
    _subj("s2", "Christmas rota", [10], _pt("decided", "Maria covers Dec 26", 12),
          _pt("open", "Who covers New Year?", 13)),
)


@pytest.mark.parametrize("moved,old_subject", [
    # The old subject listed with what is left, listed bare, or left out.
    ("Maria covers Dec 26", [_subj("s2", "Christmas rota", [10], _pt("open", "Who covers New Year?", 13))]),
    ("Maria covers Dec 26", [_subj("s2", "Christmas rota", [10])]),
    ("Maria covers Dec 26", []),
    # Moved, and reworded on the way, at the minute it was said.
    ("Maria takes the Dec 26 shift", []),
])
def test_rule1_a_decision_the_model_moved_shows_once_where_it_put_it(moved, old_subject):
    prev = _map(*_MOVED_PREV, up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 24], _pt("decided", "Tom covers Dec 24", 3),
                                  _pt("decided", moved, 12))] + old_subject, up_to=30)
    subjects = _by_id(out)
    assert [p.text for p in subjects["s1"].points] == ["Tom covers Dec 24", moved]
    assert [p.text for p in subjects["s2"].points] == ["Who covers New Year?"]


@pytest.mark.parametrize("visits,points", [
    ([5], []),                                                   # visit kept
    ([6], []),                                                   # visit slipped a minute
    ([], []),                                                    # visits left out
    ([6], [_pt("decided", "No new agency contracts", 6)]),      # slipped, point copied
])
def test_rule2_a_reused_id_that_brings_no_new_speech_is_the_old_subject_renamed(visits, points):
    """Found by review: the strict title test (for a reused id carrying NEW
    speech) also caught a plain rename copied forward with its minute slipped
    or its visits left out, and the TV showed the subject twice or lost the
    better title."""
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers the Dec 25 night", 3)),
                _subj("s2", "Contract labor costs", [5], _pt("decided", "No new agency contracts", 6)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0]),
                            _subj("s2", "Agency and contract labor", visits, *points)], up_to=30)
    assert [(s.id, s.title, s.visits) for s in out.subjects] == [
        ("s1", "Holiday coverage", [0]), ("s2", "Agency and contract labor", [5]),
    ]
    assert [p.text for p in _by_id(out)["s2"].points] == ["No new agency contracts"]


def test_rule2_a_reused_id_with_new_points_and_no_visits_is_still_a_new_subject():
    """New speech is a point after the mark as much as a visit after it."""
    prev = _map(_subj("s1", "Pharmacy budget review", [2], _pt("decided", "Pharmacy cuts 5% of spend", 8)),
                up_to=20)
    out = _reconcile(prev, [_subj("s1", "Nursing budget review", [],
                                  _pt("decided", "Nursing keeps its budget", 25))], up_to=30)
    assert sorted(s.title for s in out.subjects) == ["Nursing budget review", "Pharmacy budget review"]
    titles = {s.title: s for s in out.subjects}
    assert [p.text for p in titles["Pharmacy budget review"].points] == ["Pharmacy cuts 5% of spend"]


def test_rule4_a_past_dated_subject_with_a_point_of_its_own_is_news_not_a_copy():
    """Found by review: a new "Nursing budget review" given a past minute was
    dropped as a copy of "Pharmacy budget review", taking its decision too."""
    prev = _map(_subj("s1", "Pharmacy budget review", [3], _pt("decided", "Pharmacy cuts 5% of spend", 5)),
                up_to=20)
    out = _reconcile(prev, [_subj("s1", "Pharmacy budget review", [3]),
                            _subj("s2", "Nursing budget review", [4], _pt("decided", "Nursing keeps its budget", 5))],
                     up_to=30)
    titles = {s.title: s for s in out.subjects}
    assert [p.text for p in titles["Nursing budget review"].points] == ["Nursing keeps its budget"]
    assert titles["Nursing budget review"].visits == [20], "drawn at the mark"
    # A copy that says nothing new is still a copy.
    copy = _reconcile(prev, [_subj("s1", "Pharmacy budget review", [3]),
                             _subj("s7", "Pharmacy budget", [3], _pt("decided", "Pharmacy cuts 5% of spend", 5))],
                      up_to=30)
    assert [s.title for s in copy.subjects] == ["Pharmacy budget review"]
    # One that restates its point since the mark is that subject come up
    # again: one subject, the decision once, not a second subject beside it.
    again = _reconcile(prev, [_subj("s1", "Pharmacy budget review", [3]),
                              _subj("s7", "Pharmacy budget", [3], _pt("decided", "Pharmacy cuts 5% of spend", 25))],
                       up_to=30)
    assert [(s.id, s.title) for s in again.subjects] == [("s1", "Pharmacy budget review")]
    assert [(p.text, p.at) for p in again.subjects[0].points] == [("Pharmacy cuts 5% of spend", 25)], (
        "restated since the mark, as a restatement in its own subject would be"
    )


@pytest.mark.parametrize("first,then", [
    ("Tom covers the Dec 25 night", "Tom will not cover the Dec 25 night"),
    ("Do not approve overtime for the ED", "Approve overtime for the ED"),
])
def test_rule6_a_decision_taken_back_leaves_only_the_later(first, then):
    """Found by review: with both kept, the TV showed "Tom covers the Dec 25
    night" right above "Tom will not cover the Dec 25 night"."""
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", first, 3, who="Tom")), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22], _pt("decided", first, 3, who="Tom"),
                                  _pt("decided", then, 23, who="Tom"))], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == [then]
    # Said in the same minute, which came last is unknown: both stay.
    same = _reconcile(_map(), [_subj("s1", "Holiday coverage", [0], _pt("decided", first, 3),
                                     _pt("decided", then, 3))])
    assert len(_by_id(same)["s1"].points) == 2


def test_about_same_needs_more_than_half_the_shorter_ones_words():
    from app.pipeline import livemap

    # Two of four shared: exactly half is not "about the same".
    assert not livemap._about_same("Agency nurses cover nights", "Agency nurses leave early")
    assert livemap._about_same("Agency nurses cover nights", "Agency nurses cover weekends")


def test_an_exacting_point_of_one_word_is_not_folded_into_a_longer_one():
    from app.pipeline import livemap

    assert not livemap._same_point("Approved", "Budget approved", exacting=True)
    assert livemap._same_point("Budget approved", "Budget approved Friday", exacting=True)


# ---- Round 8 ------------------------------------------------------------------

_ONE_SUBJECT_MAP = {"subjects": [_subj("s1", "Holiday coverage", [2], _pt("decided", "Tom takes Dec 25", 3))],
                    "upTo": 10}


@pytest.mark.parametrize("answer", [
    {},                                                   # nothing at all
    {"summary": "The room discussed holiday cover"},      # a map in words, no list
    {"subjects": "Holiday coverage"},                     # not a list
    {"subjects": []},                                     # an empty list, with a map before it
    {"subjects": ["not a subject", 42]},                  # nothing usable in it
    {"subjects": [{}]},                                   # a subject with nothing in it
    {"subjects": [{"points": [_pt("decided", "Tom takes Dec 25", 3)]}]},  # points, no subject to hang them on
    {"items": [_subj("s1", "Holiday coverage", [12])]},  # a list under another key
])
def test_an_answer_with_no_map_in_it_fails_and_the_speech_is_kept(client, monkeypatch, answer):
    """Found by review: an answer with no map in it came back as the previous
    map with its mark moved on, so the laptop took that stretch of speech as
    read and it was never mapped. A failure leaves the laptop's mark where
    it was, and the next rebuild reads the speech again."""
    from app.pipeline import extract

    async def fake(client_, settings, system, user, **kw):
        return answer

    monkeypatch.setattr(extract._ollama, "chat_json", fake)
    resp = client.post("/live/map", json=_payload(previous=_ONE_SUBJECT_MAP), headers=AUTH)
    assert resp.status_code == 502, resp.text
    assert "held no map" in resp.json()["detail"]


_HELD = _subj("s1", "Holiday coverage", [12], _pt("action", "Post the rota", 13, who="Priya"))


@pytest.mark.parametrize("answer", [
    {"Subjects": [_HELD]},             # capitalised
    {"map": {"subjects": [_HELD]}},    # one object down
    {"subjects": [{**{k: v for k, v in _HELD.items() if k != "title"}, "name": _HELD["title"]}]},  # title as "name"
    {"subjects": [{**{k: v for k, v in _HELD.items() if k != "title"}, "topic": _HELD["title"]}]},  # title as "topic"
])
def test_a_map_under_a_slightly_wrong_key_is_still_read(client, monkeypatch, answer):
    from app.pipeline import extract

    async def fake(client_, settings, system, user, **kw):
        return answer

    monkeypatch.setattr(extract._ollama, "chat_json", fake)
    resp = client.post("/live/map", json=_payload(previous=_ONE_SUBJECT_MAP), headers=AUTH)
    assert resp.status_code == 200, resp.text
    [s1] = resp.json()["subjects"]
    assert [p["text"] for p in s1["points"]] == ["Tom takes Dec 25", "Post the rota"]


def test_an_empty_first_map_is_an_answer_not_a_failure(client, monkeypatch):
    """Nothing worth mapping said yet is a real answer at the start."""
    from app.pipeline import extract

    async def fake(client_, settings, system, user, **kw):
        return {"subjects": []}

    monkeypatch.setattr(extract._ollama, "chat_json", fake)
    resp = client.post("/live/map", json=_payload(), headers=AUTH)
    assert resp.status_code == 200, resp.text
    assert resp.json()["subjects"] == []


def test_the_answer_may_be_the_list_itself():
    from app.pipeline import livemap

    assert livemap._subjects_list([{"id": "s1"}]) == [{"id": "s1"}]
    assert livemap._subjects_list({"a": {}, "b": {}}) is None, "two objects: which one?"
    assert livemap._subjects_list("subjects") is None


@pytest.mark.parametrize("title,kind,old,new", [
    ("Q1 budget", "decided", "Q1 budget capped at $2.1M", "Q1 budget raised to $2.3M"),
    ("Q1 budget", "decided", "Q1 budget capped at $2.1M", "Q1 budget capped at $2.3M"),
    ("Badge system", "decided", "Badge go-live set for Jan 12", "Badge go-live moved to Feb 2"),
    ("Night porters", "decided", "Hire 2 night porters", "Hire 3 night porters"),
    # One slot changed is a revision; two are one only when it says it moved.
    ("Theatre lists", "decided", "Theatre lists start 8am on weekdays", "Theatre lists start 8:30am on weekdays"),
    ("Theatre lists", "decided", "Theatre list starts 8am Mondays", "Theatre list moved to 9am Fridays"),
    # Called off, or asked again.
    ("Night porters", "point", "Hire 2 night porters", "Hiring 2 night porters on hold"),
    ("Night porters", "open", "Hire 2 night porters", "Do we still need 2 night porters?"),
])
def test_rule5_a_decision_revised_with_the_old_one_kept_shows_only_the_revision(title, kind, old, new):
    """Found by review: the prompt asks the model to keep earlier decisions,
    so it kept "capped at $2.1M" beside "raised to $2.3M", and the TV showed
    both as decided."""
    prev = _map(_subj("s1", title, [3], _pt("decided", old, 6)), up_to=20)
    out = _reconcile(prev, [_subj("s1", title, [3, 25], _pt("decided", old, 6), _pt(kind, new, 26))],
                     up_to=30)
    assert [(p.kind, p.text) for p in _by_id(out)["s1"].points] == [(kind, new)]
    # Said in the same minute, which came last is unknown: both stay.
    same = _reconcile(prev, [_subj("s1", title, [3, 25], _pt("decided", old, 26), _pt(kind, new, 26))],
                      up_to=30)
    assert len(_by_id(same)["s1"].points) == 2


@pytest.mark.parametrize("old,new", [
    # Two things about the same subject, both kept by the model, both real.
    ("Tom covers the Dec 25 night", "Tom covers the Dec 25 day shift"),
    ("Hire 2 night porters", "Hire 2 day porters"),
    ("Q1 budget capped at $2.1M", "Q2 budget capped at $2.3M"),
])
def test_rule5_a_second_decision_kept_beside_the_first_is_not_a_revision(old, new):
    prev = _map(_subj("s1", "Planning", [3], _pt("decided", old, 6, who="Tom")), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Planning", [3, 25], _pt("decided", old, 6, who="Tom"),
                                  _pt("decided", new, 26, who="Tom"))], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == [old, new]


_HANDED_PREV = (
    _subj("s1", "Holiday coverage", [0], _pt("decided", "Tom takes the Dec 25 night shift", 3, who="Tom"),
          _pt("open", "Who covers Dec 26?", 6)),
    _subj("s2", "Night porters", [24], _pt("decided", "Hire 2 night porters", 27)),
)


@pytest.mark.parametrize("new", [
    "Ana covers Dec 25 instead of Tom",
    "Ana takes Dec 25, not Tom",
    "Dec 25 night moved from Tom to Ana",
])
@pytest.mark.parametrize("kept", [False, True])
def test_rule5_a_decision_handed_to_someone_else_replaces_it_in_any_words(new, kept):
    """Found by review: after an earlier rebuild reworded "Tom covers the
    Dec 25 night", the room's overturn shared too few words with it, and the
    TV showed Tom AND Ana covering Dec 25 — whether the model dropped the old
    decision or kept it."""
    prev = _map(*_HANDED_PREV, up_to=27)
    old = [_pt("decided", "Tom takes the Dec 25 night shift", 3, who="Tom")] if kept else []
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0, 31], *old, _pt("decided", "Maria covers Dec 26", 33, who="Maria"),
              _pt("decided", new, 34, who="Ana")),
        _subj("s2", "Night porters", [24], _pt("decided", "Hire 2 night porters", 27)),
    ], up_to=38)
    assert [p.text for p in _by_id(out)["s1"].points if p.kind == "decided"] == ["Maria covers Dec 26", new]


@pytest.mark.parametrize("old,new,new_who", [
    # Another date: a second decision, though it names Tom and says "instead".
    ("Tom takes the Dec 24 night shift", "Ana takes the Dec 25 night shift instead of Tom", "Ana"),
    # Nobody named who had it: "not" alone is two decisions.
    ("Ana takes the Dec 25 night shift", "Maria takes the Dec 25 day shift, not nights", "Maria"),
    # Named, but said as an addition, not a change.
    ("Tom takes the Dec 25 night shift", "Ana shadows Tom on the Dec 25 night shift", "Ana"),
    # Named and "not", but about something else that day.
    ("Tom runs the Dec 25 night huddle for the surgical team", "Ana orders Dec 25 lunch, not Tom", "Ana"),
    # The owner's own second decision that day.
    ("Tom covers the Dec 25 night", "Tom will not cover the Dec 25 day shift", "Tom"),
])
def test_rule5_a_hand_on_needs_the_same_thing_and_the_old_owner_named(old, new, new_who):
    who = old.split()[0]
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", old, 3, who=who)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22], _pt("decided", old, 3, who=who),
                                  _pt("decided", new, 23, who=new_who))], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == [old, new]


def test_rule5_an_older_decision_brought_in_by_a_merge_does_not_undo_a_later_one():
    """Found by review: a declared merge carried the ORIGINAL decision in
    while the model dropped its overturn, and the original was read as
    replacing the overturn — the TV went back to "Tom covers the Dec 25
    night" after the room had said he would not."""
    prev = _map(_subj("s1", "Holiday coverage", [0, 31],
                      _pt("decided", "Tom will not cover Dec 25; Ana will", 34, who="Ana"),
                      _pt("decided", "Maria covers Dec 26", 33, who="Maria")),
                _subj("s2", "Dec 25 night shift", [4], _pt("decided", "Tom covers the Dec 25 night", 4, who="Tom")),
                up_to=38)
    out = _reconcile(prev, [
        {**_subj("s1", "Holiday coverage", [0, 4, 31], _pt("decided", "Tom covers the Dec 25 night", 4, who="Tom"),
                 _pt("decided", "Maria covers Dec 26", 33, who="Maria")), "merged": ["s2"]},
        _subj("s3", "Agency nurse spend", [40], _pt("point", "Agency spend up 12%", 41)),
    ], up_to=49)
    decided = [p.text for s in out.subjects for p in s.points if p.kind == "decided"]
    assert decided == ["Maria covers Dec 26", "Tom will not cover Dec 25; Ana will"]


_RB_PREV = (
    _subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")),
    _subj("s2", "Vacation requests", [8], _pt("point", "14 PTO requests pending approval", 10),
          _pt("action", "Managers clear backlog by Friday", 13, who="Managers")),
    _subj("s3", "Q1 budget", [15]),
)


def test_rule3_a_rename_whose_old_id_went_to_the_next_new_subject():
    """Found by review: a model that numbers subjects by position renamed s2
    under s3 and handed s2 to a new subject. Rule 2 gave the new subject a
    fresh id — but s2 still counted as named, so the rename was never found
    and the TV showed "Vacation requests" beside "Leave requests"."""
    prev = _map(*_RB_PREV, up_to=16)
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")),
        _subj("s3", "Leave requests", [8], _pt("point", "14 PTO requests pending approval", 10),
              _pt("action", "Managers clear backlog by Friday", 13, who="Managers")),
        _subj("s4", "Q1 budget", [15], _pt("decided", "Q1 budget capped at $2.1M", 18)),
        _subj("s2", "Night porters", [24], _pt("decided", "Hire 2 night porters", 27)),
    ], up_to=27)
    assert [(s.id, s.title, s.visits) for s in out.subjects] == [
        ("s1", "Holiday coverage", [0]), ("s2", "Leave requests", [8]),
        ("s3", "Q1 budget", [15]), ("s4", "Night porters", [24]),
    ]
    assert [p.text for p in _by_id(out)["s3"].points] == ["Q1 budget capped at $2.1M"]


def test_rule3_a_subject_caught_as_it_began_may_take_a_clearer_title():
    """Found by review: the last rebuild caught "Q1 budget" in its first
    minute, with nothing said in it yet; this one titled it properly under a
    new id, and the TV showed an empty "Q1 budget" beside it."""
    prev = _map(*_RB_PREV, up_to=16)
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [0], _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")),
        _subj("s2", "Vacation requests", [8], _pt("point", "14 PTO requests pending approval", 10),
              _pt("action", "Managers clear backlog by Friday", 13, who="Managers")),
        _subj("s4", "First quarter spending cap", [15], _pt("decided", "Q1 budget capped at $2.1M", 18)),
        _subj("s5", "Night porters", [24], _pt("decided", "Hire 2 night porters", 27)),
    ], up_to=27)
    assert [s.title for s in out.subjects] == [
        "Holiday coverage", "Vacation requests", "First quarter spending cap", "Night porters",
    ]
    assert _by_id(out)["s3"].title == "First quarter spending cap"
    # A subject with something said in it still needs a second sign.
    held = _reconcile(_map(_subj("s1", "Q1 budget", [15], _pt("point", "Spend is 4% over", 15)), up_to=16), [
        _subj("s4", "Parking garage", [15], _pt("point", "Level 2 shut", 15)),
    ], up_to=27)
    assert sorted(s.title for s in held.subjects) == ["Parking garage", "Q1 budget"]


_VAC_PREV = (
    _subj("s1", "Vacation requests", [11], _pt("point", "14 PTO requests pending approval", 12)),
    _subj("s2", "Holiday coverage", [15], _pt("decided", "Tom covers Dec 25 night", 17, who="Tom")),
)


@pytest.mark.parametrize("renamed", [
    # A return visit only, its old minute left out, its point reworded.
    _subj("s3", "PTO approval backlog", [24], _pt("point", "14 vacation requests still pending", 12),
          _pt("decided", "Managers clear backlog by Friday", 25)),
    # Its visits left out altogether, its point copied.
    _subj("s3", "PTO approval backlog", [], _pt("point", "14 PTO requests pending approval", 12)),
    # Its minute copied two out (the laptop rounds [mm] markers).
    _subj("s3", "PTO approval backlog", [13], _pt("point", "14 PTO requests pending approval", 12)),
    _subj("s3", "Vacation approval backlog", [13]),
    # Its visits and points left out, its title kept in part.
    _subj("s3", "Vacation requests backlog", []),
])
def test_rule3_a_rename_under_a_new_id_with_a_second_slip_is_still_a_rename(renamed):
    prev = _map(*_VAC_PREV, up_to=20)
    out = _reconcile(prev, [renamed, _subj("s2", "Holiday coverage", [15],
                                           _pt("decided", "Tom covers Dec 25 night", 17, who="Tom"))], up_to=30)
    assert [(s.id, s.title) for s in out.subjects] == [("s1", renamed["title"]), ("s2", "Holiday coverage")]
    assert _by_id(out)["s1"].visits[0] == 11
    assert sum("14" in p.text for p in _by_id(out)["s1"].points) == 1


@pytest.mark.parametrize("other", [
    # Three minutes out is another subject, however alike the title.
    _subj("s3", "Vacation approval backlog", [14]),
    # Copied points dated back then, but not all of them the old subject's.
    _subj("s3", "Parking and leave", [24], _pt("point", "14 PTO requests pending approval", 12),
          _pt("point", "Level 2 of the garage shut", 12)),
])
def test_rule3_too_little_in_common_is_a_new_subject_not_a_rename(other):
    prev = _map(*_VAC_PREV, up_to=20)
    out = _reconcile(prev, [other, _subj("s2", "Holiday coverage", [15])], up_to=30)
    assert sorted(s.title for s in out.subjects) == sorted(["Holiday coverage", "Vacation requests", other["title"]])


def test_rule3_an_id_swapped_onto_another_subjects_title_leaves_its_own_findable():
    """A proposal under s1's id with s2's exact title is s2 (rule 3), so s1
    is still left out, and a rename of it under a new id is found."""
    prev = _map(_subj("s1", "Holiday coverage", [5], _pt("decided", "Tom covers Dec 24", 6)),
                _subj("s2", "Vacation requests", [5]), up_to=20)
    out = _reconcile(prev, [
        _subj("s1", "Vacation requests", [5]),
        _subj("s3", "Christmas staffing", [5], _pt("decided", "Tom covers Dec 24", 6)),
    ], up_to=30)
    assert sorted((s.id, s.title) for s in out.subjects) == [("s1", "Christmas staffing"), ("s2", "Vacation requests")]


def test_a_first_answer_with_no_map_in_it_fails_too(client, monkeypatch):
    from app.pipeline import extract

    async def fake(client_, settings, system, user, **kw):
        return {"summary": "The room discussed holiday cover"}

    monkeypatch.setattr(extract._ollama, "chat_json", fake)
    resp = client.post("/live/map", json=_payload(), headers=AUTH)
    assert resp.status_code == 502
    assert "held no map" in resp.json()["detail"]


@pytest.mark.parametrize("answer", [
    {"subjects": [{}]},
    {"subjects": ["not a subject", 42]},
    {"subjects": [{"points": [_pt("decided", "Tom takes Dec 25", 3)]}]},
])
def test_a_first_answer_listing_no_usable_subject_fails_too(client, monkeypatch, answer):
    """Found by review (round 10): the usable-subject check ran only once a
    map existed, so a first answer of {"subjects": [{}]} came back as an empty
    map with its mark moved on, and the first minutes were never mapped. An
    empty LIST is still an answer at the start: nothing worth mapping yet."""
    from app.pipeline import extract

    async def fake(client_, settings, system, user, **kw):
        return answer

    monkeypatch.setattr(extract._ollama, "chat_json", fake)
    resp = client.post("/live/map", json=_payload(), headers=AUTH)
    assert resp.status_code == 502, resp.text
    assert "held no map" in resp.json()["detail"]


@pytest.mark.parametrize("key", ["title", "name", "topic", "subject"])
def test_a_first_answer_naming_its_title_another_way_is_a_map(client, monkeypatch, key):
    from app.pipeline import extract

    async def fake(client_, settings, system, user, **kw):
        return {"subjects": [{"id": "s1", key: "Holiday cover", "visits": [1],
                              "points": [_pt("decided", "Tom covers Dec 25", 2)]}]}

    monkeypatch.setattr(extract._ollama, "chat_json", fake)
    resp = client.post("/live/map", json=_payload(), headers=AUTH)
    assert resp.status_code == 200, resp.text
    assert [s["title"] for s in resp.json()["subjects"]] == ["Holiday cover"]


def test_an_empty_first_list_is_an_answer(client, monkeypatch):
    from app.pipeline import extract

    async def fake(client_, settings, system, user, **kw):
        return {"subjects": []}

    monkeypatch.setattr(extract._ollama, "chat_json", fake)
    resp = client.post("/live/map", json=_payload(), headers=AUTH)
    assert resp.status_code == 200, resp.text


def test_rule3_a_new_subject_with_no_visits_and_nothing_shared_is_not_a_rename():
    prev = _map(*_VAC_PREV, up_to=20)
    out = _reconcile(prev, [_subj("s3", "Parking garage", [], _pt("point", "Level 2 shut", 24)),
                            _subj("s2", "Holiday coverage", [15])], up_to=30)
    assert sorted(s.title for s in out.subjects) == ["Holiday coverage", "Parking garage", "Vacation requests"]


@pytest.mark.parametrize("kind,first,again", [
    # A count in words is the same count in digits.
    ("decided", "Hire 2 night porters", "Two night porters to be hired"),
    # "hire"/"hired", "fund"/"funding": too short for five shared letters,
    # the same word all the same.
    ("open", "Can we fund 2 more beds?", "Funding for 2 more beds?"),
    ("action", "Dev audits the bed alarms", "Bed alarms audited by Dev"),
])
def test_rule6_a_count_in_words_or_another_form_of_a_word_is_the_same_point(kind, first, again):
    """Found by review's simulation: the TV kept "Hire 2 night porters" and
    "Two night porters to be hired" as two decisions in a third of meetings."""
    prev = _map(_subj("s1", "Night porters", [0], _pt(kind, first, 2, who="Dev" if kind == "action" else "")),
                up_to=10)
    out = _reconcile(prev, [_subj("s1", "Night porters", [0], _pt(kind, first, 2, who="Dev" if kind == "action" else ""),
                                  _pt(kind, again, 2, who="Dev" if kind == "action" else ""))])
    assert len(_by_id(out)["s1"].points) == 1


def test_word_forms_match_only_by_an_ending_not_any_added_letters():
    from app.pipeline import livemap

    assert livemap._same_stem("hire", "hired") and livemap._same_stem("fund", "funding")
    assert livemap._same_stem("fund", "funded") and livemap._same_stem("cover", "covered")
    assert not livemap._same_stem("car", "card"), "a d is an ending only after an e"
    assert not livemap._same_stem("bed", "beds2")
    assert not livemap._same_stem("staff", "start")
    # Two and three are two different counts, in words or digits.
    assert livemap._words("Hire two night porters") != livemap._words("Hire three night porters")
    assert livemap._words("Hire two night porters") == livemap._words("Hire 2 night porters")


# ---- Round 9 ------------------------------------------------------------------

_AGENCY_PREV = dict(
    s1=("Holiday cover", [0], [("decided", "Maria covers Dec 26", 3, "Maria"), ("open", "Who covers New Year's Eve?", 4, "")]),
    s2=("Agency nurse spend", [6], [("point", "Agency spend up 12% this quarter", 7, ""),
                                    ("decided", "Cap agency at 10 shifts a week", 9, "")]),
)
_PHARMACY_NEW = [_pt("point", "Drug costs up 8%", 13), _pt("decided", "Pharmacy budget approved for Q1", 15)]


def _agency_prev():
    return _map(*[
        _subj(sid, t, v, *[_pt(k, x, at, **({"who": w} if w else {})) for k, x, at, w in pts])
        for sid, (t, v, pts) in _AGENCY_PREV.items()
    ], up_to=10)


@pytest.mark.parametrize("pid,visits", [
    ("s3", [6]),  # a new id at the left-out subject's minute
    ("s3", [7]),  # a minute off it
    ("s3", [5]),  # a minute before it
    ("s2", [6]),  # its id reused, at its minute
    ("s2", [7]),  # its id reused, a minute off
])
def test_rule3_a_new_subject_dated_into_a_left_out_subjects_past_does_not_take_it_over(pid, visits):
    """Found by review (a regression): a new subject the model dated at, or a
    minute off, a subject it left out took that subject over — its title and
    plain point gone, its decision shown under the new title — because a past
    visit was read as history copied from the map. New speech, no return
    visit, nothing of the old subject's and not its title: a new subject."""
    holiday = _subj("s1", "Holiday cover", [0], _pt("decided", "Maria covers Dec 26", 3, who="Maria"),
                    _pt("open", "Who covers New Year's Eve?", 4))
    out = _reconcile(_agency_prev(), [holiday, _subj(pid, "Pharmacy budget review", visits, *_PHARMACY_NEW)])
    by_title = {s.title: s for s in out.subjects}
    assert set(by_title) == {"Holiday cover", "Agency nurse spend", "Pharmacy budget review"}
    assert [p.text for p in by_title["Agency nurse spend"].points] == [
        "Agency spend up 12% this quarter", "Cap agency at 10 shifts a week"]
    assert by_title["Agency nurse spend"].visits == [6]
    assert [p.text for p in by_title["Pharmacy budget review"].points] == [
        "Drug costs up 8%", "Pharmacy budget approved for Q1"]
    assert by_title["Pharmacy budget review"].visits[0] >= 10, "new speech lands at the mark (rule 4)"


def test_rule3_a_renamed_subject_that_came_back_still_keeps_its_old_minute():
    """The other side of the line: the old minute AND a new one, under a new
    title, is the old subject renamed and come back."""
    prev = _map(*[_subj(sid, t, v, _pt(*pt)) for sid, (t, v, pt) in _RENAME_PREV.items()], up_to=15)
    out = _reconcile(prev, [
        _subj("s1", "Holiday staffing", [0], _pt("decided", "Per-diem pool covers Dec 24 nights", 9)),
        _subj("s3", "PTO approval backlog", [11, 20], _pt("decided", "Approve PTO in order received", 21)),
    ], up_to=25)
    assert {s.id: s.title for s in out.subjects} == {"s1": "Holiday staffing", "s2": "PTO approval backlog"}


def test_rule3_a_rename_under_a_new_id_with_its_old_id_given_to_a_new_subject():
    """The model renamed s1 as s3 and gave s1 to a new subject: one subject
    each, the renamed one at its own minute with its decision."""
    out = _reconcile(_agency_prev(), [
        _subj("s3", "Christmas staffing cover", [0], _pt("decided", "Maria covers Dec 26", 3, who="Maria"),
              _pt("open", "Who covers New Year's Eve?", 4)),
        _subj("s1", "Pharmacy budget review", [12], *_PHARMACY_NEW),
        _subj("s2", "Agency nurse spend", [6], _pt("point", "Agency spend up 12% this quarter", 7),
              _pt("decided", "Cap agency at 10 shifts a week", 9)),
    ])
    by_title = {s.title: s for s in out.subjects}
    assert set(by_title) == {"Christmas staffing cover", "Agency nurse spend", "Pharmacy budget review"}
    assert by_title["Christmas staffing cover"].visits == [0]
    assert "Maria covers Dec 26" in [p.text for p in by_title["Christmas staffing cover"].points]


@pytest.mark.parametrize("old_text,other_text,gap", [
    ("Budget approved", "Budget approved", 2),
    ("Pharmacy budget approved", "Budget approved", 2),
    ("Hire two pharmacists", "Hire two radiographers", 0),
])
@pytest.mark.parametrize("how", ["forgot", "bare", "dropped"])
def test_rule1_another_subjects_own_point_is_not_a_decision_moved_there(old_text, other_text, gap, how):
    """Found by review: within two minutes, another subject's own
    long-standing point read as the decision having moved there, and the
    decision vanished from its subject however the model left it out."""
    prev = _map(_subj("s1", "Pharmacy", [3], _pt("decided", old_text, 4)),
                _subj("s2", "Radiology", [5], _pt("decided", other_text, 4 + gap)), up_to=10)
    radiology = _subj("s2", "Radiology", [5], _pt("decided", other_text, 4 + gap))
    pharmacy = {"forgot": [], "bare": [_subj("s1", "Pharmacy", [3])],
                "dropped": [_subj("s1", "Pharmacy", [3, 14], _pt("point", "Two locums start Monday", 15))]}[how]
    out = _reconcile(prev, [*pharmacy, radiology])
    assert old_text in [p.text for p in _by_id(out)["s1"].points]


def test_rule1_a_decision_that_did_move_still_leaves_its_old_subject():
    prev = _map(_subj("s1", "Pharmacy", [3], _pt("decided", "Budget approved", 4)),
                _subj("s2", "Radiology", [5]), up_to=10)
    out = _reconcile(prev, [_subj("s2", "Radiology", [5, 14], _pt("decided", "Budget approved", 4))])
    assert "Budget approved" not in [p.text for p in _by_id(out)["s1"].points]
    assert "Budget approved" in [p.text for p in _by_id(out)["s2"].points]


@pytest.mark.parametrize("old,new", [
    (("decided", "Approve overtime for weekdays", ""), ("decided", "Approve overtime for weekends", "")),
    (("decided", "Tom covers night shifts", ""), ("decided", "Maria covers night shifts", "")),
    (("decided", "Book agency nurses for ICU", ""), ("decided", "Book agency nurses for ED", "")),
    (("action", "Book the agency nurses", "Dev"), ("action", "Book the agency nurses", "Priya")),
    (("decided", "Hire two more night porters", ""), ("decided", "Hire two more day porters", "")),
    (("decided", "Pharmacy gets two new pharmacists", ""), ("decided", "Radiology gets two new pharmacists", "")),
    (("decided", "Approve overtime for weekdays", ""), ("decided", "Do not approve overtime for weekends", "")),
    # Found by review: a day AND a time changed read as one list moved, and
    # Monday's list left the TV.
    (("decided", "Theatre list starts 8am Mondays", ""), ("decided", "Theatre list starts 9am Fridays", "")),
    (("decided", "Ward 7 closes 4 beds in January", ""), ("decided", "Ward 7 closes 2 beds in March", "")),
])
@pytest.mark.parametrize("copied", [True, False])
def test_rule5_two_decisions_by_rule_6_survive_whether_or_not_the_model_copied_the_first(old, new, copied):
    """Found by review: rule 5 let any later point sharing most of a dropped
    decision's words retire it, so whether "on weekdays" survived beside "on
    weekends" depended on whether the model copied it. Rule 6 calls them two
    either way, and so does rule 5 now."""
    def point(kind, text, who, at):
        return _pt(kind, text, at, **({"who": who} if who else {}))
    prev = _map(_subj("s1", "Staffing", [0], point(*old, 3)), up_to=20)
    points = ([point(*old, 3)] if copied else []) + [point(*new, 23)]
    out = _reconcile(prev, [_subj("s1", "Staffing", [0, 22], *points)], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == [old[1], new[1]]


@pytest.mark.parametrize("old,new", [
    ("Tom covers the Dec 25 night", "Tom will not cover Dec 25; Ana will"),
    ("Approve overtime for weekends", "Do not approve overtime for weekends"),
    ("Pharmacy budget approved for Q1", "Pharmacy budget approved for Q1"),
])
def test_rule5_a_dropped_decision_overturned_or_restated_gives_way(old, new):
    prev = _map(_subj("s1", "Staffing", [0], _pt("decided", old, 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Staffing", [0, 22], _pt("decided", new, 23))], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == [new]


@pytest.mark.parametrize("a,b", [
    ("Pharmacy gets two new pharmacists", "Radiology gets two new pharmacists"),
    ("Surgery books two surgeons", "Oncology books two surgeons"),
    ("Radiography adds a radiographer", "Cardiology adds a radiographer"),
])
def test_rule6_a_department_and_its_staff_are_two_words(a, b):
    """Found by review: "pharmacy" matched "pharmacists" by their shared stem,
    so a decision about another department's pharmacists folded into this
    one's."""
    from app.pipeline import livemap

    assert not livemap._same_point(a, b, exacting=True)
    assert livemap._same_stem("approve", "approved") and livemap._same_stem("pharmacist", "pharmacists")


@pytest.mark.parametrize("points", [[], [_pt("decided", "Nursing budget approved for Q1", 4)]])
def test_rule4_a_misdated_new_subject_with_a_like_title_lands_at_the_mark(points):
    """Found by review: "Nursing budget review" dated in the past was dropped
    as a copy of "Pharmacy budget review", with its decision. The copy check
    holds titles strictly, as rule 2 does."""
    prev = _map(_subj("s1", "Pharmacy budget review", [3], _pt("decided", "Pharmacy budget approved for Q1", 4)),
                _subj("s2", "Beds", [7]))
    out = _reconcile(prev, [
        _subj("s1", "Pharmacy budget review", [3], _pt("decided", "Pharmacy budget approved for Q1", 4)),
        _subj("s2", "Beds", [7]),
        _subj("s3", "Nursing budget review", [4], *points),
    ])
    nursing = [s for s in out.subjects if s.title == "Nursing budget review"]
    assert len(nursing) == 1 and nursing[0].visits == [10]
    assert [p.text for p in nursing[0].points] == [p["text"] for p in points]


def test_rule4_a_copy_of_an_old_subject_dated_in_the_past_is_still_dropped():
    prev = _map(_subj("s1", "Holiday coverage", [3], _pt("decided", "Per-diem covers Dec 24", 4)),
                _subj("s2", "Beds", [7]))
    out = _reconcile(prev, [
        _subj("s1", "Holiday coverage", [3], _pt("decided", "Per-diem covers Dec 24", 4)),
        _subj("s2", "Beds", [7]),
        _subj("s3", "Holiday coverage plan", [4], _pt("decided", "Per-diem covers Dec 24", 4)),
    ])
    assert sorted(s.title for s in out.subjects) == ["Beds", "Holiday coverage"]


def test_rule2_a_reused_id_with_only_a_new_visit_and_another_title_is_a_new_subject():
    """A return visit is news as much as a point: under a title that is not
    the old one's held strictly, a reused id is a new subject (R2j)."""
    prev = _map(_subj("s1", "Contract labor costs", [4], _pt("point", "Agency spend up 12%", 5)),
                _subj("s2", "Beds", [7]))
    out = _reconcile(prev, [_subj("s1", "Agency and contract labor", [15]), _subj("s2", "Beds", [7])])
    assert {s.title for s in out.subjects} == {"Contract labor costs", "Beds", "Agency and contract labor"}


def test_rule3_a_new_id_with_the_left_out_subjects_title_mostly_is_that_subject():
    """Its point and visits left out, the title is all there is: "Vacation
    request backlog" at the same minute is "Vacation requests" (R3b)."""
    prev = _map(_subj("s1", "Holiday staffing", [0]),
                _subj("s2", "Vacation requests", [9], _pt("point", "14 requests pending", 9)), up_to=10)
    out = _reconcile(prev, [_subj("s1", "Holiday staffing", [0]), _subj("s3", "Vacation request backlog", [9])])
    assert {s.id: s.title for s in out.subjects} == {"s1": "Holiday staffing", "s2": "Vacation request backlog"}
    assert [p.text for p in _by_id(out)["s2"].points] == ["14 requests pending"]


def test_rule5_a_subject_come_back_through_a_point_alone_may_have_answered_its_question():
    """A new point since the mark is the subject come up again, as a new visit
    is: the question and plain point the model left out may be answered or
    superseded, and go (R5k)."""
    prev = _map(_subj("s1", "Bed flow", [2], _pt("open", "Do we need weekend discharges?", 3),
                      _pt("point", "12 waiting for beds", 4)), _subj("s2", "Parking", [7]))
    out = _reconcile(prev, [_subj("s1", "Bed flow", [2], _pt("decided", "Open the discharge lounge at 9am", 15)),
                            _subj("s2", "Parking", [7])])
    assert [p.text for p in _by_id(out)["s1"].points] == ["Open the discharge lounge at 9am"]


def test_rule6_numbers_that_differ_keep_two_decisions_even_when_one_says_all_the_other_does():
    """"Maria covers Dec 26" and "... Dec 26 and Dec 27" are two (R6a)."""
    prev = _map(_subj("s1", "Holiday cover", [0], _pt("decided", "Maria covers Dec 26", 2, who="Maria")))
    out = _reconcile(prev, [_subj("s1", "Holiday cover", [0, 14],
                                  _pt("decided", "Maria covers Dec 26", 2, who="Maria"),
                                  _pt("decided", "Maria covers Dec 26 and Dec 27", 15, who="Maria"))])
    assert [p.text for p in _by_id(out)["s1"].points] == ["Maria covers Dec 26", "Maria covers Dec 26 and Dec 27"]


def test_rule8_subjects_come_out_in_the_order_they_were_first_raised():
    """The TV reads top to bottom as the meeting went, whatever the ids (R8l)."""
    prev = _map(_subj("s2", "Beds", [0]), _subj("s1", "Parking", [5]))
    out = _reconcile(prev, [_subj("s2", "Beds", [0]), _subj("s1", "Parking", [5])])
    assert [s.id for s in out.subjects] == ["s2", "s1"]


@pytest.mark.parametrize("new_at,kept", [(3, ["Tom takes the Dec 25 night shift"]),
                                         (23, ["Tom covers the Dec 25 night", "Tom takes the Dec 25 night shift"])])
def test_rule5_a_copy_reworded_at_its_own_minute_is_the_same_decision(new_at, kept):
    """A small model rewords what it copies forward: "Tom covers the Dec 25
    night" back as "Tom takes the Dec 25 night shift", still at minute 3, is
    the one decision. Said twenty minutes later it is new speech, and two."""
    prev = _map(_subj("s1", "Holiday", [0], _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday", [0, 22],
                                  _pt("decided", "Tom takes the Dec 25 night shift", new_at, who="Tom"))], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == kept


# ---- Round 9: another one is not a revision; copies slip; things called off --

@pytest.mark.parametrize("kind,old,new,who", [
    ("action", "Dev audits 3 wards by Friday", "Dev audits 2 more wards by Monday", "Dev"),
    ("decided", "Flu clinic opens Tuesday", "Second flu clinic opens Thursday", ""),
    ("decided", "Open 4 step-down beds in January", "Open 6 more step-down beds in March", ""),
    ("decided", "Hire 2 night porters", "Hire 2 more night porters next quarter", ""),
    ("decided", "Ward 4B gets 2 extra nurses", "Ward 4B gets 1 extra nurse on nights", ""),
    ("decided", "Overtime capped at 10 hours a week", "Overtime capped at 12 hours a week for ICU", ""),
])
@pytest.mark.parametrize("kept", [True, False], ids=["model-kept-both", "model-forgot-the-first"])
def test_rule5_another_one_is_not_the_first_revised(kind, old, new, who, kept):
    """Found by review: read as a revision of the first, a second, true
    decision deleted it from the TV ("history on the TV is history"). "More",
    "second", or a qualifier the first lacks ("for ICU", "on nights"), said
    without "moved", "instead" or "now", is another one."""
    prev = _map(_subj("s1", "Topic", [5], _pt(kind, old, 8, who=who)), up_to=20)
    pts = ([_pt(kind, old, 8, who=who)] if kept else []) + [_pt(kind, new, 26, who=who)]
    out = _reconcile(prev, [_subj("s1", "Topic", [5, 25], *pts)], up_to=30)
    assert [p.text for p in _by_id(out)["s1"].points] == [old, new]


@pytest.mark.parametrize("kind,old,new,who", [
    ("action", "Omar reviews the CT backlog weekly", "Omar to review the CT backlog every week", "Omar"),
    ("action", "Priya drafts the escalation policy", "Priya to write the escalation policy", "Priya"),
    ("decided", "Maria covers Dec 26", "Maria takes the Dec 26 shift", "Maria"),
    ("decided", "Ward 4B gets 2 extra nurses", "2 more nurses for Ward 4B", ""),
])
@pytest.mark.parametrize("slip", [-2, -1, 0, 1])
def test_rule5_the_models_copy_dated_a_minute_early_is_still_its_copy(kind, old, new, who, slip):
    """Found by review: a reworded copy dated a minute before the original was
    read as said BEFORE it, so the original came back beside it and the
    duplicate pushed a real point off the subject."""
    prev = _map(_subj("s1", "Topic", [30], _pt(kind, old, 36, who=who)), up_to=40)
    out = _reconcile(prev, [_subj("s1", "Topic", [30], _pt(kind, new, 36 + slip, who=who))], up_to=50)
    assert [p.text for p in _by_id(out)["s1"].points] == [new]


def test_rule5_a_minute_early_is_a_copy_never_an_older_decision_undoing_a_later_one():
    """The slip is for copies only: "Approve overtime" brought back a minute
    before the "not" that overturned it does not overturn the overturn."""
    prev = _map(_subj("s1", "Overtime", [30], _pt("decided", "Do not approve weekend overtime", 36)), up_to=40)
    out = _reconcile(prev, [_subj("s1", "Overtime", [30], _pt("decided", "Approve weekend overtime", 35))], up_to=50)
    texts = [p.text for p in _by_id(out)["s1"].points]
    assert "Do not approve weekend overtime" in texts


@pytest.mark.parametrize("kind,new", [
    ("point", "Night porter hiring on hold"),
    ("point", "Night porter hires paused"),
    ("point", "Porter hiring postponed to April"),
    ("point", "Night porter hiring on hold until April"),
    ("decided", "Night porter hiring cancelled"),
    ("decided", "Night porter hiring on hold"),
    # Found by review (round 10): "called off" left "off" behind as a word of
    # the decision's, so it never matched, whichever way the model kept it.
    ("point", "Night porter hiring called off"),
    ("decided", "Night porter hiring called off"),
    ("open", "Do we still need night porters?"),
    ("action", "Revisit night porter hiring in January"),
])
@pytest.mark.parametrize("kept", [True, False], ids=["model-kept-both", "model-dropped-it"])
def test_rule5_a_decision_called_off_in_other_words_is_no_longer_decided(kind, new, kept):
    """Found by review: only a withdrawal that repeated the figure ("Hiring 2
    night porters on hold") was recognised, and only as a point. Kept beside
    it, the TV still said "Decided: Hire 2 night porters"; and the subject's
    3-point cap then pushed the hold itself off."""
    old = "Hire 2 night porters"
    prev = _map(_subj("s1", "Night porters", [24], _pt("decided", old, 27),
                      _pt("action", "HR posts porter job ads", 29, who="HR")), up_to=40)
    pts = ([_pt("decided", old, 27)] if kept else []) + [
        _pt("action", "HR posts porter job ads", 29, who="HR"), _pt(kind, new, 47)]
    out = _reconcile(prev, [_subj("s1", "Night porters", [24, 46], *pts)], up_to=50)
    texts = [p.text for p in _by_id(out)["s1"].points]
    assert old not in texts and new in texts


@pytest.mark.parametrize("new", [
    "December leave freeze on hold",
    "December leave freeze cancelled",
    "Leave freeze lifted",
])
def test_rule5_frozen_and_freeze_are_one_freeze(new):
    prev = _map(_subj("s1", "Leave freeze", [38], _pt("decided", "Annual leave frozen for December", 40)), up_to=45)
    out = _reconcile(prev, [_subj("s1", "Leave freeze", [38, 50], _pt("decided", new, 52))], up_to=55)
    assert [p.text for p in _by_id(out)["s1"].points] == [new]


@pytest.mark.parametrize("new", [
    "Day porter hiring on hold",        # another hire
    "2 day porters on hold",            # another figure's worth
])
def test_rule5_something_else_called_off_leaves_the_decision(new):
    old = "Hire 2 night porters"
    prev = _map(_subj("s1", "Porters", [24], _pt("decided", old, 27)), up_to=40)
    out = _reconcile(prev, [_subj("s1", "Porters", [24, 46], _pt("decided", old, 27), _pt("point", new, 47))],
                     up_to=50)
    assert [p.text for p in _by_id(out)["s1"].points] == [old, new]


def test_the_map_prompt_asks_for_a_changed_decision_to_be_replaced():
    from app.pipeline import livemap

    assert "a decision once changed or called off" in livemap.MAP_SYSTEM_PROMPT


# ---- Round 10: a move is not a rename; other shifts; overturns either way ----

_HOLIDAY3 = _subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers the Dec 25 night", 2, who="Tom"),
                  _pt("decided", "Maria covers Dec 26", 3, who="Maria"), _pt("open", "Who covers New Year's Eve?", 4))
_AGENCY = _subj("s2", "Agency nurse spend", [6], _pt("decided", "Cap agency at 10 shifts a week", 9))
_PORTERS = _pt("decided", "Hire two more night porters", 18)


@pytest.mark.parametrize("visits,porters,moved", [
    ([17], _PORTERS, _pt("decided", "Tom covers the Dec 25 night", 2, who="Tom")),
    ([17], _PORTERS, _pt("decided", "Tom takes the Dec 25 night shift", 2, who="Tom")),
    ([], _PORTERS, _pt("decided", "Tom covers the Dec 25 night", 2, who="Tom")),
    ([10], _pt("decided", "Hire two more night porters", 24), _pt("decided", "Tom covers the Dec 25 night", 2, who="Tom")),
    ([17], _PORTERS, _pt("open", "Who covers New Year's Eve?", 4)),
], ids=["moved", "moved-reworded", "visits-left-out", "minute-in-the-past", "question-moved"])
def test_rule3_one_point_moved_into_a_new_subject_is_a_move_not_a_rename(visits, porters, moved):
    """Found by review: with Holiday cover forgotten, a NEW "Night porter
    hiring" holding one of its three points was read as Holiday cover renamed.
    Its title went, and its other decisions showed under the porters. A rename
    carries most of its subject's history; one point is a move (rule 1)."""
    prev = _map(_HOLIDAY3, _AGENCY, up_to=15)
    out = _reconcile(prev, [_AGENCY, _subj("s3", "Night porter hiring", visits, porters, moved)], up_to=25)
    titles = {s.title: s for s in out.subjects}
    assert set(titles) == {"Holiday cover", "Agency nurse spend", "Night porter hiring"}
    assert moved["text"] in [p.text for p in titles["Night porter hiring"].points]
    shown = [p.text for s in out.subjects for p in s.points]
    assert len(shown) == len(set(shown)) == 5


def test_rule3_a_new_subjects_own_alike_point_is_not_the_old_one_copied():
    """Found by review: Pharmacy at 12, forgotten; Radiology starts two minutes
    later with "Radiology budget approved for Q1", said after the mark. It is
    Radiology's own decision, not Pharmacy's "Budget approved for Q1" copied:
    read as a rename, Pharmacy and its decision were gone."""
    prev = _map(_subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers Dec 24", 2)),
                _subj("s2", "Pharmacy budget", [12], _pt("decided", "Budget approved for Q1", 13)), up_to=14)
    out = _reconcile(prev, [_subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers Dec 24", 2)),
                            _subj("s3", "Radiology budget", [14], _pt("decided", "Radiology budget approved for Q1", 15))],
                     up_to=25)
    assert sorted((s.title, [p.text for p in s.points]) for s in out.subjects) == [
        ("Holiday cover", ["Tom covers Dec 24"]),
        ("Pharmacy budget", ["Budget approved for Q1"]),
        ("Radiology budget", ["Radiology budget approved for Q1"]),
    ]


def test_rule3_a_rename_that_kept_its_minute_and_points_is_still_found():
    """The copied point dated to the old point's own minute, which is the
    previous mark: still a copy, so "New badge system" is "Badge access"."""
    prev = _map(_subj("s7", "Badge access", [43], _pt("decided", "Badge go-live set for Jan 12", 45)), up_to=45)
    out = _reconcile(prev, [_subj("s10", "New badge system", [44], _pt("decided", "Badge go-live set for Jan 12", 45)),
                            _subj("s9", "Parking", [52], _pt("decided", "Staff parking moves to Lot C", 54))], up_to=55)
    assert sorted(s.title for s in out.subjects) == ["New badge system", "Parking"]


@pytest.mark.parametrize("old,ow,new,nw", [
    ("Tom covers the Dec 25 night", "Tom", "Tom will not cover the Dec 25 day shift", "Tom"),
    ("Tom covers the Dec 25 night", "", "Tom will not cover the Dec 25 day shift", ""),
    ("Tom covers the Dec 25 night", "Tom", "Tom will not cover the Dec 25 day shift", ""),
    ("Approve weekday overtime for night nurses", "", "Do not approve weekend overtime for night nurses", ""),
    ("Maria covers the Dec 26 day shift", "Maria", "Maria will not cover the Dec 26 night shift", "Maria"),
    ("Tom covers the Dec 25 night", "Tom", "Maria will not swap with Tom on Dec 25", "Maria"),
    ("Tom covers Dec 25", "Tom", "Ana won't cover Dec 25 either, Tom stays", "Ana"),
    ("Tom covers the Dec 25 night", "Tom", "Ana covers the Dec 25 day shift, not Tom", "Ana"),
])
@pytest.mark.parametrize("copied", [True, False], ids=["model-kept-it", "model-dropped-it"])
def test_rule5_another_shift_or_someone_elses_no_leaves_the_decision(old, ow, new, nw, copied):
    """Found by review: ARCH rule 5's own example, "Tom will not cover the
    Dec 25 DAY shift", retired "Tom covers the Dec 25 NIGHT", and so did a
    refused swap, or the day shift handed to Ana "not Tom". Another shift or
    part of the week is another decision; a hand-on must point away from the
    old owner, for the same thing."""
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", old, 3, who=ow)), up_to=20)
    pts = ([_pt("decided", old, 3, who=ow)] if copied else []) + [_pt("decided", new, 23, who=nw)]
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22], *pts)], up_to=30)
    assert [p.text for p in out.subjects[0].points] == [old, new]


@pytest.mark.parametrize("old,new", [
    (("decided", "Tom covers the Dec 25 night", "Tom"), ("decided", "Tom will not cover Dec 25; Ana will", "Tom")),
    (("decided", "Tom covers the Dec 25 night", "Tom"), ("decided", "Tom no longer covers Dec 25", "Tom")),
    (("decided", "Tom covers the Dec 25 night", "Tom"), ("decided", "Tom will not cover the Dec 25 night", "Tom")),
    (("decided", "Approve overtime for weekday shifts", ""), ("decided", "Do not approve weekday overtime", "")),
    (("decided", "Approve overtime for weekdays", ""), ("decided", "Overtime for weekdays not approved after all", "")),
    (("action", "Book agency nurses for nights", "Dev"), ("action", "Will not book agency nurses", "Dev")),
])
@pytest.mark.parametrize("copied", [True, False], ids=["model-kept-it", "model-dropped-it"])
def test_rule5_an_overturn_retires_its_decision_whether_or_not_the_model_copied_it(old, new, copied):
    """Found by review: copied forward beside its overturn, "Tom covers the
    Dec 25 night" stayed on the TV next to "Tom will not cover Dec 25; Ana
    will"; dropped, it went. What the TV shows must not hang on the copy."""
    prev = _map(_subj("s1", "Holiday cover", [2], _pt(old[0], old[1], 3, who=old[2])), up_to=10)
    pts = ([_pt(old[0], old[1], 3, who=old[2])] if copied else []) + [_pt(new[0], new[1], 13, who=new[2])]
    out = _reconcile(prev, [_subj("s1", "Holiday cover", [2, 12], *pts)], up_to=20)
    assert [p.text for p in out.subjects[0].points] == [new[1]]


@pytest.mark.parametrize("reworded", ["Dev takes New Year's Eve", "Dev takes the Dec 31 shift"])
def test_rule5_a_holiday_named_or_dated_is_one_decision_copied(reworded):
    """Found by review: "Dev covers Dec 31" copied forward as "Dev takes New
    Year's Eve", same minute, same who, showed twice: the copy check compared
    labels before spelling the holiday as its date."""
    prev = _map(_subj("s1", "Holiday cover", [0, 28], _pt("decided", "Maria covers Dec 26", 3, who="Maria"),
                      _pt("decided", "Dev covers Dec 31", 29, who="Dev")), up_to=45)
    out = _reconcile(prev, [_subj("s1", "Holiday cover", [0, 28], _pt("decided", "Maria covers Dec 26", 3, who="Maria"),
                                  _pt("decided", reworded, 29, who="Dev"))], up_to=55)
    assert [p.text for p in out.subjects[0].points] == ["Maria covers Dec 26", reworded]


@pytest.mark.parametrize("new,two", [("Extra triage nurse for the ED", False),
                                     ("Add another triage nurse in the ED", True)])
def test_rule6_add_and_extra_say_it_once_another_says_it_again(new, two):
    """"Add a triage nurse" copied as "Extra triage nurse" is one decision;
    "Add ANOTHER triage nurse" is a second."""
    prev = _map(_subj("s1", "ED waits", [80], _pt("decided", "Add a triage nurse in the ED", 82)), up_to=90)
    out = _reconcile(prev, [_subj("s1", "ED waits", [80, 94], _pt("decided", new, 95 if two else 82))], up_to=100)
    texts = [p.text for p in out.subjects[0].points]
    assert texts == (["Add a triage nurse in the ED", new] if two else [new])


@pytest.mark.parametrize("tom_first", [True, False], ids=["copy-listed-first", "hand-on-listed-first"])
def test_rule6_a_hand_on_tied_with_a_copy_at_its_minute_keeps_both(tom_first):
    """Found by review: the model copied Tom's decision forward re-dated to
    the minute of "Ana covers the Dec 25 night instead of Tom". Which came
    last was then decided by the order the two were listed in, and Ana's
    decision was lost when Tom's came first. Tied, both stay (as rule 5's
    same-minute case does)."""
    prev = _map(_subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")), up_to=20)
    tom = _pt("decided", "Tom covers the Dec 25 night", 23, who="Tom")
    ana = _pt("decided", "Ana covers the Dec 25 night instead of Tom", 23, who="Ana")
    out = _reconcile(prev, [_subj("s1", "Holiday cover", [0, 22], *([tom, ana] if tom_first else [ana, tom]))], up_to=30)
    assert sorted(p.text for p in out.subjects[0].points) == [
        "Ana covers the Dec 25 night instead of Tom", "Tom covers the Dec 25 night"]


def test_rule1_a_decision_moved_where_the_same_words_already_were_is_not_lost():
    """Found by review: Pharmacy's "Budget approved" (at 4) moved into
    Radiology, which had its own "Budget approved" since 30, with Pharmacy
    forgotten. Counted as moved, it left Pharmacy and folded into Radiology's
    (rule 6): two decisions, one per budget, showed as one."""
    prev = _map(_subj("s1", "Pharmacy budget", [0], _pt("decided", "Budget approved", 4)),
                _subj("s2", "Radiology budget", [28], _pt("decided", "Budget approved", 30)), up_to=35)
    out = _reconcile(prev, [_subj("s2", "Radiology budget", [28, 0], _pt("decided", "Budget approved", 30),
                                  _pt("decided", "Budget approved", 4))], up_to=45)
    assert sorted((s.title, [(p.text, p.at) for p in s.points]) for s in out.subjects) == [
        ("Pharmacy budget", [("Budget approved", 4)]),
        ("Radiology budget", [("Budget approved", 30)]),
    ]


def test_rule5_an_older_overturn_dragged_back_does_not_undo_a_later_reinstatement():
    """Pins the guard in _replaces that a change said BEFORE a decision never
    stands in for it: Tom's cover was taken back at 30 and reinstated at 50;
    the model's rebuild brought back the overturn and dropped the
    reinstatement."""
    prev = _map(_subj("s1", "Holiday coverage", [0, 28, 48], _pt("decided", "Tom covers Dec 25", 50, who="Tom")), up_to=55)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 28, 48],
                                  _pt("decided", "Tom will not cover Dec 25", 30, who="Tom"))], up_to=65)
    assert [p.text for p in out.subjects[0].points] == ["Tom covers Dec 25"]


def test_rule4_a_misdated_follow_up_with_a_decision_of_its_own_is_a_new_subject():
    """Pins rule 4's check that a past-dated subject saying something its
    look-alike never did is new speech with the minute wrong: "Pharmacy budget
    review follow-up" dated into the past, with "Two pharmacists hired",
    stays as a subject of its own, at the mark."""
    prev = _map(_subj("s1", "Pharmacy budget review", [3], _pt("decided", "Pharmacy budget approved", 4)),
                _subj("s2", "Beds", [7]), up_to=10)
    out = _reconcile(prev, [_subj("s1", "Pharmacy budget review", [3], _pt("decided", "Pharmacy budget approved", 4)),
                            _subj("s2", "Beds", [7]),
                            _subj("s3", "Pharmacy budget review follow-up", [4], _pt("decided", "Two pharmacists hired", 4))],
                     up_to=20)
    by_title = {s.title: s for s in out.subjects}
    assert [p.text for p in by_title["Pharmacy budget review follow-up"].points] == ["Two pharmacists hired"]
    assert [p.text for p in by_title["Pharmacy budget review"].points] == ["Pharmacy budget approved"]


def test_rule3_a_rename_that_changed_a_point_still_carries_its_history():
    """A rename under a new id, its old minute left out, one point copied and
    the other changed since ("by Friday" now "by Monday"): it carries its
    subject's history, and is that subject, not a second one beside it."""
    prev = _map(_subj("s2", "Leave requests", [8], _pt("point", "14 vacation requests still pending", 10),
                      _pt("action", "Managers clear backlog by Friday", 13, who="Managers")), up_to=60)
    out = _reconcile(prev, [_subj("s9", "Vacation requests", [61],
                                  _pt("point", "14 vacation requests still pending", 9),
                                  _pt("action", "Managers clear backlog by Monday", 63, who="Managers"))], up_to=71)
    assert [s.title for s in out.subjects] == ["Vacation requests"]


def test_rule3_a_rename_whose_copied_point_slipped_a_minute_is_still_a_rename():
    """Same minute, new title and id, its point copied a minute early (as
    copies are): the subject renamed, not a new one beside its old self."""
    prev = _map(_subj("s5", "Agency nurse spend", [36], _pt("point", "Agency spend up 12%", 38)), up_to=38)
    out = _reconcile(prev, [_subj("s6", "Contract labor costs", [36], _pt("point", "Agency spend up 12%", 37),
                                  _pt("decided", "No agency nurses in ICU", 41))], up_to=49)
    assert [s.title for s in out.subjects] == ["Contract labor costs"]


@pytest.mark.parametrize("old,new", [
    ("Second radiologist on evenings", "Add a second evening radiologist"),
    ("Second radiologist on evenings", "A second evening radiologist added"),
])
def test_rule6_one_decision_worded_with_different_another_words_is_one(old, new):
    """"Add a second evening radiologist" beside "Second radiologist on
    evenings", same minute: one decision, as the simulator's model words it."""
    prev = _map(_subj("s5", "Radiology turnaround", [31], _pt("decided", old, 35)), up_to=60)
    out = _reconcile(prev, [_subj("s5", "Radiology turnaround", [32], _pt("decided", new, 35),
                                  _pt("decided", old, 35))], up_to=71)
    assert len(out.subjects[0].points) == 1


def test_rule3_a_rename_with_nothing_new_in_it_needs_only_one_copied_point():
    """Its visits left out, renamed, one of its two points copied and nothing
    said since: with nothing new in it, it cannot be a new subject, so it is
    the old one renamed (the decision it dropped comes back, rule 1)."""
    prev = _map(_subj("s7", "Linen shortage", [45], _pt("point", "Linen deliveries short 3 days a week", 47),
                      _pt("decided", "Switch linen supplier in January", 49)), up_to=71)
    out = _reconcile(prev, [_subj("s11", "Linen supply", [], _pt("point", "Linen deliveries short 3 days a week", 47))],
                     up_to=82)
    assert [(s.title, [p.text for p in s.points]) for s in out.subjects] == [
        ("Linen supply", ["Linen deliveries short 3 days a week", "Switch linen supplier in January"])]


@pytest.mark.parametrize("copy", [
    "No more than 6 float nurses per shift",
    "Float pool: not more than 6 nurses per shift",
])
@pytest.mark.parametrize("slip", [0, 1])
def test_rule5_a_cap_copied_as_no_more_than_is_one_decision(copy, slip):
    """Found by review (round 10): "no more than" was read as a "not", so the
    model's reworded copy of a cap was kept beside it, taking one of the
    subject's three places."""
    old = "Float pool capped at 6 nurses per shift"
    prev = _map(_subj("s1", "Float pool", [10], _pt("decided", old, 12)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Float pool", [10], _pt("decided", copy, 12 + slip))], up_to=30)
    assert len(_by_id(out)["s1"].points) == 1


def test_rule5_a_bound_is_not_an_overturn_but_a_not_still_is():
    from app.pipeline.livemap import _negated

    assert not _negated("No more than 6 float nurses per shift")
    assert not _negated("Discharge letters out no later than noon")
    assert _negated("No float nurses on nights")
    assert _negated("Do not approve weekend overtime")


# ---- Round 10 (facts): another thing in its place; copies; months; exact visits

@pytest.mark.parametrize("old,ow,new", [
    ("Tom covers the Dec 25 night", "", "Maria will not cover the Dec 25 night"),
    ("Tom covers the Dec 25 night", "Tom", "Maria will not cover the Dec 25 night"),
    ("Pharmacy budget approved for Q1", "", "Radiology budget not approved for Q1"),
    ("Renew catering contract for one year", "", "Do not renew cleaning contract for one year"),
    ("Approve overtime for night nurses", "", "Do not approve overtime for night porters"),
    ("Book agency nurses for ICU nights", "", "Do not book agency porters for ICU nights"),
    ("Hire two pharmacy technicians", "", "Do not hire two radiology technicians"),
    ("Open the discharge lounge at 9am", "", "Do not open the staff lounge at 9am"),
    # Found by review (round 11, Q1): a capital mid-sentence was read as a
    # new owner named for it, so these were still retired. Departments,
    # staff banks, suppliers and named rooms are written with capitals.
    ("Approve the pharmacy budget for Q1", "", "Do not approve the Radiology budget for Q1"),
    ("Book agency nurses for ICU nights", "", "Do not book Bank nurses for ICU nights"),
    ("Renew the catering contract for one year", "", "Do not renew the Sodexo contract for one year"),
    ("Hire two pharmacy technicians", "", "Do not hire two Radiology technicians"),
    ("Open the discharge lounge at 9am", "", "Do not open the Maple lounge at 9am"),
    ("Approve overtime for night nurses", "", "Do not approve overtime for Theatres nurses"),
    ("Approve overtime for night nurses", "", "Do not approve overtime for night Porters"),
    # Found by review (round 12, R1): lined up word by word, another thing
    # said in another place in the sentence was not "in place" of anything.
    ("Pharmacy budget approved for Q1", "", "Budget for Radiology not approved for Q1"),
    ("Pharmacy budget approved for Q1", "", "Budget for radiology not approved for Q1"),
    ("Hire two pharmacy technicians", "", "Radiology will not hire two technicians"),
    ("Pharmacy hires two technicians", "", "Do not hire two radiology technicians"),
    ("Renew the catering contract for one year", "", "Contract for cleaning not renewed for one year"),
    ("Book agency nurses for ICU nights", "", "ICU nights not booked with Bank nurses"),
    ("Open the discharge lounge at 9am", "", "Lounge on Maple ward not opening at 9am"),
    ("Approve leave for December", "", "No leave for January"),
])
@pytest.mark.parametrize("copied", [True, False], ids=["model-kept-it", "model-dropped-it"])
def test_rule5_a_no_for_another_thing_in_its_place_leaves_the_decision(old, ow, new, copied):
    """Found by review (round 10): rule 5 let an overturn leave out one word
    of four, so "Radiology budget not approved" retired "Pharmacy budget
    approved" — and, once overturns also acted on the keep path, even when
    the model kept it. Decisions seldom carry a who, so the word is all that
    tells them apart; rule 6 calls them two, and so does rule 5 now."""
    prev = _map(_subj("s1", "Planning", [0], _pt("decided", old, 3, **({"who": ow} if ow else {}))), up_to=20)
    pts = ([_pt("decided", old, 3, **({"who": ow} if ow else {}))] if copied else []) + [_pt("decided", new, 23)]
    out = _reconcile(prev, [_subj("s1", "Planning", [0, 22], *pts)], up_to=30)
    assert [p.text for p in out.subjects[0].points] == [old, new]


@pytest.mark.parametrize("old,who,copy,shown", [
    ("Tom no longer covers Dec 25", "Tom", "Tom will not cover Dec 25", "copy"),
    ("Tom will not cover Dec 25", "Tom", "Tom no longer covers Dec 25", "copy"),
    ("Add a triage nurse in the ED", "", "Triage nurse for the ED approved", "old"),
    ("Add a triage nurse in the ED", "", "ED gets a triage nurse", "old"),
    ("Add two night nurses to Ward 4B", "", "Two night nurses for Ward 4B", "old"),
    ("Hire two more night porters", "", "Two night porters to be hired", "old"),
    ("Hire 2 night porters", "", "Two night porters to be hired", "copy"),
    ("Visitor restrictions lifted on Ward 4B", "", "Ward 4B visitor restrictions end", "copy"),
    ("Night porter hiring paused", "", "Night porter hiring on hold", "copy"),
])
def test_rule5_the_models_copy_at_its_own_minute_shows_once(old, who, copy, shown):
    """Found by review (round 10): a copy at the decision's own minute had to
    match its quantity words ("add", "more") and its "no longer", so ordinary
    rewordings showed twice and, in a full subject, pushed a real decision
    off the TV. A copy that names an earlier one ("another") or adds an "on
    hold" is still not a copy.

    Changed by review (round 11): a copy that drops "more" or "add" shows
    once in the OLD words, not its own. In its own, the meeting's "Hire
    three more night porters" later was "another one" beside it (_adds_to)
    and never revised it (see the next test)."""
    kw = {"who": who} if who else {}
    prev = _map(_subj("s1", "Staffing", [0], _pt("decided", "Maria covers Dec 26", 1, who="Maria"),
                      _pt("decided", old, 3, **kw), _pt("decided", "Staff parking moves to Lot C", 5)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Staffing", [0], _pt("decided", "Maria covers Dec 26", 1, who="Maria"),
                                  _pt("decided", copy, 3, **kw), _pt("decided", "Staff parking moves to Lot C", 5))],
                     up_to=30)
    middle = old if shown == "old" else copy
    assert [p.text for p in out.subjects[0].points] == ["Maria covers Dec 26", middle, "Staff parking moves to Lot C"]


@pytest.mark.parametrize("orig,copy,revised", [
    ("Hire two more night porters", "Two night porters to be hired", "Hire three more night porters"),
    ("Add two night nurses to Ward 4B", "Two night nurses for Ward 4B", "Add three night nurses to Ward 4B"),
    ("Hire 2 night porters", "Two night porters to be hired", "Hire 3 night porters"),
])
@pytest.mark.parametrize("kept", [True, False], ids=["model-kept-it", "model-dropped-it"])
def test_rule5_a_copy_that_dropped_more_can_still_be_revised(orig, copy, revised, kept):
    """Found by review (round 11, Q5): "Hire two more night porters" copied
    forward as "Two night porters to be hired" was shown in the copy's words,
    and the meeting's "Hire three more night porters" later no longer
    revised it: one said "more", the other not. The stale count stayed beside
    its revision, and in a full subject pushed a real decision off."""
    prev = _map(_subj("s1", "Night porters", [22], _pt("decided", orig, 24)), up_to=30)
    first = _reconcile(prev, [_subj("s1", "Night porters", [22], _pt("decided", copy, 24))], up_to=40)
    held = first.subjects[0].points[0].text
    again = _map(_subj("s1", "Night porters", [22], _pt("decided", held, 24)), up_to=40)
    # Kept, it is kept as the model copies: in the copy's words again.
    pts = ([_pt("decided", copy, 24)] if kept else []) + [_pt("decided", revised, 76)]
    out = _reconcile(again, [_subj("s1", "Night porters", [22, 75], *pts)], up_to=85)
    assert [p.text for p in out.subjects[0].points] == [revised]


@pytest.mark.parametrize("old,new", [
    ("Add a triage nurse in the ED", "Add another triage nurse in the ED"),
    ("Add a triage nurse in the ED", "Also add a triage nurse in the ED"),
    ("Hire 2 night porters", "Night porter hiring on hold"),
])
def test_rule5_another_or_an_on_hold_a_minute_early_is_no_copy(old, new):
    """The two things a copy never does: name an earlier one, or call off
    what it copies. Dated a minute before the decision, either is no copy,
    and a change said before a decision never undoes it."""
    prev = _map(_subj("s1", "Staffing", [0], _pt("decided", old, 6)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Staffing", [0], _pt("decided", new, 5))], up_to=30)
    assert sorted(p.text for p in out.subjects[0].points) == sorted([old, new])


@pytest.mark.parametrize("old,kind,new", [
    ("Annual leave frozen for December", "point", "January leave freeze lifted"),
    ("Open the discharge lounge at 9am", "point", "Sunday discharge lounge opening on hold"),
    ("Badge go-live set for Jan 12", "point", "Feb badge go-live on hold"),
    ("Theatre lists cut on Friday", "point", "Monday theatre list cuts cancelled"),
    ("Weekend discharges start in January", "open", "Do weekend discharges still start in March?"),
    # Found by review (round 11, Q2): "for" and "by" were read as how long a
    # postponement runs, so the month they name was not counted.
    ("Annual leave frozen for December", "point", "Leave freeze lifted for January"),
    ("Annual leave frozen for December", "point", "Leave freeze for January lifted"),
    ("Annual leave frozen for December", "decided", "Annual leave freeze for January lifted"),
    ("Theatre lists cut on Friday", "point", "Theatre list cuts cancelled for Monday"),
    ("Weekend discharges start in January", "open", "Do weekend discharges still start by March?"),
])
@pytest.mark.parametrize("copied", [True, False], ids=["model-kept-it", "model-dropped-it"])
def test_rule5_a_call_off_for_another_month_or_day_leaves_the_decision(old, kind, new, copied):
    """Found by review (round 10): call-offs ignored months and weekdays, so
    January's freeze lifted retired December's. The figure may be left out,
    never changed — and a month or day is a figure."""
    prev = _map(_subj("s1", "Planning", [0], _pt("decided", old, 3)), up_to=20)
    pts = ([_pt("decided", old, 3)] if copied else []) + [_pt(kind, new, 23)]
    out = _reconcile(prev, [_subj("s1", "Planning", [0, 22], *pts)], up_to=30)
    assert old in [p.text for p in out.subjects[0].points]


@pytest.mark.parametrize("old,kind,new", [
    ("Annual leave frozen for December", "point", "Leave freeze lifted"),
    ("Annual leave frozen for December", "point", "December leave freeze lifted"),
    ("Annual leave frozen for December", "point", "Dec leave freeze lifted"),
    ("Hire 2 night porters", "point", "Night porter hiring on hold until April"),
    ("Hire 2 night porters", "action", "Revisit night porter hiring in January"),
])
def test_rule5_a_call_off_may_leave_its_month_out_or_say_until_when(old, kind, new):
    prev = _map(_subj("s1", "Planning", [0], _pt("decided", old, 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Planning", [0, 22], _pt(kind, new, 23, **(
        {"who": "Dev"} if kind == "action" else {})))], up_to=30)
    assert [p.text for p in out.subjects[0].points] == [new]


@pytest.mark.parametrize("sid", ["s1", "s3"])
@pytest.mark.parametrize("first", [True, False], ids=["new-listed-first", "new-listed-second"])
def test_rule3_an_exact_shared_visit_with_another_subjects_point_is_a_new_subject(sid, first):
    """Found by review (round 10): rule 3's exception (a point dated in the
    past that the old subject never said) held for a visit a minute off, but
    not for the SAME minute under the old id, so "Pharmacy budget review"
    took "Holiday cover" over and its decisions went to the wrong title."""
    prev = _map(_subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers the Dec 25 night", 2, who="Tom"),
                      _pt("decided", "Maria covers Dec 26", 3, who="Maria")),
                _subj("s2", "Agency nurse spend", [6], _pt("decided", "Cap agency at 10 shifts a week", 9)),
                up_to=20)
    new = _subj(sid, "Pharmacy budget review", [0], _pt("decided", "Pharmacy budget approved for Q1", 0))
    agency = _subj("s2", "Agency nurse spend", [6], _pt("decided", "Cap agency at 10 shifts a week", 9))
    out = _reconcile(prev, [new, agency] if first else [agency, new], up_to=30)
    titles = {s.title: [p.text for p in s.points] for s in out.subjects}
    assert titles["Holiday cover"] == ["Tom covers the Dec 25 night", "Maria covers Dec 26"]
    assert titles["Pharmacy budget review"] == ["Pharmacy budget approved for Q1"]


# ---- Round 10 (facts): documented rules no test held

def test_rule5_a_hand_on_names_who_had_it_and_needs_no_who_of_its_own():
    """A hand-on points away from the old owner by name ("instead of Tom");
    the model leaving the new owner's who off does not make it Tom's own."""
    prev = _map(_subj("s1", "Holiday coverage", [0], _pt("decided", "Tom takes the Dec 25 night shift", 3, who="Tom")),
                up_to=20)
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22],
                                  _pt("decided", "Ana covers Dec 25 instead of Tom", 23))], up_to=30)
    assert [p.text for p in out.subjects[0].points] == ["Ana covers Dec 25 instead of Tom"]
    # Not naming him, it is Ana's own decision beside Tom's.
    out = _reconcile(prev, [_subj("s1", "Holiday coverage", [0, 22],
                                  _pt("decided", "Ana covers the Dec 25 night instead", 23, who="Ana"))], up_to=30)
    assert [p.text for p in out.subjects[0].points] == ["Tom takes the Dec 25 night shift",
                                                        "Ana covers the Dec 25 night instead"]


def test_rule5_also_names_another_one():
    prev = _map(_subj("s1", "Flu clinic", [0], _pt("decided", "Flu clinic opens Thursday", 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Flu clinic", [0, 22], _pt("decided", "Flu clinic opens Thursday", 3),
                                  _pt("decided", "Flu clinic also opens Saturday", 23))], up_to=30)
    assert [p.text for p in out.subjects[0].points] == ["Flu clinic opens Thursday", "Flu clinic also opens Saturday"]


def test_rule5_a_call_off_shares_two_words_and_takes_back_decisions_only():
    """ARCH rule 5: a call-off shares at least two of the decision's words,
    and it is a DECISION that gives way to one."""
    prev = _map(_subj("s1", "Night porters", [0], _pt("decided", "Hire night porters", 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Night porters", [0, 22], _pt("point", "Hiring on hold", 23))], up_to=30)
    assert "Hire night porters" in [p.text for p in out.subjects[0].points]
    prev = _map(_subj("s1", "Falls", [0], _pt("action", "Dev audits the bed alarms", 3, who="Dev")), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Falls", [0, 22], _pt("point", "Bed alarm audit on hold", 23))], up_to=30)
    assert "Dev audits the bed alarms" in [p.text for p in out.subjects[0].points]


# ---- Round 11 (facts): overturns said with a when; copies that drop "on hold";
# a rename reworded at its minute; "no longer than"

@pytest.mark.parametrize("old,new", [
    ("Approve weekend overtime for ICU nurses", "No weekend overtime for ICU nurses this month"),
    ("Approve weekend overtime for ICU nurses", "No weekend overtime for ICU nurses until March"),
    ("Approve weekend overtime for ICU nurses", "No weekend overtime for ICU nurses this quarter"),
    ("Approve agency cover for theatre nights", "No agency cover for theatre nights yet"),
    ("Approve agency cover for theatre nights", "No agency cover for theatre nights again"),
    ("Open the discharge lounge on weekends", "Discharge lounge not opening on weekends yet"),
    ("Renew the catering contract for one year", "No catering contract renewal for one year for now"),
    # Found by review (round 12, R2): a decision said verb last.
    ("Weekend overtime for ICU nurses approved", "No weekend overtime for ICU nurses this month"),
    ("Agency cover for theatre nights approved", "No agency cover for theatre nights until March"),
    ("Agency cover for theatre nights approved", "No agency cover for theatre nights this quarter"),
])
@pytest.mark.parametrize("copied", [True, False], ids=["model-kept-it", "model-dropped-it"])
def test_rule5_an_overturn_that_says_when_retires_the_decision(old, new, copied):
    """Found by review (round 11, Q7): any word an overturn added counted as
    another thing put in place of the verb it left out, so a reversal that
    said when ("this month", "until March", "yet") stood beside the decision
    it reversed and, in a full subject, pushed a real decision off."""
    prev = _map(_subj("s1", "Planning", [0], _pt("decided", old, 3)), up_to=20)
    pts = ([_pt("decided", old, 3)] if copied else []) + [_pt("decided", new, 23)]
    out = _reconcile(prev, [_subj("s1", "Planning", [0, 22], *pts)], up_to=30)
    assert [p.text for p in out.subjects[0].points] == [new]


@pytest.mark.parametrize("tail", ["after all", "anymore", "either", "yet", "again", "instead", "rather",
                                  "during the week", "this week", "this month", "this quarter", "this year",
                                  "until tomorrow", "till tomorrow", "before tomorrow", "today", "tonight",
                                  "for the time being", "for the moment", "this winter"])
def test_rule5_a_word_that_names_nothing_in_place_of_the_missing_one_is_still_an_overturn(tail):
    """Words an overturn adds that name no other thing: filler ("after all",
    "anymore", "either", "yet", "again"…) and when ("this month", "until
    tomorrow", "before Friday"…). A day may say when only for a decision
    that named none."""
    prev = _map(_subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers Dec 25 nights", 3, who="Tom")),
                up_to=20)
    new = f"Tom will not cover Dec 25 {tail}"
    out = _reconcile(prev, [_subj("s1", "Holiday cover", [0, 22], _pt("decided", new, 23, who="Tom"))], up_to=30)
    assert [p.text for p in out.subjects[0].points] == [new]


@pytest.mark.parametrize("old,new,overturned", [
    ("Tom covers nights", "Tom will not cover nights till Friday", True),
    ("Tom covers nights", "Tom will not cover nights before May", True),
    # A decision that named its own date: another day is another decision.
    ("Approve leave for December", "No leave for January", False),
    ("Tom covers Dec 25 nights", "Tom will not cover Dec 26 nights", False),
])
def test_rule5_a_day_says_when_only_for_a_decision_that_named_none(old, new, overturned):
    from app.pipeline.livemap import _overturned

    assert _overturned(old, new) is overturned


def test_rule5_an_overturn_may_leave_out_one_word_never_two():
    """ARCH rule 5: all of the decision's words, or all but one when it has
    four or more. Two left out may be a wider rule or another one."""
    from app.pipeline.livemap import _overturned

    assert _overturned("Approve overtime for ICU night nurses", "No overtime for ICU night nurses")
    assert not _overturned("Approve overtime for ICU night nurses", "No overtime for nurses")
    assert not _overturned("Approve overtime for ICU night nurses", "No overtime for night nurses")


@pytest.mark.parametrize("old,copy", [
    ("Night porter hiring on hold", "Hire night porters"),
    ("Weekend elective lists cancelled", "Weekend elective lists go ahead"),
    ("Badge go-live postponed", "Badge go-live set"),
    ("Visitor restrictions lifted on Ward 4B", "Visitor restrictions on Ward 4B"),
    ("Agency booking suspended for ICU", "Agency booking for ICU"),
])
def test_rule5_a_copy_never_drops_an_on_hold(old, copy):
    """Found by review (round 11, Q3): a copy could not ADD an "on hold", but
    could drop one, so the model's copy at the decision's minute replaced it
    with its opposite. Rule 6 never folds a point that says it is off with
    one that does not; rule 5 holds the same line."""
    prev = _map(_subj("s1", "Staffing", [0], _pt("decided", "Maria covers Dec 26", 1, who="Maria"),
                      _pt("decided", old, 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Staffing", [0], _pt("decided", "Maria covers Dec 26", 1, who="Maria"),
                                  _pt("decided", copy, 3))], up_to=30)
    assert old in [p.text for p in out.subjects[0].points]


@pytest.mark.parametrize("old_title,old_point,new_title,new_point", [
    ("Vacation requests", "14 PTO requests pending approval", "PTO approval backlog", "Backlog of 14 leave requests"),
    ("Sepsis audit", "Sepsis bundle compliance at 71%", "Sepsis compliance", "Only 71% of patients got the bundle"),
])
def test_rule3_a_rename_that_rewords_its_point_past_recognition_shows_twice_and_loses_nothing(
        old_title, old_point, new_title, new_point):
    """Round 11 (Q6) found these split in two; round 12 tried reading a
    figure and one word in common, at the point's own minute, as the old
    subject's, and review found that the same test let a NEW subject dated
    there take an old one over ("Bed capacity" read as "Stroke audit", its
    point gone). From the words alone the two cannot be told apart, and a
    subject shown twice loses nothing, where two merged lose a title and a
    point: so it is read as new. ARCHITECTURE says so."""
    prev = _map(_subj("s1", old_title, [11], _pt("point", old_point, 12)), _subj("s2", "Parking", [15]), up_to=20)
    out = _reconcile(prev, [_subj("s1", new_title, [11], _pt("point", new_point, 12)),
                            _subj("s2", "Parking", [15])], up_to=30)
    titles = {s.title: [p.text for p in s.points] for s in out.subjects}
    assert titles[old_title] == [old_point]
    assert titles[new_title] == [new_point]


def test_rule3_a_rename_that_keeps_most_of_its_point_is_one_subject():
    prev = _map(_subj("s1", "Vacation requests", [11], _pt("point", "14 PTO requests pending approval", 12)),
                _subj("s2", "Parking", [15]), up_to=20)
    out = _reconcile(prev, [_subj("s1", "PTO approval backlog", [11], _pt("point", "14 requests awaiting approval", 12)),
                            _subj("s2", "Parking", [15])], up_to=30)
    assert [(s.title, [p.text for p in s.points]) for s in out.subjects] == [
        ("PTO approval backlog", ["14 requests awaiting approval"]), ("Parking", [])]


@pytest.mark.parametrize("old_title,ok,old_point,new_title,new_point", [
    ("Bed capacity", "point", "12 beds closed on the stroke ward", "Stroke audit", "12 stroke patients missed the audit"),
    ("Theatre lists", "decided", "Theatre list starts at 8am Mondays", "Anaesthetist rota", "Anaesthetist rota starts at 8am"),
])
def test_rule3_a_new_subject_dated_at_an_old_ones_minute_does_not_take_it_over(old_title, ok, old_point, new_title,
                                                                                 new_point):
    """Found by review (round 12, M2): under a reused id at the old minute, a
    figure and one word in common read the new subject as the old renamed;
    the old title went, and its point or decision with it."""
    prev = _map(_subj("s1", old_title, [0], _pt(ok, old_point, 2)), _subj("s2", "Parking", [15]), up_to=20)
    out = _reconcile(prev, [_subj("s1", new_title, [0], _pt("point", new_point, 2)), _subj("s2", "Parking", [15])],
                     up_to=30)
    titles = {s.title: [p.text for p in s.points] for s in out.subjects}
    assert titles[old_title] == [old_point]
    assert titles[new_title] == [new_point]


def test_rule3_a_figure_alone_in_common_at_the_minute_is_not_a_rename():
    """The looser test of a reworded copy needs a word as well as the figure:
    "Budget approved for Dec 25" at "Holiday cover"'s minute shares only a
    date with Tom's night, and is another subject."""
    prev = _map(_subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers Dec 25", 2, who="Tom")), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Pharmacy budget", [0], _pt("point", "Budget approved for Dec 25", 2))],
                     up_to=30)
    titles = {s.title: [p.text for p in s.points] for s in out.subjects}
    assert titles["Holiday cover"] == ["Tom covers Dec 25"]
    assert titles["Pharmacy budget"] == ["Budget approved for Dec 25"]


@pytest.mark.parametrize("bound", ["ED waits no longer than 4 hours", "ED waits kept under 4 hours"])
def test_rule5_no_longer_than_is_a_bound_not_a_call_off(bound):
    """Found by review (round 11, Q8): "no longer than" was a bound to
    _negated but a call-off to _WITHDRAWN_RE, so the point "ED waits no
    longer than 4 hours" called off the decision it restates, and the TV
    lost its "decided" mark."""
    old = "ED waits capped at 4 hours"
    prev = _map(_subj("s1", "ED waits", [0], _pt("decided", old, 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "ED waits", [0, 22], _pt("decided", old, 3), _pt("point", bound, 23))],
                     up_to=30)
    assert ("decided", old) in [(p.kind, p.text) for p in out.subjects[0].points]


# ---- Round 12 (facts): hand-ons in other words; copies that say "off";
# the copy found first; horizons; short decisions

@pytest.mark.parametrize("tail", [
    "; Ana will", "; Ana is covering", "; Ana covering instead", ", Ana to cover", "; Ana stepping in",
    "; Ana is on instead", ", so Ana covering", "; Ana and Maria will", " - Dr Lee instead", "; Ana takes it",
])
def test_rule5_a_hand_on_in_any_words_after_the_break_is_not_another_thing(tail):
    """Found by review (round 12, R2b): the hand-on was recognised by a list
    of ten verbs, so "; Ana is covering" left the overturned decision on the
    TV beside its reversal."""
    prev = _map(_subj("s1", "Holiday cover", [0], _pt("decided", "Tom covers the Dec 25 night", 3, who="Tom")),
                up_to=20)
    new = f"Tom will not cover Dec 25{tail}"
    out = _reconcile(prev, [_subj("s1", "Holiday cover", [0, 22], _pt("decided", new, 23))], up_to=30)
    assert [p.text for p in out.subjects[0].points] == [new]


@pytest.mark.parametrize("old,copy", [
    ("Pharmacy budget sign-off deferred", "Pharmacy budget signed off"),
    ("Night porter hiring on hold", "Night porter hiring kicks off"),
    ("Ward 4B bed handover postponed", "Ward 4B beds handed over"),
    ("Bank holiday day off swaps paused", "Bank holiday day off swaps approved"),
])
def test_rule5_off_and_over_are_not_how_a_copy_says_it_is_off(old, copy):
    """Found by review (round 12, M3): "off", "over" and "end" were all
    taken as a copy saying "on hold" in other words; "signed off", "kicks
    off" and "handed over" say the opposite."""
    prev = _map(_subj("s1", "Staffing", [0], _pt("decided", "Maria covers Dec 26", 1, who="Maria"),
                      _pt("decided", old, 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Staffing", [0], _pt("decided", "Maria covers Dec 26", 1, who="Maria"),
                                  _pt("decided", copy, 3))], up_to=30)
    assert old in [p.text for p in out.subjects[0].points]


@pytest.mark.parametrize("orig,copy,revised", [
    ("Hire two more night porters", "Two night porters to be hired", "Hire three more night porters"),
    ("Add two night nurses to Ward 4B", "Two night nurses for Ward 4B", "Add three night nurses to Ward 4B"),
])
def test_rule5_the_models_copy_is_found_first_wherever_it_was_listed(orig, copy, revised):
    """Found by review (round 12, M4): with the revision listed before the
    copy, the revision was taken as the decision's stand-in and the copy,
    which had dropped "more", stayed beside it."""
    prev = _map(_subj("s1", "Night porters", [22], _pt("decided", orig, 24)), up_to=70)
    out = _reconcile(prev, [_subj("s1", "Night porters", [22, 75], _pt("decided", revised, 76),
                                  _pt("decided", copy, 24))], up_to=85)
    assert [p.text for p in out.subjects[0].points] == [revised]


@pytest.mark.parametrize("new", [
    "Night porter hiring deferred to March",
    "Night porter hiring paused till May",
    "Night porter hiring on hold until next April",
])
def test_rule5_a_call_off_may_say_how_long_with_to_until_or_till(new):
    prev = _map(_subj("s1", "Planning", [0], _pt("decided", "Hire 2 night porters", 3)), up_to=20)
    out = _reconcile(prev, [_subj("s1", "Planning", [0, 22], _pt("point", new, 23))], up_to=30)
    assert [p.text for p in out.subjects[0].points] == [new]


def test_rule5_a_decision_of_three_words_needs_all_of_them_in_its_overturn():
    """ARCH rule 5: all but one only when it has four or more."""
    from app.pipeline.livemap import _overturned

    assert not _overturned("Tom covers nights", "Tom will not cover")
    assert _overturned("Tom covers nights", "Tom will not cover nights")
    assert _overturned("Tom covers Dec 25 nights", "Tom will not cover Dec 25")


# ---- Named stretches (v0.27.0) ----------------------------------------------

def _stretch_map(*visits):
    from app.models import TimelineMap

    return TimelineMap.model_validate({
        "subjects": [{"id": f"s{i + 1}", "title": f"Subject {i + 1}", "visits": [m]} for i, m in enumerate(visits)],
        "upTo": 60,
    })


def test_stretches_snap_to_chapters_and_start_with_the_first():
    from app.pipeline import livemap

    m = _stretch_map(0, 8, 17, 22, 29)
    got = livemap._fit_stretches(
        [{"at": 3, "name": "Holiday cover"}, {"at": 23, "name": "Safety and badges"},
         {"at": 24, "name": "a second on one chapter"}, {"at": 40, "name": ""}], m)
    assert [(s.at, s.name) for s in got] == [(0, "Holiday cover"), (22, "Safety and badges")]


def test_earlier_stretches_keep_their_names_whatever_the_model_says():
    """Rule 9: the TV's folded lines must not be renamed every ten minutes."""
    from app.models import MapStretch
    from app.pipeline import livemap

    m = _stretch_map(0, 8, 17, 22, 29, 40)
    prev = [MapStretch(at=0, name="Holiday cover"), MapStretch(at=17, name="Budget")]
    got = livemap.merge_stretches(
        prev, [{"at": 0, "name": "Renamed by the model"}, {"at": 17, "name": "Budget and safety"},
               {"at": 40, "name": "Parking"}], m)
    assert [(s.at, s.name) for s in got] == [(0, "Holiday cover"), (17, "Budget and safety"), (40, "Parking")]
    # The model naming none: the previous ones stand.
    got = livemap.merge_stretches(prev, [], m)
    assert [s.name for s in got] == ["Holiday cover", "Budget"]


def test_a_rebuild_returns_stretches_and_the_prompt_carries_the_old_ones(monkeypatch):
    import asyncio

    from app.config import Settings
    from app.models import TimelineMap
    from app.pipeline import livemap

    seen = {}

    async def spy(client_, settings, system, user, **kwargs):
        seen["user"] = user
        return {"subjects": [{"id": "s1", "title": "Holiday coverage", "visits": [0]},
                             {"id": "s2", "title": "Agency spend", "visits": [12]}],
                "stretches": [{"at": 0, "name": "Renamed"}, {"at": 12, "name": "Money"}]}

    monkeypatch.setattr(livemap._ollama, "chat_json", spy)
    prev = TimelineMap.model_validate({
        "subjects": [{"id": "s1", "title": "Holiday coverage", "visits": [0]}],
        "upTo": 10, "stretches": [{"at": 0, "name": "Holiday staffing"}]})
    # Only the last stretch may change, and with one stretch that is this one;
    # an earlier one (none here) would be kept.
    out = asyncio.run(livemap.run_map("[10] talk", [], prev, 20, Settings(BEARER_TOKEN="x", NUM_CTX=32768)))
    assert 'Stretches so far: [{"at": 0, "name": "Holiday staffing"}]' in seen["user"]
    assert [(s.at, s.name) for s in out.stretches] == [(0, "Renamed"), (12, "Money")]


def test_the_answer_budget_covers_the_stretches():
    from app.config import Settings
    from app.pipeline import livemap

    assert '"stretches"' in livemap.full_map_answer()
    assert Settings.model_fields["LIVE_MAP_REBUILD_NUM_PREDICT"].default >= livemap.full_map_answer_tokens()
