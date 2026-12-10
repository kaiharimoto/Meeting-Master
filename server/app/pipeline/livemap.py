"""The meeting map, mid-meeting: POST /live/map and POST /live/now.

The map is a TIMELINE: the subjects the meeting has discussed, the minutes at
which it turned to each one (and came back to it), and the few points about
each that matter most. It hangs on a TV in the room, so it is read from across
the room by people who were there, and by people who walked in late.

Two asks, on two cadences (and the laptop's closing rebuild at Stop, which
is an ordinary rebuild here):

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
from ..models import MapPoint, MapStretch, MapSubject, NowLine, TimelineMap
from . import _ollama, mapterms
from .extract import _live_timeout

log = logging.getLogger(__name__)

# ---- Limits ------------------------------------------------------------------
# What a TV column can show, and what keeps the prompt bounded by how many
# subjects a meeting has rather than by how long it has run.
MAX_POINTS_PER_SUBJECT = 3
MAX_SUBJECTS = 16
MAX_CHAPTERS = 24
# Named stretches of the meeting (MapStretch): enough for a long meeting at
# three or four subjects a stretch, few enough to stay one line each on the TV.
MAX_STRETCHES = 8
_STRETCH_CHARS = 48
ANSWER_STRETCH_CHARS = 40
# What naming stretches adds to the map's system prompt, counted into the
# smallest NUM_CTX Save accepts (setup.routes._context_needs).
STRETCH_PROMPT_TOKENS = 64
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
# Two visits this close are one, copied forward a minute or two out (rule 3):
# the laptop rounds [mm] markers, and a small model copies them loosely.
_NEAR_MIN = 2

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
    '],\n"stretches": [{"at": 0, "name": "a few words"}]}\n'
    'Add "who", "link" and "merged" to an object only when they have '
    "something in them."
)

MAP_SYSTEM_PROMPT = (
    "You are keeping a live MAP of a meeting that is STILL IN PROGRESS. It is "
    "shown on a TV in the room. The map is a timeline: the SUBJECTS the "
    "meeting has discussed, the minute it turned to each one, and the few "
    "points about each that matter most.\n\n"
    "You are given the map as it stood at an earlier minute, and a rough "
    "machine transcript of what has been said since. Return the WHOLE map as "
    "it should stand now.\n\n"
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
    "Replace a question once answered, or a decision once changed or called "
    "off, with what was said. Keep earlier decisions and actions.\n"
    "- \"text\": under 12 words, plain words. \"short\": the same in 4 words "
    "or fewer. \"link\": the id of ANOTHER subject this point ties to, or "
    "\"\". \"at\": the minute it was said.\n\n"
    # Short on purpose: the smallest NUM_CTX Save accepts has little slack.
    "Stretches: name each run of related subjects, in order, in 3 to 6 "
    "words; \"at\" is its first visit. Never rename earlier ones.\n\n"
    "Use ONLY what is on the map and in the transcript. Never invent "
    "subjects, points, names, figures or decisions. " + _MAP_SCHEMA_HINT
)

# The map printed in the notes (v0.26.0): the same rebuild, read over the FINAL
# transcript after the meeting, a stretch at a time, so every rule that keeps
# the live map honest (reconcile_map) keeps this one honest too. Only the
# framing differs: the meeting is over, the transcript is the corrected one,
# and the notes' own decisions and actions are given so the map says them in
# the notes' words.
FINAL_MAP_SYSTEM_PROMPT = (
    "You are building the MAP of a meeting that has ENDED, for its printed "
    "notes. The map is a timeline: the SUBJECTS the meeting discussed, the "
    "minute it turned to each one, and the few points about each that matter "
    "most.\n\n"
    "You read the meeting's final transcript in order, a stretch at a time. "
    "You are given the map as it stood at the end of the stretch before, and "
    "the next stretch. Return the WHOLE map as it should stand now.\n\n"
    "When the stretch says one of the decisions or actions listed under "
    "NOTES, use that item's words for the point's text.\n\n"
    + MAP_SYSTEM_PROMPT[MAP_SYSTEM_PROMPT.index("Subjects:\n"):]
)
# How much of the final transcript one rebuild reads. Larger than the live
# excerpt (a meeting's worth of ten-minute rebuilds would be a long wait after
# Start AI), and still within prompt_budget, which shrinks it to fit NUM_CTX.
FINAL_EXCERPT_CHARS = 24000
# The notes block: decisions and actions, one line each, within this many units.
_NOTES_UNITS = 3000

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
                # The prompt sets no limit on a name; the server keeps 32.
                "who": "w" * _WHO_CHARS,
                "link": f"s{MAX_SUBJECTS - i if MAX_SUBJECTS - i != i + 1 else 1}",
                "at": 100 + i,
            }
            for k in range(MAX_POINTS_PER_SUBJECT)
        ]
        lines.append(json.dumps({
            "id": f"s{i + 1}", "title": (f"t{i:02d} " + "t" * ANSWER_TITLE_CHARS)[:ANSWER_TITLE_CHARS],
            "visits": visits, "points": points,
        }))
    stretches = [
        {"at": 100 + i, "name": (f"n{i} " + "n" * ANSWER_STRETCH_CHARS)[:ANSWER_STRETCH_CHARS]}
        for i in range(MAX_STRETCHES)
    ]
    return '{"subjects": [\n' + ",\n".join(lines) + '\n],\n"stretches": ' + json.dumps(stretches) + "}"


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


# Counts a meeting says in words, as the digits a model as often writes.
_DIGITS = {w: str(i) for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve".split())}
# Past forms no stem rule reaches: "Annual leave frozen for December" and
# "December leave freeze on hold" are about one freeze.
_IRREGULAR = {
    "frozen": "freeze", "froze": "freeze", "chosen": "choose", "chose": "choose",
    "bought": "buy", "paid": "pay", "kept": "keep", "taken": "take", "took": "take",
    "given": "give", "gave": "give", "written": "write", "wrote": "write",
    "sent": "send", "spent": "spend", "begun": "begin", "began": "begin",
}


def _words(text: str) -> set[str]:
    """The significant words of a title or point, roughly singularised.

    Short words are noise ("of", "to") EXCEPT two-letter capitals and anything
    with a digit in it: "ED staffing" and "OR staffing" are two subjects, and
    "Ward 4B" and "Ward 5B", or Q1 and Q2, two different things. Dropping them
    made each pair one subject and merged their decisions.
    """
    out = set()
    for token in _WORD_RE.findall(text):
        # "Two night porters" is "2 night porters": a figure either way.
        w = _DIGITS.get(token.casefold(), token.casefold())
        w = _IRREGULAR.get(w, w)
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


# The endings that make a word another form of the same one, for a word too
# short for the five shared letters: "hire"/"hired", "fund"/"funding".
_INFLECTIONS = ("ed", "ing")


# Words for the people of a field, which share the field's stem: "pharmacy" /
# "pharmacist", "surgery" / "surgeon", "radiography" / "radiographer".
# "Pharmacy gets two new pharmacists" and "Radiology gets two new
# pharmacists" are two decisions.
_PERSON_RE = re.compile(r"(?:ist|ian|eon|grapher)s?$")


def _same_stem(a: str, b: str) -> bool:
    if a == b:
        return True
    if bool(_PERSON_RE.search(a)) != bool(_PERSON_RE.search(b)):
        return False
    short, long_ = sorted((a, b), key=len)
    end = long_[len(short):]
    if long_.startswith(short) and (end in _INFLECTIONS or (end == "d" and short.endswith("e"))):
        return True
    if short.endswith("e") and long_ == f"{short[:-1]}ing":
        return True  # "hire" / "hiring", "close" / "closing"
    shorter = len(short)
    common = 0
    for x, y in zip(a, b):
        if x != y:
            break
        common += 1
    return common >= max(_STEM_MIN, shorter - (_STEM_SLACK - 1))


def _unmatched(words: set[str], others: set[str]) -> set[str]:
    return {w for w in words if not any(_same_stem(w, o) for o in others)}


# A bound, not a "not": "No more than 6 float nurses per shift" is the cap
# "Float pool capped at 6 nurses per shift" copied in other words. Read as a
# negation, the copy was shown beside its original.
_BOUND_RE = re.compile(
    r"\b(?:no|not)\s+(?:more|fewer|less|later|earlier|sooner|longer|greater)\s+than\b",
    re.IGNORECASE,
)


def _negated(text: str) -> bool:
    return bool(_NEGATION_RE.search(_BOUND_RE.sub(" ", text)))


# The fixed-date holidays a meeting names instead of the date: "Christmas
# Eve nights" is "Dec 24 nights", and comparing the two as words alone kept
# one decision twice, once in each spelling.
_HOLIDAYS = (
    (re.compile(r"\bchristmas\s+eve\b", re.IGNORECASE), "Dec 24"),
    (re.compile(r"\bchristmas(?:\s+day)?\b", re.IGNORECASE), "Dec 25"),
    (re.compile(r"\bboxing\s+day\b", re.IGNORECASE), "Dec 26"),
    (re.compile(r"\bnew\s+year['\u2019]?s?\s+eve\b", re.IGNORECASE), "Dec 31"),
    (re.compile(r"\bnew\s+year['\u2019]?s?(?:\s+day)?\b", re.IGNORECASE), "Jan 1"),
)


def _spell_dates(text: str) -> str:
    for pattern, date in _HOLIDAYS:
        text = pattern.sub(date, text)
    return text


# Words that say a point is ANOTHER one beside an earlier one, not that one
# again or revised: "Dev audits 2 MORE wards by Monday" after "Dev audits 3
# wards by Friday", "SECOND flu clinic opens Thursday", "...for January TOO".
# Some name an earlier one ("another", "a second", "also"), some only a
# quantity ("more", "extra", "add"). ("No more than 6 per shift" is a limit,
# not an addition; "2 extra nurses" and "2 more nurses" say the same.)
_ANOTHER_RE = re.compile(
    r"\b(?:another|second|third|further|also|as well)\b|\btoo(?=\s*[.!;,]?\s*$)",
    re.IGNORECASE,
)
_EXTRA_RE = re.compile(r"\b(?:more(?!\s+than)|extra|additional|add(?:s|ed|ing)?)\b", re.IGNORECASE)


def _adds_to(a: str, b: str) -> bool:
    """Does one of the two say it is another one, and the other not?

    A word naming an earlier one decides when either has one: "Add ANOTHER
    triage nurse" is a second beside "Add a triage nurse", but "Add a second
    evening radiologist" is "Second radiologist on evenings" reworded.
    Otherwise a quantity word: "Hire 2 MORE nurses" is not "Hire 2 nurses",
    but "Add a triage nurse" is "Extra triage nurse"."""
    na, nb = bool(_ANOTHER_RE.search(a)), bool(_ANOTHER_RE.search(b))
    if na or nb:
        return na != nb
    return bool(_EXTRA_RE.search(a)) != bool(_EXTRA_RE.search(b))


def _same_point(a: str, b: str, *, exacting: bool = False) -> bool:
    """Are two points the same point, reworded?

    Never when their numbers differ ("covers Dec 24" and "covers Dec 26"),
    never when one says "not" and the other does not ("Approve overtime" and
    "Do not approve overtime"), and never when one says it is off ("...on
    hold"): those are two, however many other words they share.

    ``exacting`` is for decisions, actions and open questions. One different
    significant word makes them two: "on weekdays" and "on weekends", "Tom
    covers" and "Maria covers". They are the same point only when one says
    everything the other does (allowing "approve"/"approved"), so a restated
    decision with a detail added still folds into one (the later is kept: see
    _dedupe_points). Plain points are looser
    — mostly the same words is the same fact — because a duplicated fact costs
    room on the TV and loses nothing; so are two that share a figure and
    more than half their words. Never two in different wards or units.
    """
    a, b = _spell_dates(a), _spell_dates(b)
    wa, wb = _words(a), _words(b)
    if not wa or not wb:
        return a.casefold().strip() == b.casefold().strip()
    if _numbers(wa) != _numbers(wb):
        return False
    if _negated(a) != _negated(b):
        return False
    if bool(_WITHDRAWN_RE.search(a)) != bool(_WITHDRAWN_RE.search(b)):
        return False  # "Hire 2 night porters" / "Hiring 2 night porters on hold"
    if exacting:
        if _adds_to(a, b):
            return False  # "Hire 2 night porters", then "Hire 2 more night porters"
        only_a, only_b = _unmatched(wa, wb), _unmatched(wb, wa)
        if only_a and only_b:
            return False
        small = wa if only_a == set() else wb
        return len(small) >= 2
    if _labels(a) != _labels(b):
        return False  # "ED waits up to 3 hours" / "Floor waits up to 3 hours"
    shared = wa & wb
    if len(shared) / len(wa | wb) >= 0.6:
        return True
    small = wa if len(wa) <= len(wb) else wb
    if len(small) >= 2 and small <= shared:
        return True
    # The same figure, and most of the words: "14 PTO requests pending
    # approval" and "14 vacation requests still pending" are one fact, which
    # two subjects merging brought in twice.
    return bool(_numbers(wa)) and _about_same(a, b)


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


def _subjects_list(parsed):
    """The answer's list of subjects, wherever a small model put it: under
    "subjects" in any capitalisation, one object down ({"map": {"subjects":
    [...]}}), or the answer itself a list. None when there is none."""
    if isinstance(parsed, list):
        return parsed
    if not isinstance(parsed, dict):
        return None
    for key, value in parsed.items():
        if str(key).strip().casefold() == "subjects":
            return value if isinstance(value, list) else None
    inner = [v for v in parsed.values() if isinstance(v, dict)]
    return _subjects_list(inner[0]) if len(inner) == 1 else None


class MapAnswerError(ValueError):
    """The model answered, but with no map in it."""


def _coerce_proposals(parsed, hi: int) -> list[dict]:
    """The model's JSON -> plain subject records, defensively.

    Anything unusable is dropped rather than raised on: one confused subject
    costs that subject, never the rebuild.
    """
    raw = _subjects_list(parsed)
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
                # A small model sometimes names the title "name", "topic" or
                # "subject".
                "title": _clean_text(
                    next((item[k] for k in ("title", "name", "topic", "subject") if isinstance(item.get(k), str) and item[k].strip()), ""),
                    _TITLE_CHARS,
                ),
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
    out = _finish(subjects, up_to)
    out.stretches = _fit_stretches(
        [{"at": st.at, "name": st.name} for st in m.stretches[: MAX_STRETCHES * 2]], out
    )
    return out


# ---- Stretches ---------------------------------------------------------------

def _coerce_stretches(parsed) -> list[dict]:
    """The answer's stretches, as plain dicts; anything unusable is dropped."""
    raw = parsed.get("stretches") if isinstance(parsed, dict) else None
    out = []
    for item in _as_list(raw)[: MAX_STRETCHES * 2]:
        if not isinstance(item, dict):
            continue
        try:
            at = int(float(item.get("at")))
        except (TypeError, ValueError):
            continue
        out.append({"at": at, "name": item.get("name")})
    return out


def _fit_stretches(items: list[dict], m: TimelineMap) -> list[MapStretch]:
    """Stretches held to the map: each starts on a chapter (the nearest one
    at or before its minute), the first on the first chapter, no two on one
    chapter, at most MAX_STRETCHES, each with a name."""
    starts = [minute for minute, _ in chapters(m.subjects)]
    if not starts:
        return []
    out: list[MapStretch] = []
    for item in sorted(items, key=lambda x: x["at"]):
        name = _clean_text(item.get("name"), _STRETCH_CHARS)
        if not name:
            continue
        at = max([s for s in starts if s <= item["at"]] or [starts[0]])
        if out and out[-1].at == at:
            continue
        out.append(MapStretch(at=at, name=name))
        if len(out) == MAX_STRETCHES:
            break
    if out:
        out[0].at = starts[0]
    return out


def merge_stretches(previous: list[MapStretch], proposed: list[dict], m: TimelineMap) -> list[MapStretch]:
    """Rule 9: history holds still. Every previous stretch but the last keeps
    its start and its name; the model may only rename or split the last one
    and add new ones after it. Without this the TV's folded lines would be
    renamed every ten minutes."""
    kept = [{"at": st.at, "name": st.name} for st in previous[:-1]]
    floor = kept[-1]["at"] if kept else -1
    fresh = [p for p in proposed if p["at"] > floor and _clean_text(p.get("name"), _STRETCH_CHARS)]
    if not fresh and previous:
        fresh = [{"at": previous[-1].at, "name": previous[-1].name}]
    return _fit_stretches(kept + fresh, m)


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
       it was, less any point the model moved into another subject (the same
       kind, owner and minute, in the same words or, at that very minute,
       reworded: _moved); one the model named in another subject's
       ``merged`` is folded into that subject. A subject the model listed is
       not given back a point it moved either. A point that is only alike
       (an open question asking a decision again, another owner's action,
       the same words at another time) moved nowhere and stays; nor is a
       point another subject already had in the previous map, at any minute,
       evidence of a move (_had), nor one said since the mark at another
       minute (new speech).
    2. A previous id reused for something unrelated is a NEW subject and gets
       a fresh id. Small models reach for ``s1`` every time. Brought back with
       new speech (a visit or a point after the previous mark), it keeps its
       subject only with the old title or one that just adds to it — each
       having a word the other lacks ("Pharmacy budget review" / "Nursing
       budget review") makes two — or with a shared visit, a shared point or
       a past it claims (rule 3). With no new speech it can only be the old
       subject copied forward, so most of the old title will do ("Contract
       labor costs" → "Agency and contract labor", its minute a little out or
       its visits left out). Never two different wards, units or quarters.
       An id reused for a new subject does not name its old one, which can
       still be found renamed under another id (positional ids: "s2" handed
       to the next new subject).
    3. A subject whose title matches another's word for word is that subject,
       whatever id the model gave it. So is a newly-titled one that shares a
       visit (to the minute, give or take two) with a previous subject the
       answer otherwise left out, and a point it copied (dated before the
       mark, or to the old point's minute give or take a copy's slip) or most
       of its title as well — held strictly, as in rule 2, when it brings new speech:
       the model renamed it and gave it a new id too. A visit before the
       previous mark is a sign on its own, unless a point dated then says
       something the old subject never did, or the proposal brings new speech
       with no return visit under another title, sharing nothing with the old
       subject: a new subject dated into its past (_misdated_new), under a
       new id or the old one. A subject with no points yet
       needs only the minute; one with its visits left out, a title or its
       history; one with only a return visit, past points all the old one's
       and its history or a like title. Its history: one copied point when
       nothing new is said in it, most of the old one's points (copied, or
       changed since) when something is — one point of three is a move
       (rule 1), not a rename (_carries_history).
       The same signs keep a renamed subject under its own id.
    4. Visits never un-happen, and new ones cannot be in the past: a new visit
       earlier than the previous rebuild's mark (less a little overlap) is
       dropped, because the model had no new speech from then. A new subject
       with nothing after that mark lands at the mark, unless its title is
       mostly an old subject's and it says nothing that subject did not: then
       it is a copy, not news, and is dropped — the title held strictly, as
       in rule 2 — or, if it restates one of
       that subject's points since the mark, it is that subject come up
       again.
    5. Decisions and actions are sticky: one the model dropped comes back,
       unless the model put a new one of the same kind and owner in that
       subject that rule 6 calls the same point, or one that takes it back
       (_overturned), or the same thing with a figure revised (the same words
       and ward, a sum, count or one date changed): that is the old one
       reworded, overturned or revised, and the new one stands — as does one
       handed to someone else (_handed_on), or the model's own copy reworded
       at the old one's minute (give or take two: _copied), but never a
       change said before it. One that says it is ANOTHER ("2 more wards",
       "second clinic") is never a revision, nor is one with a qualifier the
       old lacks ("for ICU") unless it says it changes it ("moved", "now").
       Held to rule 6's line, a decision does not survive or vanish by
       whether the model copied it ("weekdays" / "weekends" are two either
       way). A decision also gives way to a question or an action that asks
       it again ("still", "revisit") or a point or a decision that calls it
       off ("on hold", "cancelled"), in its own words, the figure perhaps
       left out (_called_off). Kept BESIDE its replacement (the
       prompt asks the model to keep earlier decisions), a decision or action
       gives way to a later one revised by its owner or handed on, or asked
       again or called off (_taken_over). An open question or a plain point may go —
       answered or superseded — but a subject the model copied forward with
       no points at all keeps the ones it had, and one nobody came back to
       since the previous mark keeps the ones the model left out.
    6. Reworded duplicates collapse to one, the more important kind winning
       — never two whose numbers differ, nor one with "not" and one without,
       nor one "on hold" and one not, nor (decisions, actions, questions) one
       that says it is another ("2 more") and one not, nor two owners'
       decisions or actions (unless one names the other's
       owner: then it was handed on). Two decisions, actions or open
       questions that each have a word the other lacks are two ("weekdays" /
       "weekends", "Tom covers" / "Maria covers"); one that only adds detail
       to the other is the same, and keeps the detail. Plain points are one at
       60 % of their words, or when one's words are all in the other. A
       decision or action and the same words with a "not", said at a later
       minute, are the first taken back: the later stands. A subject keeps at
       most three points, most important first, then newest.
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
    # A previous id counts as named only by a proposal that keeps it (the
    # same-id test below): one reused for a NEW subject (rule 2) leaves its
    # subject unnamed, so the subject the model renamed under another id can
    # still be found (positional ids: "s2" handed to the next new subject).
    named = {p["id"] for p in proposals if _keeps_id(p, prev, floor)}
    named |= {m for p in proposals for m in p["merged"]}
    named |= {
        sid for p in proposals for sid, old in prev.items()
        if _words(p["title"]) and _words(old.title) == _words(p["title"])
    }
    left_out = [sid for sid in prev if sid not in named]

    for p in proposals:
        pid, title = p["id"], p["title"]
        old = prev.get(pid)
        # Anything said after the previous mark. A reused id that brings new
        # speech may be a new subject (rule 2), so its title must not differ
        # from the old one's; one that brings none can only be the old
        # subject copied forward, perhaps better named, with its minute
        # slipped or its visits left out.
        news = _news(p, floor)
        # Rule 3 comes first: a title word for word another subject's is that
        # subject, whatever id came with it. Checked after the same-id test,
        # a model that swapped two similar subjects' ids ("Holiday coverage"
        # and "Holiday coverage extras" share most words) swapped their
        # titles against their history.
        match = _by_exact_title(title, prev, result)
        if match is not None and match != pid:
            sid = match  # rule 3
        elif old is not None and pid not in result and _same_subject(p, old, floor, news):
            sid = pid  # the same subject, perhaps better named
        elif pid in result and title and _same_title(result[pid]["title"], title, strict=True):
            sid = pid  # listed twice; the two halves are combined below
        elif (renamed := _renamed_from(p, prev, left_out, result, floor)) is not None:
            sid = renamed  # rule 3, second half
        else:
            if not title:
                continue  # a new subject with no title cannot be drawn
            # Rule 4, second half: dated only before the mark, its title
            # mostly an old subject's, and nothing in it that subject did not
            # say — a copy of something already on the map. (One that matches
            # nothing, or has a point of its own — "Nursing keeps its budget"
            # beside "Pharmacy budget review" — may be new speech with the
            # minute wrong: it lands at the mark below.)
            copy_of = next(
                (
                    sid for sid, o in prev.items()
                    # Held strictly: "Nursing budget review" is not a copy of
                    # "Pharmacy budget review", whatever it decided.
                    if _same_title(o.title, title, strict=True)
                    and all(_shares_point([pt], o.points) for pt in p["points"])
                ),
                None,
            ) if since and p["visits"] and all(v < floor for v in p["visits"]) else None
            if copy_of is not None and not news:
                report.setdefault("past", []).append(title)
                continue
            if copy_of is not None:
                # ...restating one of its points since the mark: that
                # subject came up again, so the point goes to it.
                sid = copy_of
            elif pid and pid not in used:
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
    # What the model put on the map, by subject: a point the model MOVED into
    # another subject (a merge it did not declare) stays where the model put
    # it, rather than coming back to its old subject and showing twice.
    # A point a subject already had in the previous map is its own, not one
    # that moved there: "Budget approved" in Radiology since minute 6 says
    # nothing about Pharmacy's "Budget approved" at 4.
    given = [
        (sid, pt) for sid, e in result.items() for pt in e["points"]
        if not (sid in prev and _had(prev[sid], pt))
    ]

    def elsewhere(sid: str) -> list[MapPoint]:
        return [g for other, g in given if other != sid]

    for sid, old in prev.items():
        if sid in result or sid in folded:
            continue
        others = elsewhere(sid)
        result[sid] = {
            "title": old.title,
            "visits": set(old.visits),
            "points": [],
            "pinned": [pt for pt in old.points if not _moved(pt, others, since)],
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
        others = elsewhere(sid) if seen else []
        if seen and not entry["points"] and not entry["pinned"]:
            # Rule 5, last half: copied forward with no points at all is a
            # model that skipped them, not one that answered every question.
            entry["pinned"] = [pt for pt in old.points if not _moved(pt, others, since)]
        elif seen and since and not _said_since(entry, old, floor):
            # Nor can a subject nobody came back to have answered anything:
            # copied with only some of its points, it keeps the rest, unless
            # the model kept one in other words ("Are we short of beds or
            # porters?" written down as "Beds or porters unclear").
            entry["pinned"].extend(
                pt for pt in old.points
                if pt.kind not in _STICKY
                and not _moved(pt, others, since)
                and not any(
                    _same_point(pt.text, g.text, exacting=pt.kind in _EXACTING or g.kind in _EXACTING)
                    or _about_same(pt.text, g.text)
                    for g in entry["points"]
                )
            )
        # Rule 5: the sticky points of what the model saw, after its own,
        # less any the model reworded or overturned.
        sticky, recopied = _superseded_out(
            [pt for pt in (old.points if seen else []) if pt.kind in _STICKY and not _moved(pt, others, since)],
            entry["points"],
            old.points if seen else [],
        )
        own = [pt for pt in entry["points"] if not any(pt is r for r in recopied)]
        pool = own + entry["pinned"] + sticky
        # Rule 5 again, for a model that KEPT the old decision beside the one
        # that replaced it (the prompt asks it to keep earlier decisions):
        # revised, called off or asked again later, it goes.
        pool = [pt for pt in pool if not any(_taken_over(pt, q) for q in pool if q is not pt)]
        points = _dedupe_points(pool)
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


def _had(old: MapSubject, pt: MapPoint) -> bool:
    """Was ``pt`` already ``old``'s in the previous map: the same kind, the
    same point? At any minute: counted as moved there, it would leave its old
    subject and then fold into the one this subject already had (rule 6), and
    a decision said twice, once per budget, would show once."""
    return any(
        op.kind == pt.kind and _same_point(op.text, pt.text, exacting=pt.kind in _EXACTING)
        for op in old.points
    )


def _moved(pt: MapPoint, others: list[MapPoint], since: int = 0) -> bool:
    """Did the model move ``pt`` into another subject: is it among
    ``others`` (the model's points in every other subject) as the same kind,
    with the same owner, said at the same minute (give or take the rebuild's
    overlap), in the same words or, at that very minute, in others?

    Only a point that moved leaves its old subject. One that is merely alike
    is a different point, and its subject keeps its own: an open question
    asking again ("Is the pharmacy budget approved?") beside the decision
    ("Pharmacy budget approved"), Maria's action beside Dev's, or the same
    words decided about another budget at another time. Nor is one said
    after the previous mark at another minute: that is new speech, and
    "Radiology budget approved for Q1" a minute after the mark is Radiology's
    own, not Pharmacy's "Budget approved for Q1" moved."""
    for g in others:
        # An owner the model left off is not another owner (_same_owner).
        if g.kind != pt.kind or not _same_owner(g, pt):
            continue
        if abs(g.at - pt.at) > _SINCE_SLACK_MIN or (since and g.at > since and g.at != pt.at):
            continue
        if _same_point(pt.text, g.text, exacting=pt.kind in _EXACTING):
            return True
        if g.at == pt.at and _negated(g.text) == _negated(pt.text) and _about_same(pt.text, g.text):
            return True  # "Maria covers Dec 26" moved as "Maria takes the Dec 26 shift"
    return False


def _news(p: dict, floor: int) -> bool:
    """Does the proposal carry anything said after the previous mark?"""
    return any(v >= floor for v in p["visits"]) or any(pt.at >= floor for pt in p["points"])


def _same_subject(p: dict, old: MapSubject, floor: int, news: bool) -> bool:
    """Is a proposal under ``old``'s id still ``old`` (rule 2)? Its title,
    held strictly when it brings new speech, or a shared visit, a shared
    point, or ``old``'s past claimed with nothing new said about it."""
    title = p["title"]
    if title and _misdated_new(p, old, floor):
        return False
    return bool(
        not title
        or _same_title(old.title, title, strict=news)
        # A shared visit, unless a point dated in that past says something
        # ``old`` never did: "Pharmacy budget review" at "Holiday cover"'s
        # minute 0, with a budget decision at 0, is another subject, under
        # the old id or not (rule 3's exception).
        or (set(old.visits) & set(p["visits"])
            and all(_shares_point([pt], old.points) for pt in p["points"] if pt.at < floor))
        or _shares_point(p["points"], old.points)
        or _claims_its_past(p, old, floor)
    )


def _misdated_new(p: dict, old: MapSubject, floor: int) -> bool:
    """New speech with no visit to say when it came back, under a title that
    is not ``old``'s, and nothing of ``old``'s at all: a NEW subject the model
    dated into ``old``'s past (rule 4), not ``old`` copied forward. Read as
    ``old``, "Pharmacy budget review" dated at "Agency nurse spend"'s minute
    took that subject over: its title and points gone, its decision shown
    under the new title. (One copied forward AND come back lists its old
    minute and its new one: "PTO approval backlog" at 11 and 20 is "Vacation
    requests" at 11, renamed.)"""
    return bool(
        floor
        and any(pt.at >= floor for pt in p["points"])
        and not any(v >= floor for v in p["visits"])
        and not _shares_point(p["points"], old.points)
        and not _same_title(old.title, p["title"])
    )


def _keeps_id(p: dict, prev: dict, floor: int) -> bool:
    """Does the proposal keep the previous subject whose id it carries, as
    the loop will decide it (less the listed-twice case)?"""
    old = prev.get(p["id"])
    if old is None:
        return False
    match = _by_exact_title(p["title"], prev, {})
    if match is not None and match != p["id"]:
        return False
    return _same_subject(p, old, floor, _news(p, floor))


def _said_since(entry: dict, old: MapSubject, floor: int) -> bool:
    """Did the new speech come back to this subject: a visit, or a point,
    after the previous mark?"""
    return any(v >= floor for v in set(entry["visits"]) - set(old.visits)) or any(
        pt.at >= floor for pt in entry["points"]
    )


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


def _near(a, b) -> bool:
    """Visits ``_NEAR_MIN`` minutes apart or less: the same visit, give or
    take the rounding of a small model (and the laptop's [mm] markers) that
    copied the minute forward."""
    return any(abs(x - y) <= _NEAR_MIN for x in a for y in b)


def _shares_point(points: list[MapPoint], old_points: list[MapPoint]) -> bool:
    """Does any of ``points`` say what one of ``old_points`` said, reworded?"""
    for pt in points:
        for op in old_points:
            exacting = pt.kind in _EXACTING or op.kind in _EXACTING
            if _same_point(pt.text, op.text, exacting=exacting) or _about_same(pt.text, op.text):
                return True
    return False


def _claims_its_past(p: dict, old: MapSubject, floor: int) -> bool:
    """Does the proposal date itself to ``old``'s past, and say nothing about
    that time that ``old`` did not?

    A visit before the previous rebuild's mark is history the model can only
    have copied from the map it was given, because it had no new speech from
    then. One within ``_NEAR_MIN`` minutes of an old subject's visit is that subject's,
    unless a point dated back then says something the old subject never did
    (then it is new speech with the minute wrong: rule 4). Points after the
    mark are new speech and say nothing either way."""
    if not floor:
        return False
    past = [v for v in p["visits"] if v < floor]
    if not past or not _near(past, old.visits):
        return False
    if not all(_shares_point([pt], old.points) for pt in p["points"] if pt.at < floor):
        return False
    return not _misdated_new(p, old, floor)


def _claims_its_points(p: dict, old: MapSubject, floor: int) -> bool:
    """Are the proposal's points from before the previous mark (at least
    one) all ``old``'s, reworded or not? The model had no new speech from
    then, so it copied them from the map."""
    if not floor:
        return False
    past = [pt for pt in p["points"] if pt.at < floor]
    return bool(past) and all(_shares_point([pt], old.points) for pt in past)


def _copies(points: list[MapPoint], op: MapPoint, floor: int) -> bool:
    """Is one of ``points`` the old point ``op`` copied: saying what it said,
    and dated before the previous mark (the model had no new speech from
    then) or to ``op``'s own minute, as copies are, give or take the slip of
    a model copying it (up to two minutes early, one late)?"""
    return any(
        (not floor or pt.at < floor or op.at - _SINCE_SLACK_MIN <= pt.at <= op.at + 1)
        and _shares_point([pt], [op])
        for pt in points
    )


def _copies_any(points: list[MapPoint], old: MapSubject, floor: int) -> bool:
    return any(_copies(points, op, floor) for op in old.points)


def _carries_history(p: dict, old: MapSubject, floor: int) -> bool:
    """Is the proposal ``old``'s history copied: one of its points, when the
    proposal says nothing new (it cannot be a new subject with nothing said
    in it), or most of them when it does (_carries_most)?"""
    if not _news(p, floor):
        return _copies_any(p["points"], old, floor)
    return _carries_most(p["points"], old, floor)


def _carries_most(points: list[MapPoint], old: MapSubject, floor: int) -> bool:
    """Do ``points`` copy more than half of what ``old`` said?

    A rename carries its subject's history (copied, or changed since); a
    move carries a piece of it.
    "Night porter hiring" holding one of Holiday cover's three decisions is
    that decision moved (rule 1), not Holiday cover renamed — read as a
    rename, Holiday cover's title went and its other decisions showed under
    the porters."""
    if not floor:
        return _copies_any(points, old, floor)
    said = sum(
        1 for op in old.points
        if _copies(points, op, floor)
        # ...or said again since, changed: a rename that also moved the
        # backlog's deadline from Friday to Monday still carries it.
        or any(pt.at >= floor and _replaces(op, pt) for pt in points)
    )
    return said * 2 > len(old.points)


def _renamed_from(p: dict, prev: dict, left_out: list[str], result: dict, floor: int = 0):
    """The previous subject a newly-titled proposal is, renamed: one the
    answer otherwise left out, that it shares a visit with (to the minute,
    give or take ``_NEAR_MIN``) AND either a copied point or most of its
    title. A visit before the previous mark is enough on its own when nothing
    dated back then contradicts it (_claims_its_past). With no visit near the
    old one, it takes the title, or most of the old subject's history copied:
    one decision is a move (rule 1), not a rename.

    A small model asked to "improve a title" sometimes hands the subject a new
    id as well ("Holiday coverage" s1 coming back as "Christmas staffing plan"
    s3, same minute, same decision; "Contract labor costs" coming back as
    "Agency and contract labor" with no points at all), and copies the minute
    or the point forward a little wrong while it is at it ("Vacation requests"
    at 11 coming back as "PTO approval backlog" at 12, its point reworded).
    Without this, rule 1 restores the old subject beside the new one, and the
    TV shows it twice. A shared minute alone, after the mark, is weak — two
    subjects can start in the same minute — so it takes a second sign. The
    nearest candidate wins: an exact minute before one a few minutes off."""
    visits = set(p["visits"])
    # A title is held strictly when the proposal brings new speech, as under
    # the same id (rule 2): "Nursing budget review" is not "Pharmacy budget
    # review" renamed.
    strict = _news(p, floor) if floor else False
    found = []
    for sid in left_out:
        old = prev[sid]
        if sid in result:
            continue
        if not visits:
            # The minutes left out: a title, or most of its history, is all
            # there is to go on, and the subject it matches is one the
            # answer forgot.
            if _same_title(old.title, p["title"], strict=strict) or _carries_history(p, old, floor):
                found.append((2, sid))
            continue
        if not _near(visits, old.visits):
            # Its old minute left out, only a return given: points dated
            # back then, all of them the old subject's, and most of what it
            # said or a title like its own, are history the model copied from
            # the map — it is that subject.
            if _claims_its_points(p, old, floor) and (
                _carries_history(p, old, floor) or _same_title(old.title, p["title"])
            ):
                found.append((2, sid))
            continue
        if (
            _same_title(old.title, p["title"], strict=strict)
            # A point said since the mark is new speech: "Radiology budget
            # approved for Q1" two minutes after Pharmacy's "Budget approved
            # for Q1" is Radiology's own, not Pharmacy's copied.
            or _copies_any(p["points"], old, floor)
            or _claims_its_past(p, old, floor)
            # Caught by the last rebuild as it began, before anything was
            # said in it: its title was a first guess, and it has nothing a
            # rename could contradict. The same minute is enough.
            or (not old.points and visits & set(old.visits))
        ):
            found.append((0 if visits & set(old.visits) else 1, sid))
    return min(found)[1] if found else None


# Words that each name one of a set of things that exclude each other: a
# shift, a part of the week. "Tom covers the Dec 25 night" and "Tom will not
# cover the Dec 25 day shift" are two shifts, however many other words they
# share — read as one, the day shift's "not" retired the night's decision.
_SLOT_GROUPS = (
    frozenset("day night evening morning afternoon overnight".split()),
    frozenset("weekday weekend weeknight".split()),
    frozenset("inpatient outpatient".split()),
)


def _other_slot(a: str, b: str) -> bool:
    """Do ``a`` and ``b`` name different members of one slot group?"""
    wa, wb = _words(a), _words(b)
    for group in _SLOT_GROUPS:
        sa, sb = wa & group, wb & group
        if sa and sb and sa != sb:
            return True
    return False


def _narrows(a: str, b: str) -> bool:
    """Does ``b`` name a shift or part of the week that ``a`` did not ("…for
    the ED" → "…for the ED ON WEEKENDS")? Then it is about part of ``a``."""
    wa, wb = _words(a), _words(b)
    return any(wb & group and not wa & group for group in _SLOT_GROUPS)


def _about_same(a: str, b: str) -> bool:
    """Is ``b`` the model's new word on what ``a`` recorded: the same decision
    reworded, or overturned? The same figures, and more than half of the
    shorter's significant words in common. "Not" is not counted either way,
    because it is the whole of an overturn ("Tom covers the Dec 25 night" →
    "Tom will not cover Dec 25; Ana will")."""
    a, b = _spell_dates(a), _spell_dates(b)
    wa, wb = _words(a), _words(b)
    if not wa or not wb or _numbers(wa) != _numbers(wb) or _other_slot(a, b):
        return False
    shared = min(len(wa - _unmatched(wa, wb)), len(wb - _unmatched(wb, wa)))
    return shared * 2 > min(len(wa), len(wb))


# A revision changes a figure and keeps the rest: "Q1 budget capped at $2.1M"
# → "$2.3M", "go-live set for Jan 12" → "moved to Feb 2", "minutes out by
# Friday" → "by Monday". Months, weekdays and numbers in words are figures as
# much as digits are. ("may" is left out: it is far more often the verb.)
_CALENDAR = frozenset(
    "january february march april june july august september october november "
    "december jan feb mar apr jun jul aug sep sept oct nov dec monday tuesday "
    "wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs "
    "fri sat sun today tomorrow tonight".split()
)
_NUMBER_WORDS = frozenset(
    "one two three four five six seven eight nine ten eleven twelve fifteen "
    "twenty thirty forty fifty hundred thousand million billion half dozen".split()
)
# The words a revision is said with, which the decision it revises lacks.
_REVISION_WORDS = frozenset(
    "set moved move changed change pushed push revised revise updated update "
    "instead rather new shifted shift bumped bump extended extend delayed delay "
    "brought forward back later earlier originally previously "
    # The verbs a figure is set with: "capped at $2.1M" -> "raised to $2.3M"
    # is one cap, revised.
    "capped cap raised raise increased increase lowered lower reduced reduce "
    "upped limited shortened shorten lengthened lengthen trimmed trim expanded "
    "expand".split()
)
# Said as a change of something said before, not as something new.
_CHANGE_SAID_RE = re.compile(r"\b(?:now|instead|rather|no longer|any ?more)\b", re.IGNORECASE)


def _said_as_change(a: str, b: str) -> bool:
    """Does ``b`` say it changes ``a``: a revision word ``a`` lacks ("moved",
    "raised", "instead"), or "now"?"""
    if (_words(b) - _words(a)) & _REVISION_WORDS:
        return True
    return bool(_CHANGE_SAID_RE.search(b)) and not _CHANGE_SAID_RE.search(a)
# What tells two wards, units or quarters apart, and so must NOT change in a
# revision: "Ward 4B" and "Ward 5B", Q1 and Q2, ED and OR, "Room 12" and "Room
# 14". A figure with a unit is not one ("$2.1M", "4bn", "3pm", "12th").
_CODE_RE = re.compile(r"(?<![$\d.,])\b(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]+\b")
_UNIT_RE = re.compile(r"\d+(?:st|nd|rd|th|am|pm|k|m|bn|h|hr|hrs|min|mins|x|pct)", re.IGNORECASE)
_PLACE_RE = re.compile(
    r"\b(ward|room|bed|unit|floor|level|bay|pod|wing|suite|station|building|"
    r"clinic|team|tier|phase|grade|band|area|zone|theatre|theater|OR)\s+([A-Za-z]?\d[A-Za-z0-9]*)\b",
    re.IGNORECASE,
)


def _codes(text: str) -> set[str]:
    out = {tok.casefold() for tok in _CODE_RE.findall(text) if not _UNIT_RE.fullmatch(tok)}
    out |= {
        tok.casefold() for tok in _WORD_RE.findall(text)
        if len(tok) == 2 and tok.isalpha() and tok.isupper()
    }
    out |= {f"{a.casefold()} {b.casefold()}" for a, b in _PLACE_RE.findall(text)}
    return out


def _is_figure(word: str) -> bool:
    return any(ch.isdigit() for ch in word) or word in _CALENDAR or word in _NUMBER_WORDS


# A changed date is a revision only when the point is about ONE date — a
# deadline, a go-live, a start — or says it moved. "Per-diem pool covers Dec
# 24 nights" and "... Dec 26 nights" are two nights covered, and a model that
# left the first out forgot it; "Go-live on Jan 12" → "Go-live on Feb 2" is
# one go-live, moved.
_CAL_ALT = "|".join(sorted(_CALENDAR, key=len, reverse=True))
_DATE_RE = re.compile(
    rf"\b(?:{_CAL_ALT})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?\b"
    rf"|\b(\d{{1,2}})(?:st|nd|rd|th)?\s+(?:of\s+)?(?:{_CAL_ALT})\b"
    r"|\b(\d{1,2}/\d{1,2})(?:/\d{2,4})?\b",
    re.IGNORECASE,
)
_ONE_DATE_RE = re.compile(
    r"\b(?:by|due|deadline|until|till|live|launch\w*|start\w*|begin\w*|effective|"
    r"opens?|closes?|ends?|cut-?off|moved?|push(?:ed)?|changed?|revised|shifted|"
    r"bumped|delayed|rescheduled|brought|instead|now)\b",
    re.IGNORECASE,
)


def _date_parts(text: str) -> set[str]:
    out = {w for w in _words(text) if w in _CALENDAR}
    for m in _DATE_RE.finditer(text):
        out |= {g.casefold() for g in m.groups() if g}
    return out


# The slots a figure fills. One decision revised changes ONE of them ("8am" →
# "8:30am", Jan 12 → Feb 2, $2.1M → $2.3M); two changed at once are two
# decisions unless ``b`` says it moved: "Theatre list starts 8am Mondays" and
# "... 9am Fridays" are two lists, and reading the second as the first revised
# took Monday's list off the TV.
_TIME_RE = re.compile(r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b\d{1,2}:\d{2}\b|\b(?:noon|midnight|midday)\b", re.IGNORECASE)
_WEEKDAY_RE = re.compile(
    r"\b(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?s?\b", re.IGNORECASE
)
_MONTH_ALT = "january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec"
_MONTH_RE = re.compile(rf"\b(?:{_MONTH_ALT})\.?(?:\s+\d{{1,2}}(?:st|nd|rd|th)?)?\b|\b\d{{1,2}}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:{_MONTH_ALT})\b|\b\d{{1,2}}/\d{{1,2}}(?:/\d{{2,4}})?\b", re.IGNORECASE)


def _figure_slots(text: str) -> dict[str, frozenset]:
    rest = text
    out = {}
    for kind, rx in (("time", _TIME_RE), ("date", _MONTH_RE), ("day", _WEEKDAY_RE)):
        found = [" ".join(m.group(0).casefold().replace(".", "").split()) for m in rx.finditer(rest)]
        if kind == "day":
            found = [f.rstrip("s")[:3] for f in found]
        out[kind] = frozenset(found)
        rest = rx.sub(" ", rest)
    out["count"] = frozenset(re.findall(r"\d+(?:[.,]\d+)?", rest)) | frozenset(
        w for w in _words(rest) if w in _NUMBER_WORDS
    )
    return out


def _slots_changed(a: str, b: str) -> int:
    sa, sb = _figure_slots(a), _figure_slots(b)
    return sum(1 for k in sa if sa[k] != sb[k])


def _revised(a: str, b: str) -> bool:
    """Is ``b`` ``a`` with a figure changed — a date moved, a sum or a count
    revised, a deadline put back?

    The figures differ (or ``b`` adds one), the ward, unit or quarter does
    not, and the rest of the words are the same: every one of the shorter's,
    or all but one when it has four or more ("Per-diem pool covers Dec 24
    nights" → "Per diem staff cover Dec 23 nights instead"), not counting the
    words a revision is said with ("moved", "instead"). "Hire 2 night porters"
    and "Hire 3 day porters" are two decisions; so are "Cut agency spend by
    10%" and "Cut overtime spend by 15%".

    Nor is it a revision when ``b`` says it is another one ("Dev audits 2 MORE
    wards by Monday", "SECOND flu clinic opens Thursday"), or when either has
    words the other lacks ("...12 hours a week FOR ICU", "...1 extra nurse ON
    NIGHTS") and ``b`` does not say it changes ``a`` ("moved", "instead",
    "now"): a model that kept both meant two, and reading the second as the
    first revised deleted a true decision from the TV."""
    a, b = _spell_dates(a), _spell_dates(b)
    if _codes(a) != _codes(b) or _adds_to(a, b) or _other_slot(a, b):
        return False
    wa, wb = _words(a), _words(b)
    fa = {w for w in wa if _is_figure(w)}
    fb = {w for w in wb if _is_figure(w)}
    if fa == fb:
        return False  # no figure changed: that is _about_same's business
    ra, rb = wa - fa - _REVISION_WORDS, wb - fb - _REVISION_WORDS
    if not ra or not rb:
        return False
    if (fa ^ fb) & (_date_parts(a) | _date_parts(b)) and not (
        _ONE_DATE_RE.search(a) or _ONE_DATE_RE.search(b)
    ):
        return False  # two dates, not one date moved
    if _slots_changed(a, b) >= 2 and not _said_as_change(a, b):
        return False  # a day AND a time, a count AND a month: another one
    short, other = (ra, rb) if len(ra) <= len(rb) else (rb, ra)
    missing = _unmatched(short, other)
    if len(short) < 2:
        return not missing and not _unmatched(other, short)
    if _unmatched(other, short) and not _said_as_change(a, b):
        return False
    return not missing or (len(short) >= 4 and len(missing) <= 1)


# A decision taken back rather than replaced: the model records it as a
# question asked again ("Do we still need two more night porters?"), or as a
# point that says it is off ("Night porter hire on hold").
_REOPENED_RE = re.compile(
    r"\b(?:still|again|reconsider\w*|revisit\w*|reopen\w*|rethink\w*)\b", re.IGNORECASE
)
_WITHDRAWN_RE = re.compile(
    r"\b(?:on hold|paused|postponed|deferred|withdrawn|cancell?ed|scrapped|shelved|"
    # "No longer than 4 hours" is a bound (_BOUND_RE), not a call-off.
    r"suspended|reversed|overturned|rescinded|called off|lifted|no longer(?!\s+than))\b",
    re.IGNORECASE,
)
# What a decision asked again is asked with ("Do we still NEED night
# porters?"), and the when a postponement names ("on hold UNTIL April",
# "deferred to NEXT QUARTER").
_ASKED_WORDS = frozenset(
    "need want worth ahead really until till notice pending later next week month "
    "quarter year".split()
)
_WITHDRAWN_WORDS = frozenset(
    "hold paused postponed deferred withdrawn cancelled canceled scrapped shelved "
    "suspended reversed overturned rescinded called lifted longer".split()
)


# How long a postponement runs: "on hold UNTIL April", "deferred TO March". Not "for" or "by": "Leave freeze lifted FOR January" is January's
# freeze, not December's put off, and "start BY March" names the month.
_HORIZON_RE = re.compile(
    # "May" only with its capital here: after "until", "till", "to"… it is
    # the month ("deferred to May"); _CALENDAR leaves it out as the verb.
    rf"\b(?:until|till|to|before|after)\s+(?:next\s+)?(?:{_CAL_ALT}|(?-i:May))\b\.?(?:\s+\d{{1,2}})?",
    re.IGNORECASE,
)


_WEEKDAYS = frozenset("mon tue wed thu fri sat sun".split())


def _calendar(text: str) -> set[str]:
    """The months and days ``text`` names, abbreviations folded ("Dec" and
    "December" are one month)."""
    return {w[:3] for w in _words(text) if w in _CALENDAR}


def _same_when(a: str, b: str) -> bool:
    """Does the call-off or question ``b`` name no month or day that ``a``
    does not (see _takes_back)?"""
    a, b = _spell_dates(a), _spell_dates(b)
    cal_a, cal_b = _calendar(a), _calendar(_HORIZON_RE.sub(" ", b))
    return not (cal_b - cal_a and (cal_a or cal_b & _WEEKDAYS))


def _takes_back(a: str, b: str, marker: re.Pattern) -> bool:
    """Does ``b`` call ``a`` off or ask it again (``marker`` says which), in
    ``a``'s words? The figure may be left out ("Hire 2 night porters" →
    "Night porter hiring on hold"), never changed; ``b`` may say less than
    ``a`` but nothing ``a`` does not ("Day porter hiring on hold" is another
    hire), and must share at least two of its words."""
    if not marker.search(b) or marker.search(a):
        return False
    # The marker itself is no word of the decision's: "called off" left "off"
    # behind, and "Night porter hiring called off" never matched.
    b = marker.sub(" ", b)
    a, b = _spell_dates(a), _spell_dates(b)
    wa, wb = _words(a), _words(b)
    if not _numbers(wb) <= _numbers(wa) or not _labels(b) <= _labels(a):
        return False
    # Nor may it name another month or day: "January leave freeze lifted"
    # is another freeze than December's, and "Sunday discharge lounge
    # opening on hold" only Sunday's. A month added to a decision that named
    # none is when it is looked at again ("Revisit night porter hiring in
    # January"), and the when a postponement runs to is no part of it
    # either ("on hold until April").
    if not _same_when(a, b):
        return False
    ra = {w for w in wa - _numbers(wa) if w not in _CALENDAR}
    wb = _words(_HORIZON_RE.sub(" ", b))  # "until May": May is the month here
    rb = {w for w in wb - _numbers(wb) if w not in _CALENDAR}
    rb -= _WITHDRAWN_WORDS | _ASKED_WORDS | {w for w in rb if _REOPENED_RE.fullmatch(w)}
    if not ra or not rb or _unmatched(rb, ra):
        return False
    shared = len(rb - _unmatched(rb, ra))
    return shared >= 2 and shared * 2 > min(len(ra), len(rb))


def _called_off(old: MapPoint, new: MapPoint) -> bool:
    """Is the decision ``old`` called off or asked again by ``new``: a point,
    or a decision ("Night porter hiring cancelled"), that says it is off, or an
    open question or an action that asks it again?"""
    if old.kind != "decided":
        return False
    if new.kind in ("point", "decided"):
        return _takes_back(old.text, new.text, _WITHDRAWN_RE) or (
            new.kind == "point" and bool(_WITHDRAWN_RE.search(new.text))
            and _about_same(old.text, new.text) and _same_when(old.text, new.text)
        )
    if new.kind == "open":
        return _takes_back(old.text, new.text, _REOPENED_RE) or (
            bool(_REOPENED_RE.search(new.text)) and _about_same(old.text, new.text)
            and _same_when(old.text, new.text)
        )
    # "Revisit night porter hiring in January": an action to decide it again.
    return new.kind == "action" and _takes_back(old.text, new.text, _REOPENED_RE)


def _same_owner(a: MapPoint, b: MapPoint) -> bool:
    return not a.who or not b.who or a.who.casefold() == b.who.casefold()


def _replaces(old: MapPoint, new: MapPoint) -> bool:
    """Does the model's ``new`` point stand in for the sticky ``old`` one it
    left out: the same kind about the same thing (reworded, overturned, or a
    figure revised), or a decision asked again or called off? Never a change
    said before it: an older decision brought in by a merge does not undo a
    later overturn. The model's own copy of it, reworded, may be dated a
    minute or two early, as copies are."""
    earlier = new.at < old.at
    if new.at < old.at - _SINCE_SLACK_MIN:
        return False
    if new.kind == old.kind:
        # Held to what makes two points ONE by rule 6, so a decision does not
        # survive or vanish by whether the model copied it: "on weekdays" and
        # "on weekends", Tom's and Maria's, ICU's and ED's are two either way.
        if not earlier and _handed_on(old, new):
            return True
        if not _same_owner(old, new):
            return False
        if _same_point(old.text, new.text, exacting=old.kind in _EXACTING):
            return True
        if earlier:
            return _copied(old, new)
        if (
            _revised(old.text, new.text)
            or _overturned(old.text, new.text)
            or _called_off(old, new)
        ):
            return True
        return _copied(old, new)
    return not earlier and _called_off(old, new)


def _copied(old: MapPoint, new: MapPoint) -> bool:
    """Is ``new`` the model's own copy of ``old``, reworded as it was copied
    forward: dated to its minute (give or take the slip copies have), in the
    same ward or unit, with most of its words, and not another one ("Tom
    covers the Dec 25 night" → "Tom takes the Dec 25 night shift", both at
    minute 3)? Said later, it is new speech, held to _replaces' other tests."""
    return (
        abs(new.at - old.at) <= _SINCE_SLACK_MIN
        # Spelled first, as the codes are: "Dev covers Dec 31" and "Dev takes
        # New Year's Eve" name one night.
        and _labels(_spell_dates(old.text)) == _labels(_spell_dates(new.text))
        and _codes(_spell_dates(old.text)) == _codes(_spell_dates(new.text))
        # One that names an earlier one ("ANOTHER triage nurse", "a SECOND
        # clinic") is not its copy. A quantity word is how either may be
        # worded at the same minute: "Add a triage nurse in the ED" copied as
        # "ED gets a triage nurse", "Hire two more night porters" as "Two
        # night porters to be hired".
        and bool(_ANOTHER_RE.search(old.text)) == bool(_ANOTHER_RE.search(new.text))
        # A copy keeps its "not" (_about_same does not count it, because it
        # is also how an overturn is recognised; "no longer" is a "not"),
        # and it neither calls off what it copies nor brings back what was
        # off: "on hold" is never added in a copy, nor dropped ("Night porter
        # hiring on hold" → "Hire night porters" is its opposite). One
        # already off may say so in other words ("Visitor restrictions
        # lifted" → "... restrictions end").
        and _negated(old.text) == _negated(new.text)
        and not (_withdrawn(new.text) and not _withdrawn(old.text))
        and not (_withdrawn(old.text) and not (_withdrawn(new.text) or _ENDED_RE.search(new.text)))
        and _about_same(old.text, new.text)
    )


# How a copy may say a thing is off in other words than _WITHDRAWN_RE's.
_ENDED_RE = re.compile(
    # Not "off" or "over": "signed off", "kicks off" and "handed over" say
    # the opposite (found by review).
    r"\b(?:end(?:s|ed)?|stopped|removed|dropped|halted|scrapped)\b", re.IGNORECASE
)


def _withdrawn(text: str) -> bool:
    """Does ``text`` say it is off ("on hold", "cancelled"), other than by a
    plain "no longer", which is a "not"?"""
    return bool(_WITHDRAWN_RE.search(re.sub(r"\bno longer\b", " ", text, flags=re.IGNORECASE)))


def _overturned(a: str, b: str) -> bool:
    """Does ``b`` take ``a`` back: "not" added or taken away, the same ward,
    unit and figures, and the rest of ``a``'s words still there — every one,
    or all but one when it has four or more ("Tom covers the Dec 25 night" →
    "Tom will not cover Dec 25; Ana will"). "Approve overtime for weekdays"
    and "Do not approve overtime for weekends" are two decisions, and so are
    the Dec 25 night and "Tom will not cover the Dec 25 DAY shift": the word
    left out may not be one a different shift or part of the week replaces.
    Nor does a "not" for part of it ("…for the ED ON WEEKENDS") take back
    the whole."""
    if _negated(a) == _negated(b):
        return False
    a, b = _spell_dates(a), _spell_dates(b)
    if _codes(a) != _codes(b) or _labels(a) != _labels(b) or _other_slot(a, b) or _narrows(a, b):
        return False
    wa, wb = _words(a), _words(b)
    if not wa or not wb or _numbers(wa) != _numbers(wb):
        return False
    missing = _unmatched(wa, wb)
    return not missing or (len(wa) >= 4 and len(missing) <= 1 and not _put_in_place(a, b))


# Words an overturn adds that name nothing: "Tom NO LONGER covers Dec 25",
# "No agency nurses in ICU DURING holidays", "... YET", "... AGAIN".
_OVERTURN_FILLER = frozenset("longer anymore after during instead rather either yet again".split())
# Who has it now, said after the overturn: "Tom will not cover Dec 25; ANA
# WILL", "...; Ana is covering", ", so Ana covering", "... - Dr Lee
# instead". A name after the break stands for no word of the decision's: it
# is a hand-on, not another thing in its place.
_HAND_ON_TAIL_RE = re.compile(
    r"\s*(?:[;,\u2013\u2014]|\s-)\s*(?:and\s+|but\s+|so\s+)?(?:(?:Dr|Mr|Mrs|Ms|Mx)\.?\s+)?[A-Z][a-z]+\b[^;]*$"
)
# Words that say when or for how long, not what: "No weekend overtime for ICU
# nurses THIS MONTH", "... UNTIL MARCH", "... this QUARTER".
_WHEN_WORDS = frozenset(
    "until till before week weekly month monthly quarter year winter summer spring autumn "
    "time moment today tonight tomorrow".split()
)


def _put_in_place(a: str, b: str) -> bool:
    """Does ``b`` name another thing than ``a``: a word of its own that is
    not "not", filler, or when? Then it is not ``a`` taken back but another
    decision, wherever the word stands: "Radiology budget not approved for
    Q1" and "Budget for Radiology not approved for Q1" both leave "Pharmacy
    budget approved for Q1" standing, and "Do not approve overtime for night
    porters" (or "... for Theatres nurses") leaves the night nurses'. A word
    left out with nothing new beside it ("Tom will not cover Dec 25" for "the
    Dec 25 night") is the same decision said shorter, and one that says when
    ("No weekend overtime for ICU nurses this month", "... until March", "...
    yet") is the decision taken back for a while. A month or a day counts as
    when only if the decision named none: "No leave for January" is another
    month's than "Leave approved for December". Who has it now, said after
    a break ("...; Ana will"), is a hand-on, not another thing. Capitals and
    word order decide nothing."""
    extra = _unmatched(_words(_HAND_ON_TAIL_RE.sub("", b)), _words(a)) - _OVERTURN_FILLER - _WHEN_WORDS
    named = {w for w in extra if w in _CALENDAR}
    if named and not _calendar(a):
        extra -= named
    return bool(extra)


# Words that say a point changes an earlier one rather than adding to it.
_CHANGE_RE = re.compile(
    r"\b(?:instead|rather|no longer|replac\w*|takes? over|took over|moved|switched|swapped|"
    r"not|never|won['\u2019]?t)\b|n['\u2019]t\b",
    re.IGNORECASE,
)


def _gives_away(who: str, text: str) -> bool:
    """Does ``text`` say ``who`` no longer has it: "instead of Tom", "not
    Tom", "from Tom to Ana", "Tom can't"? Naming him beside a change is not
    enough: "Maria will not swap with Tom" and "Ana won't cover it either,
    Tom stays" leave it with Tom."""
    names = [re.escape(w) for w in _WORD_RE.findall(who or "") if len(w) >= 2]
    if not names:
        return False
    name = rf"(?:{'|'.join(names)})(?:['\u2019]s)?"
    return bool(
        re.search(
            rf"\b(?:not|instead\s+of|rather\s+than|from|replac\w*|in\s+place\s+of|over\s+from)"
            rf"\s+(?:\w+\s+)?{name}\b",
            text, re.IGNORECASE,
        )
        or re.search(
            rf"\b{name}\s+(?:no\s+longer|is\s+out|is\s+off|can['\u2019]?t|cannot|won['\u2019]?t|"
            rf"will\s+not|is\s+not|isn['\u2019]?t|not)\b",
            text, re.IGNORECASE,
        )
    )


def _handed_on(old: MapPoint, new: MapPoint) -> bool:
    """Is ``new`` ``old`` given to someone else, said as a change and naming
    who had it ("Ana covers Dec 25 instead of Tom" for Tom's "Tom takes the
    Dec 25 night shift")? Then half the longer one's words in common is
    enough: the names and the verb are what changed. Half the SHORTER one's
    can be only the owner and the date: "Ana orders Dec 25 lunch, not Tom"
    does not undo "Tom runs the Dec 25 night huddle for the surgical team".

    Only for a point with an owner, named in the new one and handed to
    someone else: without one, "Approve overtime for weekdays" and "Do not
    approve overtime for weekends" are two decisions."""
    if not _words(old.who) & _words(new.text) or not _CHANGE_RE.search(new.text):
        return False
    if new.who and new.who.casefold() == old.who.casefold():
        return False  # the owner's own change: rule 6 and a revision judge it
    if not _gives_away(old.who, new.text):
        return False
    a, b = _spell_dates(old.text), _spell_dates(new.text)
    wa, wb = _words(a), _words(b)
    if not wa or not wb or _numbers(wa) != _numbers(wb) or _other_slot(a, b):
        return False
    shared = min(len(wa - _unmatched(wa, wb)), len(wb - _unmatched(wb, wa)))
    return shared * 2 >= max(len(wa), len(wb))


def _taken_over(old: MapPoint, new: MapPoint) -> bool:
    """Does a LATER point in the same subject take over from the decision or
    action ``old``, which the model kept as well: the same owner's with a
    figure revised, or a decision called off or asked again in its own
    words? Not merely "about the same thing": a model that kept both may
    mean two ("covers the Dec 25 night" and "covers the Dec 25 day shift")."""
    if old.kind not in _STICKY or new.at <= old.at:
        return False
    if new.kind == old.kind and (
        (_same_owner(old, new) and (_revised(old.text, new.text) or _overturned(old.text, new.text)))
        or _handed_on(old, new)
    ):
        return True
    return _called_off(old, new)


def _superseded_out(
    sticky: list[MapPoint], given: list[MapPoint], old_points: list[MapPoint]
) -> tuple[list[MapPoint], list[MapPoint]]:
    """Rule 5's exception: the sticky points that still come back, and the
    model's copies that give way to them.

    A sticky point the model left out is dropped when the model put, in the
    same subject, a NEW point (one that is none of the old points reworded)
    that stands in for it (_replaces). Otherwise a decision restated in other
    words showed twice, an overturned or revised one stood beside the
    decision that replaced it, and either pushed a third decision off the
    map. Each new point stands in for one old point at most.

    One exception keeps the old words: the model's copy that dropped (or
    added) "more" or "add". "Hire two more night porters" copied as "Two
    night porters to be hired" is one decision, but the copy has lost what
    the count was of, and the meeting's "Hire three more night porters"
    later could no longer revise it (_adds_to): the stale count stayed
    beside its revision. The decision keeps the words it was said in, and
    the copy goes."""
    def restated(pt: MapPoint, others: list[MapPoint]) -> bool:
        return any(
            _same_point(pt.text, o.text, exacting=pt.kind in _EXACTING or o.kind in _EXACTING)
            for o in others
        )

    new = [g for g in given if not restated(g, old_points)]
    keep, recopied = [], []
    for pt in sticky:
        if restated(pt, given):
            keep.append(pt)  # the model kept it; rule 6 folds the two
            continue
        # The model's own copy first, wherever it was listed: found by review,
        # a revision listed before the copy was taken as the stand-in, and
        # the copy (that had dropped "more") stayed beside it.
        match = next((g for g in new if _copied(pt, g) and _replaces(pt, g)), None) or next(
            (g for g in new if _replaces(pt, g)), None
        )
        if match is None:
            keep.append(pt)
            continue
        new.remove(match)
        if _copied(pt, match) and bool(_EXTRA_RE.search(pt.text)) != bool(_EXTRA_RE.search(match.text)):
            keep.append(pt)
            recopied.append(match)
    return keep, recopied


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
            if pt.kind in owned and k.kind in owned and pt.who and k.who and pt.who.casefold() != k.who.casefold():
                # ...unless one names the other's owner: "Ana covers the Dec
                # 25 night instead of Tom" is Tom's decision handed on. Dated
                # the same minute, which came last is unknown, and both stay:
                # the listing order would otherwise pick which one stood.
                if pt.at == k.at or not (_words(k.who) & _words(pt.text) or _words(pt.who) & _words(k.text)):
                    continue  # Dev's action and Maria's action are two actions
            if _overturns(pt, k):
                # "Tom covers the Dec 25 night", then "Tom will not cover the
                # Dec 25 night": the same decision taken back (or the other
                # way round). The later stands, as it does when the model
                # drops the first (rule 5); side by side the two read as the
                # room having decided both.
                if pt.at > k.at:
                    kept[i] = pt
                break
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


def _overturns(a: MapPoint, b: MapPoint) -> bool:
    """Is one of two decisions (or two actions) the other taken back: the
    same words exactly, but for a "not", said at different minutes? Any other
    difference makes them two decisions ("Approve overtime for weekdays" /
    "Do not approve overtime for weekends"), and so does saying both in the
    same minute, because then which came last is unknown."""
    if a.kind != b.kind or a.kind not in ("decided", "action") or a.at == b.at:
        return False
    if _negated(a.text) == _negated(b.text):
        return False
    wa = _words(_spell_dates(_NEGATION_RE.sub(" ", a.text)))
    wb = _words(_spell_dates(_NEGATION_RE.sub(" ", b.text)))
    return bool(wa) and not _unmatched(wa, wb) and not _unmatched(wb, wa)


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

async def _map_chat(client, settings, system, user, **kwargs):
    """chat_json for the map, which fetches its own model when it is missing."""
    try:
        return await _ollama.chat_json(client, settings, system, user, **kwargs)
    except _ollama.ModelNotDownloaded as exc:
        from ..setup import mapmodel

        mapmodel.start_map_download()
        raise MapModelDownloading(
            f"The meeting map's model {exc.model} is not on this PC yet, so it is "
            "downloading now (about 8 GB; the dashboard's Settings tab shows how "
            "far). The map starts once it is there, and runs locally."
        ) from exc


class MapModelDownloading(RuntimeError):
    pass


async def run_map(
    window_text: str,
    attendees: list[str],
    previous: TimelineMap,
    up_to: int,
    settings: Settings,
    *,
    report: dict | None = None,
    notes: list[str] | None = None,
) -> TimelineMap:
    """Rebuild the meeting map from the previous one and what was said since.

    ``notes`` turns this into a rebuild of the printed map (run_final_map): the
    meeting is over, the text is the final transcript, and these are the notes'
    decisions and actions, one line each, to be used word for word.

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
        if previous.stretches:
            map_block += "\nStretches so far: " + json.dumps(
                [{"at": st.at, "name": st.name} for st in previous.stretches], ensure_ascii=False
            )
        if shown != {s.id for s in previous.subjects}:
            map_block += (
                "\n(Subjects listed without points keep the points they "
                "already have. Give them an empty points array unless the "
                "transcript adds to them.)"
            )
    else:
        map_block = "MAP SO FAR: (empty — this is the first build of the map)"
    terms = mapterms.load()
    if notes is None:
        system = MAP_SYSTEM_PROMPT
        head = (
            f"Attendees: {attendee_line}\n"
            f"The meeting is now at minute {up_to}.\n\n"
            f"{mapterms.prompt_block(terms)}"
            f"{map_block}\n\n"
            f"What has been said since minute {since}: a PARTIAL, ROUGH live "
            "transcript, machine-transcribed, so names may be misspelled. [mm] "
            "marks the minute.\n\n"
        )
    else:
        system = FINAL_MAP_SYSTEM_PROMPT
        head = (
            f"Attendees: {attendee_line}\n"
            f"This stretch runs to minute {up_to}.\n\n"
            f"{mapterms.prompt_block(terms)}"
            f"{_notes_block(notes)}"
            f"{map_block}\n\n"
            f"The final transcript from minute {since} to minute {up_to}. "
            "[mm] marks the minute.\n\n"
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
        - _ollama.estimate_tokens(system)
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
        parsed = await _map_chat(
            client, settings, system, user_prompt,
            num_predict=settings.LIVE_MAP_REBUILD_NUM_PREDICT,
            temperature=settings.EXTRACT_TEMPERATURE,
            model=settings.map_model,
            keep_alive=settings.live_keep_alive,
        )
    # An answer with no map in it (a wrong key, an empty list, {}) would
    # come back as the previous map with its mark moved on: the laptop takes
    # the speech as read, and that stretch of the meeting is never mapped.
    # Failing it keeps the speech for the next try. (An empty FIRST map is an
    # answer: nothing worth mapping has been said yet. A first map that
    # lists subjects none of which is usable is not.)
    found = _subjects_list(parsed)
    if found is None:
        raise MapAnswerError("the AI's answer held no map (no list of subjects in it)")
    report = report if report is not None else {}
    # Usable: a subject with a title, or the id of one already on the map.
    # Neither ({"subjects": [{}]}) is no map, however long the list.
    known = {s.id for s in previous.subjects}
    if (previous.subjects or found) and not any(
        p["title"] or p["id"] in known for p in _coerce_proposals(parsed, up_to)
    ):
        raise MapAnswerError("the AI's answer held no map (it listed no usable subjects)")
    result = reconcile_map(previous, parsed, up_to, shown=shown, report=report)
    result.stretches = merge_stretches(previous.stretches, _coerce_stretches(parsed), result)
    # Held to the room's spellings, not only told them.
    result = mapterms.apply_map(result, terms)
    if report.get("restored") or report.get("renumbered"):
        log.info(
            "Map rebuild reconciled: restored %s, renumbered %s",
            report.get("restored"), report.get("renumbered"),
        )
    return result


def _notes_block(notes: list[str]) -> str:
    """The notes' decisions and actions for the final map's prompt."""
    lines, used = [], 0
    for line in notes:
        line = _clean_text(line, 160)
        if not line:
            continue
        if used + units(line) + 3 > _NOTES_UNITS:
            break
        lines.append(f"- {line}")
        used += units(line) + 3
    if not lines:
        return ""
    return "NOTES (the meeting's decisions and actions, as the notes word them):\n" + "\n".join(lines) + "\n\n"


def notes_lines(summary) -> list[str]:
    """``decided: ...`` and ``action (who): ...`` lines from a MeetingSummary."""
    if summary is None or isinstance(summary, str):
        return []
    out = [f"decided: {d}" for d in summary.decisions]
    for a in summary.actionItems:
        out.append(f"action ({a.owner}): {a.task}" if a.owner else f"action: {a.task}")
    return out


def minute_marked(segments, *, start_index: int = 0) -> list[tuple[int, int, str]]:
    """The transcript as (minute, end minute, text) pieces, with a [mm] marker
    wherever the minute changes, as the laptop marks the live draft."""
    out, last = [], None
    for seg in segments[start_index:]:
        text = " ".join(str(getattr(seg, "text", "") or "").split())
        if not text:
            continue
        minute = max(0, int(float(getattr(seg, "start", 0) or 0) // 60))
        end = max(minute, int(float(getattr(seg, "end", 0) or 0) // 60))
        marker = f"[{minute:02d}] " if minute != last else ""
        out.append((minute, end, marker + text))
        last = minute
    return out


async def run_final_map(transcript, attendees: list[str], summary, settings: Settings) -> TimelineMap:
    """The map printed in the notes: rebuilt from the FINAL transcript after the
    meeting, a stretch at a time, each rebuild checked against the one before
    (reconcile_map) exactly as the live map is.

    The live map is never an input: it is built from the rough draft and dies
    with the session. Nor are corrections made on the TV: they belong to that
    session. The room's spellings list is (run_map reads it).
    """
    pieces = minute_marked(transcript.segments or [])
    if not pieces:
        text = " ".join(str(transcript.text or "").split())
        if not text:
            return TimelineMap()
        pieces = [(0, 0, "[00] " + text)]
    notes = notes_lines(summary)
    budget, _ = prompt_budget(settings, FINAL_EXCERPT_CHARS)
    budget = max(MIN_EXCERPT_CHARS, budget - min(_NOTES_UNITS, sum(units(n) + 3 for n in notes)))
    current = TimelineMap()
    window: list[str] = []
    used = 0
    up_to = 0

    async def rebuild(previous: TimelineMap) -> TimelineMap:
        return await run_map(
            " ".join(window), attendees, previous, max(up_to, previous.upTo), settings, notes=notes,
        )

    for minute, end, text in pieces:
        cost = units(text) + 1
        if window and used + cost > budget:
            current = await rebuild(current)
            window, used = [], 0
            if not text.startswith("["):
                text = f"[{minute:02d}] {text}"
                cost = units(text) + 1
        window.append(text)
        used += cost
        up_to = max(up_to, end)
    if window:
        current = await rebuild(current)
    return current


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
    terms = mapterms.load()
    user_prompt = (
        f"Attendees: {attendee_line}\n\n"
        f"{mapterms.prompt_block(terms)}"
        f"SUBJECTS ON THE MAP:\n{listed}\n\n"
        "The last few minutes, as a PARTIAL, ROUGH live transcript "
        "(machine-transcribed; names may be misspelled):\n\n"
        f"{window_text}"
    )
    async with httpx.AsyncClient(timeout=_live_timeout(settings)) as client:
        parsed = await _map_chat(
            client, settings, NOW_SYSTEM_PROMPT, user_prompt,
            num_predict=NOW_NUM_PREDICT,
            temperature=settings.EXTRACT_TEMPERATURE,
            model=settings.map_model,
            keep_alive=settings.live_keep_alive,
        )
    return mapterms.apply_now(reconcile_now(parsed, subjects), terms)
