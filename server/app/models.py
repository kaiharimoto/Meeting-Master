"""Pydantic models for the job pipeline.

Field names are deliberately camelCase where the HTTP/IPC contract uses
camelCase (createdAt/updatedAt, schemaVersion, ...) so serialized JSON matches
the laptop app without alias plumbing. JobState values must stay in sync with
JOB_STATES in app/src/shared/schema.js.
"""

from enum import Enum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class JobState(str, Enum):
    queued = "queued"
    normalizing = "normalizing"
    transcribing = "transcribing"
    summarizing = "summarizing"
    ready = "ready"
    pdf_received = "pdf_received"
    emailed = "emailed"
    failed = "failed"


# States in which transcript+summary exist and a PDF may be posted back.
READY_STATES = frozenset({JobState.ready, JobState.pdf_received, JobState.emailed})


class Card(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str = ""
    question: str = ""
    answer: str = ""
    participant: str = ""


class ExtractedQuestion(BaseModel):
    """A Q&A pair the AI found in the transcript, offered to the operator for
    approval (never auto-added to the meeting cards).

    ``answerer`` is the one that matters — it becomes a card's ``participant``
    when the operator approves the question. ``directedTo`` (who the question
    seemed aimed at / who could answer) is a lower-confidence culling aid.
    """

    model_config = ConfigDict(extra="ignore")

    question: str = ""
    answer: str = ""
    answerer: str = ""
    directedTo: str = ""
    # Confidence in the ``answerer`` attribution: "high" when the transcript
    # clearly names who spoke, else "low" (the approval UI flags low ones so the
    # operator double-checks). Empty answerer is always treated as low.
    confidence: str = "high"


class MapPoint(BaseModel):
    """One point about a subject on the meeting map (POST /live/map).

    ``kind`` is one of ``decided``, ``action``, ``open`` (a question nobody has
    answered yet) or ``point`` (a fact or figure that matters). ``short`` is the
    same point in four words or fewer, which the map window uses when the TV
    runs out of room. ``who`` is the person, for an action. ``link`` is the id
    of ANOTHER subject this point ties to, or empty. ``at`` is the minute of
    the meeting it was said.
    """

    model_config = ConfigDict(extra="ignore")

    kind: str = "point"
    text: str = ""
    short: str = ""
    who: str = ""
    link: str = ""
    at: int = 0


class MapSubject(BaseModel):
    """One subject the meeting has discussed.

    ``visits`` are the minutes at which the meeting turned to it: the first,
    then one more each time it came BACK after other subjects. Sorting every
    subject's visits together gives the timeline the map window draws, one
    chapter per visit. A subject's points belong to the subject, not to a
    visit, and the window shows them at its latest one.
    """

    model_config = ConfigDict(extra="ignore")

    id: str = ""
    title: str = ""
    visits: list[int] = Field(default_factory=list)
    points: list[MapPoint] = Field(default_factory=list)


class MapStretch(BaseModel):
    """A stretch of the meeting, named in a few words by the map model.

    ``at`` is the minute the stretch starts (a chapter's start); it runs to the
    next stretch. The TV folds its oldest stretches into one line each when
    the meeting outgrows the screen. Once a later stretch has begun, a stretch
    keeps its name (livemap.merge_stretches), so the TV's history holds still.
    """

    model_config = ConfigDict(extra="ignore")

    at: int = 0
    name: str = ""


class TimelineMap(BaseModel):
    """The whole meeting map, as POST /live/map answers it.

    Rebuilt whole every LIVE_MAP_REBUILD_SEC (ten minutes by default) from the
    previous map and what has been said since, so the model can tidy as well
    as add: rename a subject once it is clear what it is, merge two that turn
    out to be one, swap an answered question for the decision that answered
    it. ``upTo`` is the minute of the meeting the map covers to.

    The server reconciles every answer against the previous map before it
    leaves (livemap.reconcile_map), so a small model that forgets a subject,
    or reuses an id for a new one, cannot take history off the map.

    The LIVE map is never persisted server-side. The laptop holds it, sends it
    back with the next ask, and drops it when the meeting ends. The same shape
    is stored on a job as ``JobRecord.map``, but that one is rebuilt from the
    final transcript after the meeting (livemap.run_final_map).
    """

    model_config = ConfigDict(extra="ignore")

    subjects: list[MapSubject] = Field(default_factory=list)
    upTo: int = 0
    stretches: list[MapStretch] = Field(default_factory=list)


class NowLine(BaseModel):
    """What the meeting is talking about right now (POST /live/now).

    The live part of the map: asked every couple of minutes over the last few
    minutes of speech, between rebuilds. ``subject`` is the id of a subject
    already on the map, or empty for one that is not on it yet. ``title`` is
    the map's own title when ``subject`` is set; otherwise it is whatever the
    model called the subject, which may be empty (the laptop then shows the
    gist under a bare "Now"). An empty ``gist`` is a correct answer while
    nothing substantive is being said, and then everything is empty.
    """

    model_config = ConfigDict(extra="ignore")

    subject: str = ""
    title: str = ""
    gist: str = ""


class LiveSuggestions(BaseModel):
    """What the mid-meeting live path offers the operator (POST /live/questions).

    ``questions`` are Q&A pairs already answered in the conversation, advisory
    and approved one at a time in the laptop's side rail, where they become
    ordinary meeting cards.

    This used to carry ``insights`` as well — candidate Key Insights the
    operator kept into the summary. Retired in v0.22.0 in favour of the meeting
    progress map (POST /live/map). ``summary.keyInsights`` is unaffected: it
    still comes from the post-meeting pass over the full transcript.

    Nothing here is ever added automatically, and nothing here is persisted
    server-side: the live path is stateless and the post-meeting pipeline over
    the full transcript remains the quality backstop.
    """

    model_config = ConfigDict(extra="ignore")

    questions: list[ExtractedQuestion] = Field(default_factory=list)


class AnsweredQuestion(BaseModel):
    """An answer the AI drafted for a question the OPERATOR captured.

    The inverse of ExtractedQuestion: there the AI finds the question, here the
    question is already known (typed during the meeting) and only the answer is
    missing. Carries the card ``id`` so the laptop can match the answer back to
    the exact card without string-matching questions it may since have edited.

    Like every AI output in this app, it is a SUGGESTION — the operator approves
    each one before it touches a card.
    """

    model_config = ConfigDict(extra="ignore")

    id: str = ""
    answer: str = ""
    answerer: str = ""
    # "high" when the transcript window plainly contains the answer; "low" when
    # the model had to reach. Empty answer is always low.
    confidence: str = "high"


class ActionItem(BaseModel):
    """A follow-up task extracted from the meeting: what to do, who owns it,
    when it's due, and how urgent. Rendered as a ruled table in the PDF."""

    model_config = ConfigDict(extra="ignore")

    task: str = ""
    owner: str = ""      # who owns it (or "" if the transcript never says)
    due: str = ""        # due date/'when' AS STATED ("Nov 15", "next sprint"), or ""
    priority: str = "normal"  # "high" | "normal" | "low"


class MeetingSummary(BaseModel):
    """Structured, presentation-style summary rendered as a bulleted "deck" in
    the PDF: Key Takeaways, Key Insights, Decisions, Action Items
    (owner/due/priority), Key Figures, and Topics. String lists hold short
    self-contained bullets.

    keyTakeaways vs keyInsights is a deliberate, load-bearing distinction:
    takeaways RECORD the meeting (what happened, what was concluded), insights
    are LESSONS carried forward (what to do differently, what this teaches for
    next time). Never merge the two — a reader skims takeaways to remember the
    meeting and insights to act beyond it.
    """

    model_config = ConfigDict(extra="ignore")

    # One paragraph that tells the whole meeting, first on the PDF's page 1
    # (v0.26.0). Empty for meetings summarized before it existed; the laptop
    # offers "Write it from these notes" for those.
    overview: str = ""
    keyTakeaways: list[str] = Field(default_factory=list)
    keyInsights: list[str] = Field(default_factory=list)
    decisions: list[str] = Field(default_factory=list)
    actionItems: list[ActionItem] = Field(default_factory=list)
    keyFigures: list[str] = Field(default_factory=list)
    topics: list[str] = Field(default_factory=list)


class MeetingDetails(BaseModel):
    model_config = ConfigDict(extra="ignore")

    title: str = ""
    date: str = ""
    time: str = ""
    attendees: list[str] = Field(default_factory=list)


class MeetingMeta(BaseModel):
    """The meeting JSON uploaded by the laptop.

    Tolerates extra fields (the renderer state may carry transcript/summary or
    future keys) so a newer laptop app doesn't break an older server.
    """

    model_config = ConfigDict(extra="ignore")

    schemaVersion: int = 1
    details: MeetingDetails
    cards: list[Card] = Field(default_factory=list)
    recipients: list[str] = Field(default_factory=list)
    options: dict[str, Any] = Field(default_factory=dict)


class TranscriptSegment(BaseModel):
    start: float  # seconds
    end: float    # seconds
    text: str


class Transcript(BaseModel):
    text: str
    segments: list[TranscriptSegment] = Field(default_factory=list)
    # Set when the transcript looks damaged in a way that will quietly poison
    # the notes made from it — currently a whisper repetition loop over quiet
    # audio. Not an error: the transcript is still delivered, and the operator
    # decides. None means it looked clean.
    warning: str | None = None
    # Set when the transcript is FINE but the machine that made it is not —
    # whisper.cpp crashed on the GPU and the job only finished because the
    # pipeline retried it on a slower path (see pipeline/transcribe.py). A
    # silent degradation reads as "the home PC got slow", so it is said out
    # loud, separately from `warning`, which is about the text itself.
    notice: str | None = None


class PdfInfo(BaseModel):
    received: bool = False
    emailed: bool = False


class JobRecord(BaseModel):
    id: str
    state: JobState
    createdAt: str  # ISO-8601 UTC
    updatedAt: str  # ISO-8601 UTC
    meeting: MeetingMeta
    transcript: Transcript | None = None
    # Structured, presentation-style summary (Key Takeaways / Decisions /
    # Action Items / Key Figures / Topics). None until summarize completes.
    # `str` is tolerated ONLY
    # so pre-upgrade job.json files (whose summary was plain prose) still load
    # instead of being dropped whole by load_all() — the PDF renderer already
    # handles both shapes. New jobs always store a MeetingSummary.
    summary: MeetingSummary | str | None = None
    # Q&A pairs the AI detected in the transcript, awaiting operator approval
    # on the laptop — never merged into meeting.cards automatically.
    questions: list[ExtractedQuestion] = Field(default_factory=list)
    # 0-100 progress for the current long stage (transcription); None otherwise.
    # Lets the laptop show "Transcribing… 42%" instead of a mystery spinner.
    progress: int | None = None
    pdf: PdfInfo = Field(default_factory=PdfInfo)
    error: str | None = None
    # Per-AI-stage failures (v0.5.0). A job can be `ready` (transcript done)
    # while summarization or question extraction failed — these carry the
    # reason so clients can SAY so and offer a retry, instead of silently
    # shipping an empty summary. None = the stage succeeded (or hasn't run).
    summaryError: str | None = None
    questionsError: str | None = None
    # The meeting map printed in the notes (v0.26.0), rebuilt from the final
    # transcript after the summary (livemap.run_final_map). Not the live map:
    # that is built from the rough draft and is never stored. None = not built
    # (an older meeting, the map turned off, or it failed: mapError says why).
    map: TimelineMap | None = None
    mapError: str | None = None
