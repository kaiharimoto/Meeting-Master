"""The meeting notes PDF's two new inputs (v0.26.0): the overview paragraph
that opens page 1, and the meeting map rebuilt from the FINAL transcript.

The map here is not the live map. That one is built from the rough draft and
is never stored (test_live_map.py). This one is a job artefact, read after the
meeting by the same rebuild and the same reconcile rules, and printed."""

import asyncio
import re

import pytest

from .conftest import CANNED_OVERVIEW

AUTH = {"Authorization": "Bearer test-token"}


# ---- The overview paragraph ---------------------------------------------------

def test_overview_is_one_paragraph_cut_at_a_sentence():
    from app.pipeline import summarize

    assert summarize._paragraph("  Two\n\nlines   here. ") == "Two lines here."
    assert summarize._paragraph(None) == ""
    assert summarize._paragraph(["not", "text"]) == ""
    long = ("This sentence is about the budget. " * 60).strip()
    cut = summarize._paragraph(long)
    assert len(cut) <= summarize._MAX_OVERVIEW_CHARS
    assert cut.endswith("budget.")
    # A cut through a **bold** span leaves no stray marker.
    bold = "A **" + "word " * 400 + "end** done."
    assert summarize._paragraph(bold).count("**") % 2 == 0


def test_overview_is_read_from_the_summary_answer_and_merged_from_portions():
    from app.models import MeetingSummary
    from app.pipeline import summarize

    got = summarize._coerce({"overview": "We **agreed**.", "decisions": ["x"]})
    assert got.overview == "We **agreed**."
    assert summarize._coerce({}).overview == ""
    # Each portion only tells its portion: if the consolidation pass fails,
    # the portions' paragraphs in order are what is left, still one paragraph.
    merged = summarize._merge([MeetingSummary(overview="First half."), MeetingSummary(),
                               MeetingSummary(overview="Second half.")])
    assert merged.overview == "First half. Second half."


def test_overview_is_in_the_prompts():
    from app.pipeline import summarize

    assert '"overview"' in summarize._SCHEMA_HINT
    assert "- overview: ONE paragraph" in summarize.SYSTEM_PROMPT
    assert "ONE overview paragraph" in summarize._MERGE_SYSTEM_PROMPT


def test_run_overview_writes_from_the_notes_and_the_transcript_when_it_fits(monkeypatch):
    from app.config import Settings
    from app.models import MeetingMeta, MeetingSummary
    from app.pipeline import _provider, summarize

    seen = {}

    async def spy(client, settings, system, user, **kwargs):
        seen["system"], seen["user"] = system, user
        return {"overview": "  The renewal was **approved**.  "}

    monkeypatch.setattr(_provider, "chat_json", spy)
    meeting = MeetingMeta.model_validate({"details": {"title": "Renewal"}})
    notes = MeetingSummary(overview="old", decisions=["Approve the **renewal**."])
    settings = Settings(BEARER_TOKEN="x", NUM_CTX=32768)
    out = asyncio.run(summarize.run_overview("Alice: we approve it.", meeting, notes, settings))
    assert out == "The renewal was **approved**."
    assert seen["system"] is summarize.OVERVIEW_SYSTEM_PROMPT
    assert "Approve the **renewal**." in seen["user"]
    assert "Alice: we approve it." in seen["user"]
    # The old paragraph is not handed back to be copied.
    assert '"overview"' not in seen["user"]

    # A transcript that does not fit is left out whole, never cut: the notes
    # already carry the whole meeting.
    big = "word " * 200000
    asyncio.run(summarize.run_overview(big, meeting, notes, Settings(BEARER_TOKEN="x", NUM_CTX=4096)))
    assert "word word" not in seen["user"]
    assert "Approve the **renewal**." in seen["user"]

    async def empty(*a, **k):
        return {"overview": ""}

    monkeypatch.setattr(_provider, "chat_json", empty)
    with pytest.raises(ValueError):
        asyncio.run(summarize.run_overview("x", meeting, notes, settings))


def test_overview_route(client):
    from .test_smoke import _upload, _wait_ready

    job_id = _upload(client)
    _wait_ready(client, job_id)
    body = {"summary": {"decisions": ["Approved the vendor renewal at 12%."]}}
    res = client.post(f"/jobs/{job_id}/overview", json=body, headers=AUTH)
    assert res.status_code == 200, res.text
    assert res.json() == {"overview": CANNED_OVERVIEW}
    # Nothing on the job changes: the laptop's editor is where it lands.
    record = client.get(f"/jobs/{job_id}", headers=AUTH).json()
    assert record["summary"]["decisions"] == ["Approved the vendor renewal at 12%."]
    assert client.post("/jobs/nope/overview", json=body, headers=AUTH).status_code == 404
    assert client.post(f"/jobs/{job_id}/overview", json=body).status_code == 401


