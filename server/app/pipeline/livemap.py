"""The meeting map, mid-meeting: POST /live/map and POST /live/now.

The map is a TIMELINE: the subjects the meeting has discussed, the minutes at
which it turned to each one (and came back to it), and the few points about
each that matter most. It hangs on a TV in the room, so it is read from across
the room by people who were there, and by people who walked in late.

Two asks, on two cadences:

* **Rebuild** (``run_map``), every LIVE_MAP_REBUILD_SEC — ten minutes by
  default. The laptop sends the map as it stands plus everything said since,
  with ``[mm]`` minute markers, and gets the WHOLE map back. Whole, not a list
  of changes, because the useful work is tidying: renaming a subject once it is
  clear what it is, merging two that turned out to be one, swapping an
  answered question for the decision that answered it. A diff format can only
  add, and a map that only adds stops being readable around minute forty.
* **Now line** (``run_now``), every couple of minutes over the last couple of
  minutes of speech. One line — which subject, and what is being said about it
  — so the map is live between rebuilds without being redrawn.

Rebuilding whole has one cost, and ``reconcile_map`` exists to pay it. A small
local model asked to copy a map forward will, sooner or later, forget a
subject, reuse ``s1`` for something new, move a visit into the past, or drop a
decision while rewording the rest. None of that may reach the TV: history is
history. So the server checks every answer against the previous map before it
leaves, deterministically, and the rules are pinned in test_live_map.py.

Stateless, like the rest of the live path: the laptop holds the map and sends
it back each time. Ollama always, with the live model (see
extract.warm_live_model for why).
"""

import json
import logging
import re

import httpx

from ..config import Settings
from ..models import MapPoint, MapSubject, NowLine, TimelineMap
from . import _ollama
from .extract import _live_timeout

log = logging.getLogger(__name__)

# ---- Limits ------------------------------------------------------------------
# What a TV column can show, and what keeps the prompt bounded by how many
# subjects a meeting has rather than by how long it has run.
MAX_POINTS_PER_SUBJECT = 3
MAX_SUBJECTS = 16
MAX_CHAPTERS = 24
_TITLE_CHARS = 48
_TEXT_CHARS = 90
_SHORT_CHARS = 36
_WHO_CHARS = 32
_GIST_CHARS = 72
_ID_CHARS = 12

# A rebuild returns a whole map, which is several times longer than a
# questions answer. Give it room, but keep the ordinary budget if that is
# already larger.
MAP_TIMEOUT_FLOOR_SEC = 180
# The Now line is one short object.
NOW_NUM_PREDICT = 160
# The longest plausible answer to a rebuild: a map at every cap, written as
# the schema hint asks (one subject per line, no empty keys), with each field
# as long as the prompt allows rather than as long as the server would keep.
# config.LIVE_MAP_REBUILD_NUM_PREDICT defaults to cover it (the test suite
# checks), because an answer cut off mid-object parses to nothing, and the
# next rebuild, carrying the same map, is cut off in the same place: the map
# would freeze for the rest of the meeting. The prompt's limits are "under 12
# words" (about 75 characters), "4 words or fewer" (about 30) and a 2-to-5
# word title (about 40).
ANSWER_TEXT_CHARS = 75
ANSWER_SHORT_CHARS = 30
ANSWER_TITLE_CHARS = 40
# Minutes of slack before the previous rebuild's mark: the laptop's excerpt
# overlaps the last one slightly, so a subject that started just before the
# mark is genuinely new.
_SINCE_SLACK_MIN = 2

KINDS = ("decided", "action", "open", "point")
# What a subject keeps when it has more points than fit: decisions first,
# then actions, then open questions, then plain points.
_PRIORITY = {"decided": 0, "action": 1, "open": 2, "point": 3}
# Small models do not always use the exact word they were given.
_KIND_ALIASES = {
    "decided": "decided", "decision": "decided", "agreed": "decided",
    "agreement": "decided", "d": "decided",
    "action": "action", "action item": "action", "todo": "action",
    "task": "action", "a": "action",
    "open": "open", "question": "open", "open question": "open",
    "unresolved": "open", "q": "open",
    "point": "point", "fact": "point", "figure": "point", "note": "point",
    "info": "point", "p": "point",
}
# The points a rebuild may NOT drop. A question gets answered and a passing
# point gets superseded, so the model may let those go; a decision stays made
# and an action stays owed until the meeting says otherwise.
_STICKY = frozenset({"decided", "action"})

_ID_RE = re.compile(r"[^a-z0-9_-]")
_WORD_RE = re.compile(r"[A-Za-z0-9]+")
_STOP = frozenset(
    "the and for with from that this these those into onto about over under "
    "what when where which who whom whose how why are was were will would "
    "should could can not but our out its has have had been being any all "
    "per via now then than they them their there here".split()
)


# ---- Prompts -----------------------------------------------------------------

_MAP_SCHEMA_HINT = (
    "Respond with ONLY a JSON object of this shape, one subject per line:\n"
    '{"subjects": [\n'
    '{"id": "s1", "title": "short subject", "visits": [0, 38], "points": ['
    '{"kind": "decided|action|open|point", "text": "the point", '
    '"short": "four words", "at": 41}]}\n'
    "]}\n"
    'Add "who", "link" and "merged" to an object only when they have '
    "something in them."
)

