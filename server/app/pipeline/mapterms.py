"""Spellings the room has corrected on the meeting map, kept for good.

The live transcript is rough: whisper writes "Prya" for Priya and "Kaiser
Permanenty" for Kaiser Permanente, and the map model copies whatever it hears.
When the operator corrects the map, the laptop sends the wrong and right forms
here, and from then on every map, in this meeting and every later one:

  * is TOLD them, in the prompt (``prompt_block``), so the model writes the
    right form while it builds, even where the transcript still has the wrong
    one; and
  * is HELD to them (``apply_map`` / ``apply_now``) after it answers, because a
    small model told is not a small model that listens.

Stored as JSON in the config home beside server.env, not in server.env: it is
a list that grows, edited from the laptop, and nothing else reads it. Bounded
(``MAX_TERMS`` pairs, newest kept) so the prompt stays bounded too — the map's
prompt is sized by subjects, never by how long the room has used the app.

Map only. These never reach the transcript, the summary or the PDF: the map
lives on the live draft's side of that line (see CLAUDE.md).
"""

from __future__ import annotations

import json
import logging
import re
import threading
from pathlib import Path

from .. import config
from ..models import NowLine, TimelineMap

log = logging.getLogger(__name__)

FILE_NAME = "map_terms.json"
MAX_TERMS = 120
MAX_LEN = 60
# The prompt carries the newest of them, up to this many characters.
PROMPT_CHARS = 1500

_lock = threading.Lock()


def path() -> Path:
    return config.config_home() / FILE_NAME


def _one_line(value) -> str:
    return " ".join(str(value or "").split())[:MAX_LEN]


def clean(items) -> list[dict]:
    """Pairs that can be applied: both sides set, different, no repeats.

    The newest pair for a wrong form wins, and the list keeps its newest
    MAX_TERMS. Order is oldest first, as stored.
    """
    out: dict[str, dict] = {}
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        wrong = _one_line(item.get("wrong"))
        right = _one_line(item.get("right"))
        if not wrong or not right or wrong == right:
            continue
        key = wrong.casefold()
        out.pop(key, None)  # re-inserted at the end: the newest
        out[key] = {"wrong": wrong, "right": right}
    # A right form that is itself someone's wrong form would undo itself.
    pairs = [p for p in out.values() if p["right"].casefold() not in out or out[p["right"].casefold()] is p]
    return pairs[-MAX_TERMS:]


def load() -> list[dict]:
    try:
        raw = json.loads(path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except Exception as exc:  # a hand-edited file gone wrong costs the list, not the map
        log.warning("Could not read %s: %s", path(), exc)
        return []
    return clean(raw.get("terms") if isinstance(raw, dict) else raw)


def save(items) -> list[dict]:
    terms = clean(items)
    p = path()
    with _lock:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps({"version": 1, "terms": terms}, indent=2), encoding="utf-8")
        tmp.replace(p)
    return terms


def add(items) -> list[dict]:
    """Learned pairs on top of what is kept (a correction can be corrected)."""
    with _lock:
        current = load()
    return save(current + clean(items))


def _pattern(wrong: str) -> re.Pattern:
    # Whole words only: "Al" -> "Alan" must not turn "Allergy" into "Alanlergy".
    return re.compile(r"(?<!\w)" + re.escape(wrong) + r"(?!\w)", re.IGNORECASE)


def apply_text(text: str, terms: list[dict]) -> str:
    if not text or not terms:
        return text
    for t in terms:
        text = _pattern(t["wrong"]).sub(lambda _m, r=t["right"]: r, text)
    return text


def apply_map(m: TimelineMap, terms: list[dict]) -> TimelineMap:
    if not terms:
        return m
    for s in m.subjects:
        s.title = apply_text(s.title, terms)
        for p in s.points:
            p.text = apply_text(p.text, terms)
            p.short = apply_text(p.short, terms)
            p.who = apply_text(p.who, terms)
    for st in m.stretches:
        st.name = apply_text(st.name, terms)
    return m


def apply_now(n: NowLine, terms: list[dict]) -> NowLine:
    if terms:
        n.title = apply_text(n.title, terms)
        n.gist = apply_text(n.gist, terms)
    return n


def prompt_block(terms: list[dict]) -> str:
    """The newest corrections, as a block for the user prompt ('' for none)."""
    lines: list[str] = []
    used = 0
    for t in reversed(terms):
        line = f'"{t["wrong"]}" -> "{t["right"]}"'
        if used + len(line) + 1 > PROMPT_CHARS:
            break
        lines.append(line)
        used += len(line) + 1
    if not lines:
        return ""
    return (
        "SPELLINGS the room has corrected. The transcript may still have the "
        "left-hand form; always write the right-hand one:\n" + "\n".join(lines) + "\n\n"
    )