# ---- The map printed in the notes ---------------------------------------------

def _segments(*rows):
    from app.models import Transcript

    return Transcript.model_validate({
        "text": " ".join(r[2] for r in rows),
        "segments": [{"start": a, "end": b, "text": t} for a, b, t in rows],
    })


def test_minute_markers_follow_the_segments():
    from app.pipeline import livemap

    t = _segments((0, 20, "Hello."), (30, 70, "Budget first."), (61, 80, "  "), (65, 130, "Then hiring."))
    assert livemap.minute_marked(t.segments) == [
        (0, 0, "[00] Hello."), (0, 1, "Budget first."), (1, 2, "[01] Then hiring."),
    ]


def test_notes_lines_name_the_owner():
    from app.models import ActionItem, MeetingSummary
    from app.pipeline import livemap

    s = MeetingSummary(decisions=["Hold the **signature**."],
                       actionItems=[ActionItem(task="Send the contract.", owner="Alice"),
                                    ActionItem(task="Book a room.")])
    assert livemap.notes_lines(s) == [
        "decided: Hold the **signature**.", "action (Alice): Send the contract.", "action: Book a room.",
    ]
    assert livemap.notes_lines(None) == [] and livemap.notes_lines("legacy prose") == []


def test_final_map_reads_the_whole_transcript_in_stretches(monkeypatch):
    """Each stretch is a rebuild over the map before it, with the final
    framing and the notes' words, and history survives the stretches."""
    from app.config import Settings
    from app.models import MeetingSummary
    from app.pipeline import livemap, mapterms

    monkeypatch.setattr(mapterms, "load", lambda: [])
    calls = []

    async def fake(client, settings, system, user, **kwargs):
        calls.append((system, user))
        n = len(calls)
        at = int(re.search(r"This stretch runs to minute (\d+)", user).group(1))
        # A forgetful small model: each answer lists only the newest subject.
        return {"subjects": [{"id": f"s{n}", "title": f"Subject number {n}", "visits": [at],
                              "points": [{"kind": "decided", "text": f"Point {n} agreed", "at": at}]}]}

    monkeypatch.setattr(livemap, "_map_chat", fake)
    rows = [(m * 60, m * 60 + 50, f"Minute {m} " + "speech " * 300) for m in range(0, 40)]
    summary = MeetingSummary(decisions=["Hold the **signature**."])
    settings = Settings(BEARER_TOKEN="x", NUM_CTX=8192, LIVE_MAP_REBUILD_NUM_PREDICT=2048)
    got = asyncio.run(livemap.run_final_map(_segments(*rows), ["Alice"], summary, settings))

    assert len(calls) > 2, "a long meeting is read in more than one stretch"
    for system, user in calls:
        assert system is livemap.FINAL_MAP_SYSTEM_PROMPT
        assert "decided: Hold the signature." in user  # the notes' words (marks dropped)
        assert "PARTIAL, ROUGH live" not in user
    # Every stretch's subject is still on the map at the end.
    assert [s.title for s in got.subjects] == [f"Subject number {n}" for n in range(1, len(calls) + 1)]
    assert got.upTo == 39
    # No speech is skipped between stretches: every minute marker went out once.
    sent = " ".join(u for _, u in calls)
    for m in range(40):
        assert sent.count(f"[{m:02d}] Minute {m} ") == 1


def test_final_map_framing_keeps_the_live_rules():
    from app.pipeline import livemap

    assert livemap.FINAL_MAP_SYSTEM_PROMPT.endswith(
        livemap.MAP_SYSTEM_PROMPT[livemap.MAP_SYSTEM_PROMPT.index("Subjects:\n"):])
    assert "STILL IN PROGRESS" not in livemap.FINAL_MAP_SYSTEM_PROMPT


def test_a_failed_map_never_fails_the_job(monkeypatch):
    from app import worker
    from app.config import Settings
    from app.models import MeetingMeta
    from app.pipeline import livemap

    class Job:
        id = "j1"
        meeting = MeetingMeta.model_validate({"details": {"title": "T", "attendees": ["A"]}})
        transcript = _segments((0, 10, "Hello."))

    async def boom(*a, **k):
        raise livemap.MapModelDownloading("the map's model is downloading")

    monkeypatch.setattr(livemap, "run_final_map", boom)
    on = Settings(BEARER_TOKEN="x")
    assert asyncio.run(worker.build_final_map(Job, None, on)) == (None, "the map's model is downloading")
    # Turned off: no map, and the reason, so the laptop can say why.
    off = Settings(BEARER_TOKEN="x", LIVE_MAP=False)
    assert asyncio.run(worker.build_final_map(Job, None, off)) == (None, "the meeting map is turned off on the home PC (LIVE_MAP=false in server.env)")