MAP_SYSTEM_PROMPT = (
    "You are keeping a live MAP of a meeting that is STILL IN PROGRESS. It is "
    "shown on a TV in the room. The map is a timeline: the SUBJECTS the "
    "meeting has discussed, the minute it turned to each one, and the few "
    "points about each that matter most.\n\n"
    "You are given the map as it stood at an earlier minute, and a rough "
    "machine transcript of what has been said since, with [mm] minute "
    "markers. Return the WHOLE map as it should stand now.\n\n"
    "Subjects:\n"
    "- Keep every subject already on the map, with its id, title and visits. "
    "You may improve a title. If two subjects turn out to be the same one, "
    "list it once and put the other id in \"merged\".\n"
    "- A subject is something the meeting spent real time on, not a passing "
    "remark. Title: 2 to 5 words.\n"
    "- \"visits\": the minute the meeting turned to the subject, plus one more "
    "minute each time it came BACK to it after other subjects. Take minutes "
    "from the [mm] markers.\n"
    "- A new subject gets a new id: the next unused s-number. Never give a new "
    "subject an id that is already on the map.\n"
    # The answer budget is sized for this many (full_map_answer): a map at
    # the cap that grew past it was cut off at every rebuild.
    f"- At most {MAX_SUBJECTS} subjects. If there would be more, leave out the "
    "oldest ones with nothing decided.\n\n"
    "Points, at most 3 per subject, the ones someone walking in would most "
    "need:\n"
    "- decided: something the meeting agreed.\n"
    "- action: something someone will do; put the person in \"who\".\n"
    "- open: a question still unanswered.\n"
    "- point: a fact or figure that matters.\n"
    "When a question gets answered, replace it with what was decided or "
    "found. Keep earlier decisions and actions.\n"
    "- \"text\": under 12 words, plain words. \"short\": the same in 4 words "
    "or fewer. \"link\": the id of ANOTHER subject this point ties to, or "
    "\"\". \"at\": the minute it was said.\n\n"
    "Use ONLY what is on the map and in the transcript. Never invent "
    "subjects, points, names, figures or decisions. " + _MAP_SCHEMA_HINT
)

NOW_SYSTEM_PROMPT = (
    "You are writing the NOW line for a meeting that is STILL IN PROGRESS: one "
    "line on a TV in the room saying what is being discussed at this moment.\n\n"
    "You are given the subjects already on the meeting's map and a rough "
    "machine transcript of the last few minutes. Read the END of the "
    "transcript: what is the room discussing right now?\n\n"
    "- subject: the id of the listed subject it belongs to, or \"\" if it is "
    "none of them.\n"
    "- title: that subject's title, or a 2 to 5 word title for a new one.\n"
    "- gist: what is being said about it, 8 words or fewer, plain words. For "
    "example: \"Who approves when a manager is out\".\n"
    "If the last minutes are small talk, a break or silence, return an empty "
    "gist.\n\n"
    "Use ONLY what is in the transcript. Never invent names, figures or "
    "decisions. Respond with ONLY a JSON object of this exact shape:\n"
    '{"subject": "s2", "title": "short subject", "gist": "what is being said now"}'
)


# ---- Small helpers -----------------------------------------------------------

# The fewest characters of new speech a rebuild is worth asking with, and the
# smallest copy of the previous map worth sending. Below these the context
# window is simply too small for the map (the save-time check refuses it).
MIN_EXCERPT_CHARS = 2000
MIN_PREVIOUS_CHARS = 1000
# The attendee line, in units: names help the model spell who does what, but
# fifty long names were enough to push a small context window over.
_ATTENDEE_UNITS = 600
_ATTENDEE_NAME_CHARS = 40


def units(text: str) -> int:
    """How much of the context window ``text`` takes, in ASCII characters.

    The budget below is counted in ASCII characters (three to a token), but a
    non-ASCII character is about a token on its own (``_ollama.estimate_tokens``)
    — so it counts three here. Counting characters instead let a meeting held
    in French or Chinese overflow the window, and Ollama drops the START of an
    overlong prompt: the instructions and the map to keep."""
    return len(text) + 2 * sum(1 for ch in text if ord(ch) >= 128)


def tail_within(text: str, budget: int) -> str:
    """The END of ``text``, as much of it as fits ``budget`` units."""
    if units(text) <= budget:
        return text
    used = 0
    start = len(text)
    while start > 0:
        cost = 1 if ord(text[start - 1]) < 128 else 3
        if used + cost > budget:
            break
        used += cost
        start -= 1
    return text[start:]


def prompt_budget(settings: Settings, max_excerpt: int | None = None) -> tuple[int, int]:
    """(excerpt, previous map) budgets that fit the context window, in
    ``units`` — ASCII characters, with a non-ASCII character counting three.

    ``max_excerpt`` replaces LIVE_MAP_EXCERPT_CHARS as the excerpt's ceiling
    (the route's tolerance for a laptop sending more than it was told).

    The rebuild is one prompt, never chunked: the previous map and the new
    speech go in whole, beside the answer's reserved tokens. Their settings are
    sized for the default 32k window, and Ollama does not refuse a prompt that
    is too long — it drops the START of it, which is the instructions and the
    map the model was meant to keep. So both shrink to fit NUM_CTX here: the
    previous map keeps its share first (losing it is what un-happens history),
    and the excerpt gets the rest. The laptop is told the excerpt size
    (/live/config ``windowChars``), so a smaller excerpt means it catches up
    over more rebuilds, never that speech is skipped.
    """
    tokens = (
        int(settings.NUM_CTX)
        - int(settings.LIVE_MAP_REBUILD_NUM_PREDICT)
        - _ollama.PROMPT_OVERHEAD_TOKENS
    )
    chars = max(0, tokens) * _ollama.ASCII_CHARS_PER_TOKEN
    excerpt_cap = int(settings.LIVE_MAP_EXCERPT_CHARS if max_excerpt is None else max_excerpt)
    previous = max(MIN_PREVIOUS_CHARS, min(int(settings.LIVE_MAP_PREVIOUS_CHARS), chars // 3))
    excerpt = max(MIN_EXCERPT_CHARS, min(excerpt_cap, chars - previous))
    return excerpt, previous


# Slack for the estimate's rounding (it floors each part separately).
_FIT_MARGIN_TOKENS = 8


def _attendee_line(attendees: list[str]) -> str:
    """The attendees for the prompt, within _ATTENDEE_UNITS; any past it are
    counted, not listed."""
    names = [_clean_text(a, _ATTENDEE_NAME_CHARS) for a in attendees]
    names = [n for n in names if n]
    if not names:
        return "(not listed)"
    kept: list[str] = []
    used = 0
    for n in names:
        cost = units(n) + 2
        if used + cost > _ATTENDEE_UNITS:
            break
        kept.append(n)
        used += cost
    rest = len(names) - len(kept)
    return ", ".join(kept) + (f", and {rest} more" if rest else "")


def full_map_answer() -> str:
    """A rebuild's answer with the map at every cap: MAX_SUBJECTS subjects
    holding MAX_CHAPTERS visits between them, each with three decisions that
    have an owner and a link, every field as long as the prompt allows. What
    LIVE_MAP_REBUILD_NUM_PREDICT has to hold (see ANSWER_TEXT_CHARS)."""
    lines = []
    extra = MAX_CHAPTERS - MAX_SUBJECTS
    for i in range(MAX_SUBJECTS):
        visits = [100 + i, 200 + i] if i < extra else [100 + i]
        points = [
            {
                "kind": "decided",
                # Distinct, or rules 3 and 6 would fold them into one.
                "text": (f"p{i:02d}{k} " + "x" * ANSWER_TEXT_CHARS)[:ANSWER_TEXT_CHARS],
                "short": "y" * ANSWER_SHORT_CHARS,
                "who": "w" * 12,
                "link": f"s{MAX_SUBJECTS - i if MAX_SUBJECTS - i != i + 1 else 1}",
                "at": 100 + i,
            }
            for k in range(MAX_POINTS_PER_SUBJECT)
        ]
        lines.append(json.dumps({
            "id": f"s{i + 1}", "title": (f"t{i:02d} " + "t" * ANSWER_TITLE_CHARS)[:ANSWER_TITLE_CHARS],
            "visits": visits, "points": points,
        }))
    return '{"subjects": [\n' + ",\n".join(lines) + "\n]}"


def full_map_answer_tokens() -> int:
    """full_map_answer() as the budget counts it."""
    return _ollama.estimate_tokens(full_map_answer())


def map_timeout_sec(settings: Settings) -> int:
    """Server-side budget for one rebuild. The laptop adds its margin to this."""
    return max(MAP_TIMEOUT_FLOOR_SEC, int(settings.LIVE_TIMEOUT_SEC))


def _clean_text(value, limit: int) -> str:
    """One line, no markdown emphasis, cut at a word boundary."""
    if value is None or isinstance(value, (dict, list)):
        return ""
    text = " ".join(str(value).replace("**", "").split())
    if len(text) <= limit:
        return text
    cut = text[: limit + 1].rsplit(" ", 1)[0].rstrip(",;:-–— ")
    return (cut or text[:limit]) + "…"


def _clean_id(value) -> str:
    if value is None or isinstance(value, (dict, list)):
        return ""
    return _ID_RE.sub("", str(value).strip().casefold())[:_ID_CHARS]


# A visit this far past the newest minute marker is not a rounding slip but
# a number the model made up: clamped to "now" it drew a chapter — a "back
# to" mark on the current line — that nobody spoke.
_FUTURE_SLACK_MIN = 1


def _minute(value, hi: int, *, drop_future: bool = False):
    """A minute of the meeting, clamped to [0, hi], or None if not a number
    (or, with ``drop_future``, if it is past ``hi`` by more than a slip)."""
    if isinstance(value, bool):
        return None
    try:
        m = int(round(float(value)))
    except (TypeError, ValueError, OverflowError):
        return None
    if drop_future and m > hi + _FUTURE_SLACK_MIN:
        return None
    return max(0, min(hi, m))


def _words(text: str) -> set[str]:
    """The significant words of a title or point, roughly singularised.

    Short words are noise ("of", "to") EXCEPT two-letter capitals and anything
    with a digit in it: "ED staffing" and "OR staffing" are two subjects, and
    "Ward 4B" and "Ward 5B", or Q1 and Q2, two different things. Dropping them
    made each pair one subject and merged their decisions.
    """
    out = set()
    for token in _WORD_RE.findall(text):
        w = token.casefold()
        acronym = len(token) == 2 and token.isupper()
        has_digit = any(ch.isdigit() for ch in w)
        if not acronym and not has_digit and (w in _STOP or len(w) < 3):
            continue
        if len(w) > 3 and w.endswith("s") and not w.endswith("ss"):
            w = w[:-1]
        out.add(w)
    return out


def _labels(text: str) -> set[str]:
    """What tells two wards, units or quarters apart: words with a digit in
    them ("4B", "Q1") and two-letter capitals ("ED", "OR")."""
    out = set()
    for token in _WORD_RE.findall(text):
        if any(ch.isdigit() for ch in token) or (len(token) == 2 and token.isupper()):
            out.add(token.casefold())
    return out


def _same_title(a: str, b: str, *, strict: bool = False) -> bool:
    """Do two titles name the same subject? They must share MORE than half of
    the shorter title's significant words. One shared word is not enough:
    "Coverage review" and "Pharmacy review" share "review" and are two
    subjects, and calling them one would let a reused id carry a new subject
    over an old one (rule 2). Nor is any amount when both name a ward, a unit
    or a quarter and not the same one: "Ward 4B staffing" and "Ward 5B
    staffing", "ED nurse staffing" and "OR nurse staffing".

    ``strict`` is for a title that is the only sign: a reused id with no
    shared visit, or a Now line. Then each having a word the other lacks
    makes them two ("Pharmacy budget review" / "Nursing budget review"); one
    that only adds to the other ("Holiday coverage plan") is still the same. A
    genuine rename usually keeps the subject's visits as well, and a shared
    visit is the other way a reused id keeps its subject."""
    wa, wb = _words(a), _words(b)
    if not wa or not wb:
        return False
    la, lb = _labels(a), _labels(b)
    if la and lb and la != lb:
        return False
    if strict and _unmatched(wa, wb) and _unmatched(wb, wa):
        return False
    return len(wa & wb) * 2 > min(len(wa), len(wb))


def _numbers(words: set[str]) -> set[str]:
    return {w for w in words if any(ch.isdigit() for ch in w)}


# "not", "no" and friends are stop words for every other purpose, but they
# are the whole difference between "Approve overtime" and "Do not approve
# overtime".
_NEGATION_RE = re.compile(
    r"\b(?:not|no|never|without|cannot|nor|none|neither)\b|n['\u2019]t\b", re.IGNORECASE
)
# Points whose wording carries the record: one different word in them is a
# different decision, action or question, not the same one reworded.
_EXACTING = frozenset({"decided", "action", "open"})
# Matched as one word by _same_stem: the most letters a word may add to the
# other ("approve"/"approved", "staff"/"staffing"), and the fewest it must
# share. "weekday"/"weekend" share four, "transfer"/"transport" five of eight.
_STEM_SLACK = 3
_STEM_MIN = 5


def _same_stem(a: str, b: str) -> bool:
    if a == b:
        return True
    shorter = min(len(a), len(b))
    common = 0
    for x, y in zip(a, b):
        if x != y:
            break
        common += 1
    return common >= max(_STEM_MIN, shorter - (_STEM_SLACK - 1))


def _unmatched(words: set[str], others: set[str]) -> set[str]:
    return {w for w in words if not any(_same_stem(w, o) for o in others)}


def _negated(text: str) -> bool:
    return bool(_NEGATION_RE.search(text))


def _same_point(a: str, b: str, *, exacting: bool = False) -> bool:
    """Are two points the same point, reworded?

    Never when their numbers differ ("covers Dec 24" and "covers Dec 26"), and
    never when one says "not" and the other does not ("Approve overtime" and
    "Do not approve overtime"): those are two decisions, however many other
    words they share.

    ``exacting`` is for decisions, actions and open questions. One different
    significant word makes them two: "on weekdays" and "on weekends", "Tom
    covers" and "Maria covers". They are the same point only when one says
    everything the other does (allowing "approve"/"approved"), so a restated
    decision with a detail added still folds into one (the later is kept: see
    _dedupe_points). Plain points are looser
    — mostly the same words is the same fact — because a duplicated fact costs
    room on the TV and loses nothing.
    """
    wa, wb = _words(a), _words(b)
    if not wa or not wb:
        return a.casefold().strip() == b.casefold().strip()
    if _numbers(wa) != _numbers(wb):
        return False
    if _negated(a) != _negated(b):
        return False
    if exacting:
        only_a, only_b = _unmatched(wa, wb), _unmatched(wb, wa)
        if only_a and only_b:
            return False
        small = wa if only_a == set() else wb
        return len(small) >= 2
    shared = wa & wb
    if len(shared) / len(wa | wb) >= 0.6:
        return True
    small = wa if len(wa) <= len(wb) else wb
    return len(small) >= 2 and small <= shared


def _as_list(value) -> list:
    if isinstance(value, list):
        return value
    if value is None or value == "":
        return []
    return [value]


# ---- Coercion ----------------------------------------------------------------

def _coerce_point(item, default_at: int, hi: int):
    if isinstance(item, str):
        item = {"text": item}
    if not isinstance(item, dict):
        return None
    text = _clean_text(item.get("text"), _TEXT_CHARS)
    if not text:
        return None
    kind = _KIND_ALIASES.get(str(item.get("kind") or "").strip().casefold(), "point")
    at = _minute(item.get("at"), hi)
    return MapPoint(
        kind=kind,
        text=text,
        short=_clean_text(item.get("short"), _SHORT_CHARS),
        who=_clean_text(item.get("who"), _WHO_CHARS),
        # Resolved against the final ids later; may arrive as an id or a title.
        link=_clean_text(item.get("link"), _TITLE_CHARS),
        at=default_at if at is None else at,
    )


def _coerce_proposals(parsed, hi: int) -> list[dict]:
    """The model's JSON -> plain subject records, defensively.

    Anything unusable is dropped rather than raised on: one confused subject
    costs that subject, never the rebuild.
    """
    raw = parsed.get("subjects") if isinstance(parsed, dict) else parsed
    if not isinstance(raw, list):
        return []
    out = []
    for item in raw[: MAX_SUBJECTS * 3]:
        if not isinstance(item, dict):
            continue
        visits = sorted(
            {m for m in (_minute(v, hi, drop_future=True) for v in _as_list(item.get("visits"))) if m is not None}
        )
        default_at = visits[-1] if visits else hi
        points = [
            p
            for p in (_coerce_point(x, default_at, hi) for x in _as_list(item.get("points"))[:12])
            if p is not None
        ]
        out.append(
            {
                "id": _clean_id(item.get("id")),
                "title": _clean_text(item.get("title"), _TITLE_CHARS),
                "visits": visits,
                "points": points,
                "merged": [m for m in (_clean_id(x) for x in _as_list(item.get("merged"))) if m],
            }
        )
    return out


def sanitize_map(m: TimelineMap | None, hi: int) -> TimelineMap:
    """A map that arrived from the laptop, made safe to reason about.

    The laptop only ever sends back what this server gave it, but it is still
    input: ids are cleaned and de-duplicated, minutes clamped, text cut, and
    the counts capped, so nothing downstream has to wonder.
    """
    if m is None:
        return TimelineMap()
    up_to = max(0, min(hi, int(m.upTo or 0)))
    seen: set[str] = set()
    subjects: list[MapSubject] = []
    # The newest end of the list, if it is long: _finish keeps the most
    # recently visited subjects, so those are the ones worth reading.
    for s in m.subjects[-MAX_SUBJECTS * 4:]:
        sid = _clean_id(s.id)
        title = _clean_text(s.title, _TITLE_CHARS)
        if not sid or sid in seen or not title:
            continue
        visits = sorted({v for v in (_minute(x, hi) for x in s.visits) if v is not None})
        points = []
        for p in s.points[: MAX_POINTS_PER_SUBJECT * 2]:
            text = _clean_text(p.text, _TEXT_CHARS)
            if not text:
                continue
            at = _minute(p.at, hi)
            points.append(
                MapPoint(
                    kind=p.kind if p.kind in KINDS else "point",
                    text=text,
                    short=_clean_text(p.short, _SHORT_CHARS),
                    who=_clean_text(p.who, _WHO_CHARS),
                    link=_clean_id(p.link),
                    at=0 if at is None else at,
                )
            )
        seen.add(sid)
        subjects.append(
            MapSubject(id=sid, title=title, visits=visits or [0], points=points)
        )
    return _finish(subjects, up_to)


# ---- Reconcile ---------------------------------------------------------------

def reconcile_map(
    previous: TimelineMap,
    parsed,
    up_to: int,
    *,
    shown: set[str] | None = None,
    report: dict | None = None,
) -> TimelineMap:
    """The model's rebuild, checked against the map it was given.

    ``previous`` is already sanitised. ``shown`` holds the ids of previous
    subjects whose POINTS were in the prompt (None means all of them): a
    subject the prompt listed without points keeps the points it had, because
    the model was never asked about them.

    The rules, each one a way a small model has been seen to go wrong or
    plainly could:

    1. Every previous subject survives. One the model left out comes back as
       it was, less any point the model moved into another subject; one the
       model named in another subject's ``merged`` is folded into that
       subject.
    2. A previous id reused for something unrelated (titles sharing no more
       than half of the shorter one's words, and no shared visit) is a NEW
       subject and gets a fresh id. Small models reach for ``s1`` every time.
    3. A subject whose title matches another's word for word is that subject,
       whatever id the model gave it. So is a newly-titled one that shares a
       visit with a previous subject the answer otherwise left out, and a
       point or most of its title as well: the model renamed it and gave it a
       new id too.
    4. Visits never un-happen, and new ones cannot be in the past: a new visit
       earlier than the previous rebuild's mark (less a little overlap) is
       dropped, because the model had no new speech from then. A new subject
       with nothing after that mark lands at the mark, unless its title is
       mostly an old subject's: then it is a copy, not news, and is dropped.
    5. Decisions and actions are sticky: one the model dropped comes back,
       unless the model put a new one of the same kind in that subject about
       the same thing (the same figures, most of the words): that is the old
       one reworded or overturned, and the new one stands. An open question
       or a plain point may go — answered or superseded — but a subject the
       model copied forward with no points at all keeps the ones it had.
    6. Reworded duplicates collapse to one, the more important kind winning
       — never two whose numbers differ, nor one with "not" and one without,
       nor two owners' decisions or actions (unless one names the other's
       owner: then it was handed on). Two decisions, actions or open
       questions that each have a word the other lacks are two ("weekdays" /
       "weekends", "Tom covers" / "Maria covers"); one that only adds detail
       to the other is the same, and keeps the detail. A subject keeps at most
       three points, most important first, then newest.
    7. A link must name another subject on the map.
    8. Adjacent visits to the same subject are one chapter, and the chapter and
       subject counts are capped so the second hour cannot outgrow the TV.
    """
    report = report if report is not None else {}
    since = min(int(previous.upTo or 0), up_to)
    floor = max(0, since - _SINCE_SLACK_MIN) if since else 0
    prev = {s.id: s for s in previous.subjects}
    shown = set(prev) if shown is None else set(shown)
    used = set(prev)

    proposals = _coerce_proposals(parsed, up_to)
    report["proposed"] = len(proposals)
    from_model = {id(pt) for p in proposals for pt in p["points"]}

    def fresh() -> str:
        n = 1
        while f"s{n}" in used:
            n += 1
        used.add(f"s{n}")
        return f"s{n}"

    result: dict[str, dict] = {}
    alias: dict[str, str] = {}
    merges: list[tuple[str, str]] = []
    renumbered: list[str] = []
    # Previous subjects the answer does not name at all — by id, by exact
    # title or in a "merged" list. Rule 1 would bring them back as they were;
    # one of them may instead be the subject the model renamed under a new id.
    named = {p["id"] for p in proposals} | {m for p in proposals for m in p["merged"]}
    named |= {
        sid for p in proposals for sid, old in prev.items()
        if _words(p["title"]) and _words(old.title) == _words(p["title"])
    }
    left_out = [sid for sid in prev if sid not in named]

    for p in proposals:
        pid, title = p["id"], p["title"]
        old = prev.get(pid)
        # Rule 3 comes first: a title word for word another subject's is that
        # subject, whatever id came with it. Checked after the same-id test,
        # a model that swapped two similar subjects' ids ("Holiday coverage"
        # and "Holiday coverage extras" share most words) swapped their
        # titles against their history.
        match = _by_exact_title(title, prev, result)
        if match is not None and match != pid:
            sid = match  # rule 3
        elif (
            old is not None
            and pid not in result
            and (not title or _same_title(old.title, title, strict=True) or set(old.visits) & set(p["visits"]))
        ):
            sid = pid  # the same subject, perhaps better named
        elif pid in result and title and _same_title(result[pid]["title"], title, strict=True):
            sid = pid  # listed twice; the two halves are combined below
        elif (renamed := _renamed_from(p, prev, left_out, result)) is not None:
            sid = renamed  # rule 3, second half
        else:
            if not title:
                continue  # a new subject with no title cannot be drawn
            if (
                since and p["visits"] and all(v < floor for v in p["visits"])
                and not any(pt.at >= floor for pt in p["points"])
                and any(_same_title(o.title, title) for o in prev.values())
            ):
                # Rule 4, second half: nothing in it is from the new speech
                # and its title is mostly an old subject's, so it is a copy
                # of something already on the map. (One that matches nothing
                # may be new speech with the minute wrong: it lands at the
                # mark below.)
                report.setdefault("past", []).append(title)
                continue
            if pid and pid not in used:
                sid = pid
                used.add(sid)
            else:
                sid = fresh()  # rule 2
                if pid:
                    renumbered.append(pid)
        if pid:
            alias.setdefault(pid, sid)
        entry = result.setdefault(
            sid, {"title": "", "visits": set(), "points": [], "pinned": []}
        )
        if title and not entry["title"]:
            entry["title"] = title
        old = prev.get(sid)
        if old is not None:
            entry["visits"].update(old.visits)
            if sid not in shown:
                # Rule 1, second half: points the model never saw stay put.
                entry["pinned"] = list(old.points)
        entry["visits"].update(v for v in p["visits"] if v >= floor)  # rule 4
        entry["points"].extend(p["points"])
        merges.extend((sid, m) for m in p["merged"])

    # Rule 1: merges first, then whatever is still missing comes back whole.
    folded: dict[str, str] = {}
    for into, gone in merges:
        if gone in prev and gone not in result and gone not in folded and gone != into:
            entry = result[into]
            entry["visits"].update(prev[gone].visits)
            entry["pinned"].extend(prev[gone].points)
            folded[gone] = into
    absorbed = list(folded)
    restored = []
    # What the model put on the map, by subject: a restored subject's point
    # that the model moved into another subject (a merge it did not declare)
    # stays where the model put it, rather than showing twice.
    given = [(sid, pt) for sid, e in result.items() for pt in e["points"]]
    for sid, old in prev.items():
        if sid in result or sid in folded:
            continue
        result[sid] = {
            "title": old.title,
            "visits": set(old.visits),
            "points": [],
            "pinned": [
                pt for pt in old.points
                if not any(
                    _same_point(pt.text, g.text, exacting=pt.kind in _EXACTING or g.kind in _EXACTING)
                    for other, g in given if other != sid
                )
            ],
        }
        restored.append(sid)
    restored_ids = set(restored)

    subjects: list[MapSubject] = []
    for sid, entry in result.items():
        old = prev.get(sid)
        title = entry["title"] or (old.title if old else "")
        if not title:
            continue
        visits = sorted(entry["visits"])
        if not visits:
            ats = [pt.at for pt in entry["points"] if pt.at >= floor]
            visits = [min(ats) if ats else max(floor, min(since, up_to))]
        # A restored subject already holds what it keeps (rule 1).
        seen = old is not None and sid in shown and sid not in restored_ids
        if seen and not entry["points"] and not entry["pinned"]:
            # Rule 5, last half: copied forward with no points at all is a
            # model that skipped them, not one that answered every question.
            entry["pinned"] = list(old.points)
        # Rule 5: the sticky points of what the model saw, after its own,
        # less any the model reworded or overturned.
        sticky = _superseded_out(
            [pt for pt in (old.points if seen else []) if pt.kind in _STICKY],
            entry["points"],
            old.points if seen else [],
        )
        points = _dedupe_points(entry["points"] + entry["pinned"] + sticky)
        subjects.append(MapSubject(id=sid, title=title, visits=visits, points=points))

    # Rule 7, against the final ids. The model's own points name subjects by
    # the model's ids (or titles), so they go through ``alias``; points carried
    # over from the previous map already hold final ids, and only a merge can
    # move what they point at.
    final_ids = {s.id for s in subjects}
    names = {**folded, **alias}
    by_title = {" ".join(sorted(_words(s.title))): s.id for s in subjects}
    for s in subjects:
        for pt in s.points:
            if id(pt) in from_model:
                pt.link = _resolve_link(pt.link, s.id, names, final_ids, by_title)
            else:
                target = folded.get(pt.link, pt.link)
                pt.link = target if target in final_ids and target != s.id else ""

    report["restored"] = restored
    report["renumbered"] = renumbered
    report["merged"] = absorbed
    return _finish(subjects, up_to, fresh_from=floor if since else None)


def _by_exact_title(title: str, prev: dict, result: dict):
    """The id of the subject with exactly this title's words: one already
    taken by an earlier proposal (the model listed it twice), else a previous
    one the model gave a new id. Two subjects with one title would read as one
    on the TV anyway."""
    words = _words(title)
    if not words:
        return None
    for sid, entry in result.items():
        if _words(entry["title"] or (prev[sid].title if sid in prev else "")) == words:
            return sid
    for sid, old in prev.items():
        if sid not in result and _words(old.title) == words:
            return sid
    return None


def _renamed_from(p: dict, prev: dict, left_out: list[str], result: dict):
    """The previous subject a newly-titled proposal is, renamed: one the
    answer otherwise left out, that it shares a visit with AND either a point
    or most of its title.

    A small model asked to "improve a title" sometimes hands the subject a new
    id as well ("Holiday coverage" s1 coming back as "Christmas staffing plan"
    s3, same minute, same decision; "Contract labor costs" coming back as
    "Agency and contract labor" with no points at all). Without this, rule 1
    restores the old subject beside the new one, and the TV shows it twice.
    A shared minute alone is weak — two subjects can start in the same
    minute — so it takes a second sign."""
    visits = set(p["visits"])
    for sid in left_out:
        old = prev[sid]
        if sid in result or not visits & set(old.visits):
            continue
        if _same_title(old.title, p["title"]):
            return sid
        for pt in p["points"]:
            for op in old.points:
                exacting = pt.kind in _EXACTING or op.kind in _EXACTING
                if _same_point(pt.text, op.text, exacting=exacting):
                    return sid
    return None


def _about_same(a: str, b: str) -> bool:
    """Is ``b`` the model's new word on what ``a`` recorded: the same decision
    reworded, or overturned? The same figures, and more than half of the
    shorter's significant words in common. "Not" is not counted either way,
    because it is the whole of an overturn ("Tom covers the Dec 25 night" →
    "Tom will not cover Dec 25; Ana will")."""
    wa, wb = _words(a), _words(b)
    if not wa or not wb or _numbers(wa) != _numbers(wb):
        return False
    shared = min(len(wa - _unmatched(wa, wb)), len(wb - _unmatched(wb, wa)))
    return shared * 2 > min(len(wa), len(wb))


def _superseded_out(sticky: list[MapPoint], given: list[MapPoint], old_points: list[MapPoint]) -> list[MapPoint]:
    """Rule 5's exception: the sticky points that still come back.

    A sticky point the model left out is dropped when the model put, in the
    same subject, a NEW point of the same kind (one that is none of the old
    points reworded) about the same thing. Otherwise a decision restated in
    other words showed twice, an overturned one stood beside the decision
    that replaced it, and either pushed a third decision off the map. Each
    new point stands in for one old point at most."""
    def restated(pt: MapPoint, others: list[MapPoint]) -> bool:
        return any(
            _same_point(pt.text, o.text, exacting=pt.kind in _EXACTING or o.kind in _EXACTING)
            for o in others
        )

    new = [g for g in given if g.kind in _STICKY and not restated(g, old_points)]
    keep = []
    for pt in sticky:
        if restated(pt, given):
            keep.append(pt)  # the model kept it; rule 6 folds the two
            continue
        match = next((g for g in new if g.kind == pt.kind and _about_same(pt.text, g.text)), None)
        if match is None:
            keep.append(pt)
        else:
            new.remove(match)
    return keep


def _resolve_link(raw: str, own: str, alias: dict, final_ids: set, by_title: dict) -> str:
    if not raw:
        return ""
    rid = _clean_id(raw)
    target = alias.get(rid) or (rid if rid in final_ids else None)
    if target is None:
        target = by_title.get(" ".join(sorted(_words(raw))))
    return target if target and target != own and target in final_ids else ""


def _dedupe_points(points: list[MapPoint]) -> list[MapPoint]:
    """Rule 6: collapse rewordings, keep the three that matter most, then put
    them back in the order they were said."""
    kept: list[MapPoint] = []
    owned = ("decided", "action")
    for pt in points:
        for i, k in enumerate(kept):
            if (
                pt.kind in owned and k.kind in owned and pt.who and k.who
                and pt.who.casefold() != k.who.casefold()
                # ...unless one names the other's owner: "Ana covers the Dec
                # 25 night instead of Tom" is Tom's decision handed on.
                and not _words(k.who) & _words(pt.text)
                and not _words(pt.who) & _words(k.text)
            ):
                continue  # Dev's action and Maria's action are two actions
            exacting = pt.kind in _EXACTING or k.kind in _EXACTING
            if _same_point(pt.text, k.text, exacting=exacting):
                # The weightier kind wins (an answered question becomes its
                # decision); between equals, the later one, so a decision
                # restated with a detail added keeps the detail.
                if _PRIORITY[pt.kind] < _PRIORITY[k.kind] or (
                    pt.kind == k.kind and pt.at > k.at
                ):
                    kept[i] = pt
                break
        else:
            kept.append(pt)
    kept.sort(key=lambda pt: (_PRIORITY[pt.kind], -pt.at))
    return sorted(kept[:MAX_POINTS_PER_SUBJECT], key=lambda pt: pt.at)


def chapters(subjects: list[MapSubject]) -> list[tuple[int, str]]:
    """The timeline: one (minute, subject id) per visit, in order, with a
    visit that directly follows a visit to the same subject folded into it.

    Two visits in the same minute are ordered by their subjects' first visit,
    then id — never by the order the subjects happen to be listed in. A model
    that only listed the same subjects in another order could otherwise put
    two visits to one subject side by side, and the return visit between them
    would fold away (rule 4: visits never un-happen)."""
    stable = sorted(subjects, key=lambda s: (min(s.visits) if s.visits else 0, s.id))
    order = {s.id: i for i, s in enumerate(stable)}
    visits = sorted((m, order[s.id], s.id) for s in subjects for m in s.visits)
    out: list[tuple[int, str]] = []
    for m, _, sid in visits:
        if out and out[-1][1] == sid:
            continue
        out.append((m, sid))
    return out


def _finish(subjects: list[MapSubject], up_to: int, *, fresh_from: int | None = None) -> TimelineMap:
    """Rule 8: normalise visits to chapters, cap, and order by first visit.

    ``fresh_from`` is the minute this rebuild's new speech starts. A subject
    visited since then, and above all the one being discussed now, is never
    the one the cap drops while anything older is left to drop: the "nothing
    decided goes first" preference would otherwise throw out the subject the
    room is in the middle of, because nothing has been decided in it YET.
    """
    subjects = [s for s in subjects if s.visits]

    def weight(s: MapSubject) -> int:
        return 0 if any(p.kind in _STICKY for p in s.points) else 1

    def droppable(pool: list[MapSubject]) -> list[MapSubject]:
        latest = max(max(s.visits) for s in pool)
        old = [s for s in pool if max(s.visits) < latest]
        if fresh_from is not None:
            older = [s for s in old if max(s.visits) < fresh_from]
            if older:
                return older
        return old or pool

    def drop_one(pool: list[MapSubject]) -> None:
        # The subject whose LATEST visit is oldest goes first, and one with
        # nothing decided or owed goes before one with.
        pool.remove(min(droppable(pool), key=lambda s: (-weight(s), max(s.visits))))

    while len(subjects) > MAX_SUBJECTS:
        drop_one(subjects)

    while True:
        chs = chapters(subjects)
        for s in subjects:
            s.visits = [m for m, sid in chs if sid == s.id]
        if len(chs) <= MAX_CHAPTERS:
            break
        latest = {}
        for i, (_, sid) in enumerate(chs):
            latest[sid] = i
        older = [i for i, (_, sid) in enumerate(chs) if latest[sid] != i]
        if older:
            m, sid = chs[older[0]]
            subj = next(s for s in subjects if s.id == sid)
            subj.visits = [v for v in subj.visits if v != m]
        else:
            drop_one(subjects)

    subjects.sort(key=lambda s: (min(s.visits), s.id))
    ids = {s.id for s in subjects}
    for s in subjects:
        for pt in s.points:
            if pt.link not in ids or pt.link == s.id:
                pt.link = ""
    return TimelineMap(subjects=subjects, upTo=up_to)


# ---- The prompt's copy of the previous map -------------------------------------

def _point_json(p: MapPoint) -> dict:
    out = {"kind": p.kind, "text": p.text}
    for key in ("short", "who", "link"):
        if getattr(p, key):
            out[key] = getattr(p, key)
    out["at"] = p.at
    return out


def render_previous(previous: TimelineMap, budget: int) -> tuple[str, set[str]]:
    """The previous map for the prompt, one subject per line, within budget.

    Every subject is listed with its id, title and visits — that is the
    timeline, and it is bounded by MAX_SUBJECTS. Points are included for the
    most recently visited subjects first, for as many as fit in ``budget``;
    the rest are listed without points and keep the ones they have (see
    ``shown`` in reconcile_map). Bounded by subject count, never by meeting
    length.
    """
    if not previous.subjects:
        return "", set()
    recency = sorted(previous.subjects, key=lambda s: max(s.visits or [0]), reverse=True)
    bare = {
        s.id: json.dumps({"id": s.id, "title": s.title, "visits": s.visits}, ensure_ascii=False)
        for s in previous.subjects
    }
    total = sum(units(line) + 1 for line in bare.values())
    lines = dict(bare)
    shown: set[str] = set()
    for s in recency:
        full = json.dumps(
            {"id": s.id, "title": s.title, "visits": s.visits,
             "points": [_point_json(p) for p in s.points]},
            ensure_ascii=False,
        )
        extra = units(full) - units(bare[s.id])
        if total + extra > budget:
            continue
        lines[s.id] = full
        total += extra
        shown.add(s.id)
    return "\n".join(lines[s.id] for s in previous.subjects), shown


# ---- The two asks ------------------------------------------------------------

async def run_map(
    window_text: str,
    attendees: list[str],
    previous: TimelineMap,
    up_to: int,
    settings: Settings,
    *,
    report: dict | None = None,
) -> TimelineMap:
    """Rebuild the meeting map from the previous one and what was said since.

    ``window_text`` carries ``[mm]`` minute markers (the laptop adds them).
    ``previous`` is sanitised here, and the answer is reconciled against it
    before it is returned, so the caller only ever sees a map that kept its
    history. ``report``, if given, is filled with what reconciling had to do
    (the dashboard's test shows it).
    """
    previous = sanitize_map(previous, up_to)
    since = previous.upTo
    attendee_line = _attendee_line(attendees)
    _, previous_chars = prompt_budget(settings)
    text, shown = render_previous(previous, previous_chars)
    if text:
        map_block = f"MAP AS IT STOOD AT MINUTE {since} (one subject per line):\n{text}"
        if shown != {s.id for s in previous.subjects}:
            map_block += (
                "\n(Subjects listed without points keep the points they "
                "already have. Give them an empty points array unless the "
                "transcript adds to them.)"
            )
    else:
        map_block = "MAP SO FAR: (empty — this is the first build of the map)"
    head = (
        f"Attendees: {attendee_line}\n"
        f"The meeting is now at minute {up_to}.\n\n"
        f"{map_block}\n\n"
        f"What has been said since minute {since}: a PARTIAL, ROUGH live "
        "transcript, machine-transcribed, so names may be misspelled. [mm] "
        "marks the minute.\n\n"
    )
    # The last word on fitting. prompt_budget sizes the parts for typical
    # maps, but every subject's title always goes in, and titles in another
    # script cost three times as much: at a small NUM_CTX that was enough to
    # overflow, and Ollama drops the START of an overlong prompt — the
    # instructions and the map. Measured here as the model will be charged,
    # any excess comes out of the OLDEST speech instead.
    room = (
        int(settings.NUM_CTX)
        - int(settings.LIVE_MAP_REBUILD_NUM_PREDICT)
        - _ollama.estimate_tokens(MAP_SYSTEM_PROMPT)
        - _ollama.estimate_tokens(head)
        - _FIT_MARGIN_TOKENS
    )
    if _ollama.estimate_tokens(window_text) > room:
        before = len(window_text)
        window_text = tail_within(window_text, max(0, room) * _ollama.ASCII_CHARS_PER_TOKEN)
        log.warning(
            "Map rebuild: the excerpt was cut from %d to %d characters to fit NUM_CTX=%s",
            before, len(window_text), settings.NUM_CTX,
        )
    user_prompt = head + window_text
    timeout = httpx.Timeout(float(map_timeout_sec(settings)), connect=5.0)
    async with httpx.AsyncClient(timeout=timeout) as client:
        parsed = await _ollama.chat_json(
            client, settings, MAP_SYSTEM_PROMPT, user_prompt,
            num_predict=settings.LIVE_MAP_REBUILD_NUM_PREDICT,
            temperature=settings.EXTRACT_TEMPERATURE,
            model=settings.live_model,
            keep_alive=settings.live_keep_alive,
        )
    result = reconcile_map(previous, parsed, up_to, shown=shown, report=report)
    if report is not None and (report.get("restored") or report.get("renumbered")):
        log.info(
            "Map rebuild reconciled: restored %s, renumbered %s",
            report.get("restored"), report.get("renumbered"),
        )
    return result


def reconcile_now(parsed, subjects: list[dict]) -> NowLine:
    """The model's Now line, with its subject checked against the map's."""
    if not isinstance(parsed, dict):
        return NowLine()
    gist = _clean_text(parsed.get("gist"), _GIST_CHARS)
    if not gist:
        return NowLine()
    known = {s["id"]: s["title"] for s in subjects if s.get("id") and s.get("title")}
    sid = _clean_id(parsed.get("subject"))
    title = _clean_text(parsed.get("title"), _TITLE_CHARS)
    words = _words(title)
    exact = next((k for k, t in known.items() if words and _words(t) == words), None)
    if exact is not None:
        return NowLine(subject=exact, title=known[exact], gist=gist)
    if sid in known and (not title or _same_title(known[sid], title, strict=True)):
        return NowLine(subject=sid, title=known[sid], gist=gist)
    # An unknown id, or a known one reused for an unrelated title (the same
    # small-model habit reconcile_map guards against): not on the map yet.
    return NowLine(subject="", title=title, gist=gist)


async def run_now(
    window_text: str,
    attendees: list[str],
    subjects: list[dict],
    settings: Settings,
) -> NowLine:
    """What the meeting is discussing right now, in one line."""
    # The same bounded line as the rebuild's: the route caps how many names,
    # not how long they are.
    attendee_line = _attendee_line(attendees)
    listed = "\n".join(f'{s["id"]}: {s["title"]}' for s in subjects) or "(none yet)"
    user_prompt = (
        f"Attendees: {attendee_line}\n\n"
        f"SUBJECTS ON THE MAP:\n{listed}\n\n"
        "The last few minutes, as a PARTIAL, ROUGH live transcript "
        "(machine-transcribed; names may be misspelled):\n\n"
        f"{window_text}"
    )
    async with httpx.AsyncClient(timeout=_live_timeout(settings)) as client:
        parsed = await _ollama.chat_json(
            client, settings, NOW_SYSTEM_PROMPT, user_prompt,
            num_predict=NOW_NUM_PREDICT,
            temperature=settings.EXTRACT_TEMPERATURE,
            model=settings.live_model,
            keep_alive=settings.live_keep_alive,
        )
    return reconcile_now(parsed, subjects)
