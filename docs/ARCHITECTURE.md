# Architecture

Two machines, one repo. The **laptop** runs an Electron app (UI, keyboard
capture, local PDF rendering). The **home PC** runs a FastAPI job service that
owns everything heavy or credentialed: GPU transcription, LLM summarization,
and the Gmail SMTP send. Tailscale connects them with an authenticated HTTPS
URL; a shared bearer token authenticates every job request on top of that.

## Components

```mermaid
flowchart LR
    subgraph Laptop["Laptop (Windows, meeting room)"]
        R["Renderer UI<br/>details form / Q&A capture / generate"]
        P["Preload<br/>contextBridge → window.api"]
        M["Main process<br/>config · IPC · homeClient · pdf.js · emailer"]
        F["src/renderer/fonts + brand<br/>AHMC faces (OFL) and lockup, bundled"]
        R <--> P <--> M
        F --> M
    end

    subgraph HomePC["Home PC (Windows, always on, RX 7900 XTX)"]
        A["FastAPI :8080<br/>routes/health · routes/jobs"]
        W["Worker loop<br/>(one job at a time)"]
        S["JobStore<br/>DATA_DIR/&lt;id&gt;/job.json"]
        FF["ffmpeg<br/>16 kHz mono PCM"]
        WC["whisper.cpp<br/>Vulkan build, ggml-large-v3-turbo.bin"]
        OL["Ollama (native Windows)<br/>gemma4:26b<br/>/api/chat, num_ctx=32768"]
        SM["email/sender<br/>smtp.gmail.com:465 (App Password)"]
        A --> W --> FF --> WC --> OL
        A <--> S
        W <--> S
        A --> SM
    end

    M -- "Tailscale HTTPS<br/>tailscale serve --bg 8080<br/>Authorization: Bearer …" --> A
    SM --> G["Gmail → preset recipients"]
```

## Packaging & distribution

The project ships as **two unsigned Windows installers**, built by CI
(`.github/workflows/build-installers.yml`) on `windows-latest` runners and
attached to a GitHub Release on each `v*` tag:

- **Laptop** — `MeetingMaster-Setup-<version>.exe`, the Electron app packaged
  with electron-builder (NSIS target). Artifact `laptop-installer`.
- **Home server** — `MeetingMaster-HomeServer-Setup.exe`, the FastAPI server
  frozen with **PyInstaller** (onedir) and wrapped with **Inno Setup**. The
  installer bundles the native tools the pipeline shells out to: `ffmpeg.exe`
  and the **Vulkan** whisper.cpp CLI (`whisper-cli.exe` + its ggml/whisper
  DLLs), staged into `installer/server/bin/` by CI — the whisper.cpp Vulkan
  build is compiled from source in the workflow. The **AI models are not
  bundled** (they are large and change); they're downloaded on first run.
  Artifact `homeserver-installer`.

Both installers are per-user (no admin) and unsigned (SmartScreen "More info →
Run anyway"; optional Authenticode signing is noted in the docs).

**First-run setup page.** Instead of hand-edited env files, the home server
serves a setup page at `http://127.0.0.1:8080/setup`. Until a `BEARER_TOKEN` is
saved the server is in **setup mode** (`Settings.is_configured` is false and
`/jobs` is refused). The page collects email settings + recipients, drives
**guided dependency installs** (Ollama, Tailscale, and the whisper/Ollama
models) behind Install buttons, and, once Tailscale is signed in and the token
is generated, emits a **Connection Code**.

**Connection-code pairing.** The Connection Code bundles the home server's
tailnet URL and the shared bearer token into one string. Pairing the laptop is
"paste the code into Settings" — no manually matched tokens, no typed URLs. The
laptop derives its `HOME_SERVER_URL` + `BEARER_TOKEN` from the code.

**Config home + auto-start.** The server reads/writes its settings, models, and
job data under a writable per-user directory — `%APPDATA%\MeetingMaster` on
Windows (see `server/app/config.py` → `config_home()`), never the read-only
install folder. The installer registers the server to **auto-start at login**
with a **tray icon**; Tailscale and Ollama likewise start at login, so a reboot
brings the whole stack back with no manual steps.

## Job state machine

States are defined once in `app/src/shared/schema.js` (`JOB_STATES`) and must
stay in sync with `server/app/models.py` (`JobState`).

```mermaid
stateDiagram-v2
    [*] --> queued: POST /jobs (202)
    queued --> normalizing: worker dequeues
    normalizing --> transcribing: ffmpeg OK
    transcribing --> summarizing: whisper.cpp OK
    summarizing --> ready: summary + Q&A candidates stored
    ready --> pdf_received: POST /jobs/{id}/pdf
    pdf_received --> emailed: SMTP send OK
    queued --> failed: pipeline error
    normalizing --> failed: pipeline error
    transcribing --> failed: pipeline error
    summarizing --> failed: pipeline error
```

Notes:

- `READY_STATES = [ready, pdf_received, emailed]` — the transcript and summary
  exist and the PDF may be rendered/(re)posted. `POST /jobs/{id}/pdf` is valid
  in any of these three states, so a failed email can be retried by posting the
  PDF again.
- If the email leg fails, the job stays in `pdf_received` (the PDF **was**
  stored) and the response carries the error — see the API reference below.
- On server restart, any job that was **not** in a terminal state
  (`ready`/`pdf_received`/`emailed`/`failed`) is marked `failed` with a
  "re-upload the audio" error, because the in-memory queue and any running
  subprocesses are gone.

## HTTP API reference (home server, port 8080)

Auth: every endpoint except `/health` requires
`Authorization: Bearer <token>`, checked with a constant-time compare against
the `BEARER_TOKEN` saved by the setup page (in the config home's `server.env` —
`%APPDATA%\MeetingMaster\server.env` on Windows). Missing/mismatched token →
`401`; an empty token means the server is still in setup mode and refuses jobs.

### `GET /health`

- Auth: **none** (deliberately — reachability probes need no secret).
- Response: `200`

  ```json
  {"status": "ok"}
  ```

### `POST /jobs`

- Auth: Bearer token.
- Body: `multipart/form-data` with two parts:
  - form field `meeting` — the Meeting JSON as a **string** (validated;
    `400` on bad JSON or wrong shape),
  - file field `file` — the audio (WAV).
- The upload is streamed to disk in ~1 MB chunks — the server never reads the
  whole (~600 MB) file into RAM — and the job is **enqueued** for the
  background worker; nothing is processed inline in the request.
- Response: `202`

  ```json
  {"id": "20260716-143201-a1b2c3"}
  ```

Meeting JSON shape (what the renderer builds and `POST /jobs` validates):

```json
{
  "schemaVersion": 1,
  "details": {
    "title": "str",
    "date": "YYYY-MM-DD",
    "time": "HH:MM",
    "attendees": ["str"]
  },
  "cards": [
    { "id": "str", "question": "str", "answer": "str", "participant": "str" }
  ],
  "recipients": ["str"],
  "options": { "whisperModel": "large-v3-turbo", "emailMode": "home" }
}
```

`recipients` is optional; empty/absent means the server uses its preset list
(`config/recipients.json`).

### `GET /jobs/{id}`

- Auth: Bearer token.
- Response: `200` with the Job record, `404` if the id is unknown.

Job record shape:

```json
{
  "id": "str",
  "state": "queued | normalizing | transcribing | summarizing | ready | pdf_received | emailed | failed",
  "createdAt": "iso8601",
  "updatedAt": "iso8601",
  "meeting": { "…": "MeetingJSON as uploaded" },
  "transcript": {
    "text": "str",
    "segments": [ { "start": 0.0, "end": 9.2, "text": "str" } ],
    "warning": "str or null"
  },
  "summary": {
    "overview": "str (one paragraph, at most 700 characters; empty before v0.26.0)",
    "keyTakeaways": ["str"],
    "keyInsights": ["str"],
    "decisions": ["str"],
    "actionItems": [ { "task": "str", "owner": "str", "due": "str", "priority": "high|normal|low" } ],
    "keyFigures": ["str"],
    "topics": ["str"]
  },
  "questions": [
    { "question": "str", "answer": "str", "answerer": "str", "directedTo": "str", "confidence": "high|low" }
  ],
  "map": { "subjects": ["…TimelineMap, as the live map's"], "upTo": 90 },
  "mapError": "str or null",
  "pdf": { "received": false, "emailed": false },
  "error": null
}
```

`map` is the meeting map the PDF prints (v0.26.0): rebuilt during the AI
stages from the FINAL transcript, in the notes' own words
(`livemap.run_final_map`), never the live map. It is `null` when there is
none, and `mapError` then says why (the map step failed, or `LIVE_MAP` is
off). A failed map never fails the job.

`transcript` and `summary` are `null` until their pipeline stage completes;
`error` is `null` unless `state` is `failed`. Segment `start`/`end` are
**seconds** (float) — the server converts whisper.cpp's millisecond offsets.

### `POST /jobs/{id}/overview`

- Auth: Bearer token. Also on the Drive relay's allowlist.
- Body: `{ "summary": { …the notes as they stand in the laptop's editor } }`.
- Response: `200` `{ "overview": "str" }` — one paragraph written from those
  notes (and the transcript, when it fits whole). It changes nothing on the
  job: the laptop puts it in the editor for the operator to read and save.
  `404` unknown job, `409` no transcript yet, `502` the AI step failed.
- Used by **Write it from these notes** in Edit summary, for meetings
  summarized before v0.26.0, so they need no second Start AI.

### `POST /jobs/{id}/answers`

- Auth: Bearer token.
- Body:

  ```json
  {
    "questions": [ { "id": "str", "question": "str", "atMs": 125000 } ],
    "attendees": ["str"]
  }
  ```

- Drafts an answer for each question from **only the slice of transcript around
  the moment it was written down** — 45 s before `atMs` through 210 s after —
  rather than the whole recording. `atMs` is the elapsed recording time the
  laptop stamped onto the card at capture (`null` for cards captured outside a
  recording, which fall back to the full transcript). Answering is one bounded-
  concurrency chat call per question, so one bad question can't sink the batch.
- Requires a transcript: unknown id → `404`, no transcript yet → `409`, Ollama
  unreachable → `502`. At most 25 questions per request.
- Response: `200`

  ```json
  {"answers": [ { "id": "str", "answer": "str", "answerer": "str", "confidence": "high|low" } ]}
  ```

  An empty `answer` means the window did not contain one — the laptop leaves
  that card blank rather than inventing something.

### Two transcripts, and which one becomes the notes

There are two transcripts in this system, and they never mix:

| | Live draft | Notes transcript |
| --- | --- | --- |
| Made by | whisper.cpp `small`/`base` on the **laptop**, 15-second windows | whisper.cpp `large-v3-turbo` on the **home server**, whole recording |
| Exists | during the meeting | after the recording is uploaded |
| Stored | in memory only (`liveTranscript.js`, a module-local string) | `job.transcript`, persisted |
| Feeds | the operator's own reading, the live-suggestion loop, and the meeting progress map | the summary, the Q&A extraction, answer drafting, the AI prompt, the PDF |

**The live draft never reaches the AI that writes the notes.** It is a rough
pass from a small model over short windows and it is not good enough to base a
document on. The guarantee is structural, not a convention: the live pane keeps
its text in a module-local and never touches `ctx.state`, the uploaded meeting
JSON has no transcript field for draft text to ride along in, and every
assignment to `state.transcript` comes from a server job.
`app/test/unit/transcriptSource.test.js` enumerates those writers and fails if a
new one appears, because "keep the live text so the AI has more to work with" is
a change that looks helpful and silently degrades every meeting.

The **meeting progress map** sits on the live draft's side of that line and dies
with it: it is built from the draft, held in the main process, never persisted,
and never an input to the notes. `mapWiring.test.js` pins that it cannot reach
`state.transcript`, the PDF, or the saved meeting.

**Transcript damage is reported, not hidden.** Whisper hallucinates a filler
phrase over quiet or non-speech audio and repeats it, sometimes for pages — the
transcript still *looks* like a transcript, so it flows into the summary as if
it were speech. `transcribe.detect_repetition_loop` catches a phrase repeated
6+ times consecutively and sets `transcript.warning`; the laptop raises it as a
problem card before Start AI, which is the one moment it can change what the
operator does. The cause is also addressed: `WHISPER_MAX_CONTEXT=0` disables the
prompt carry-over that makes such a loop self-sustaining.

### Mid-meeting live features

**Two** features, not one, and the distinction is load-bearing: the live
suggestions rail and the meeting progress map have separate switches, separate
loops on the laptop and separate failure counters, so one being off — or
failing all meeting — has no effect on the other.

They are also separate ASKS rather than one combined call. A single reply
carrying both would lose the whole tick, both halves, to one malformed JSON
object; a local model gets JSON wrong often enough for that to be a design
input rather than a worry.

All five endpoints are bearer-gated and stateless (no job, no store, nothing
persisted). The post-meeting pipeline over the full transcript stays the quality
backstop, so every failure here is degradable.

| Endpoint | What it does |
| --- | --- |
| `GET /live/config` | How to drive both loops: `{enabled, intervalSec, windowChars, timeoutSec, clientTimeoutSec, model, provider, map: {enabled, style: "rebuild", intervalSec, windowChars, clientTimeoutSec, nowIntervalSec, nowWindowChars, nowClientTimeoutSec}}`. Fetched once per session. A laptop that finds no `style: "rebuild"` is talking to an older server and says so on the map instead of asking. |
| `POST /live/warmup` | Loads the live model into VRAM (`keep_alive`) so the first ask doesn't pay for it. Never raises — `{ok, model, latencyMs, error}` IS the diagnosis. |
| `POST /live/questions` | `{transcriptWindow, attendees, alreadyFlagged}` → `{questions: [ExtractedQuestion]}`. Ollama unreachable/garbled → `502`; empty window → `422`. |
| `POST /live/map` | `{transcriptWindow, attendees, previous, elapsedMin}` → `TimelineMap` — the WHOLE map, rebuilt from the previous one plus the speech since, and checked against the previous one before it leaves. Same status codes, gated on `LIVE_MAP`. |
| `POST /live/now` | `{transcriptWindow, attendees, subjects}` → `{subject, title, gist}` — one line: which subject the room is on, and what is being said about it. Same status codes and gate. |

Three answers the laptop must tell apart, hence three status codes — a single
"it failed" would make the loop punish the server for behaving correctly:

| Code | Meaning | What the laptop does |
| --- | --- | --- |
| `503` | Switched off on the dashboard | Says so in the rail and stops asking |
| `409` | A pipeline job holds the GPU | Says the home server is busy, retries sooner than its interval (45 s for questions, 30 s for the map and its Now line), and does **not** count a failure. A busy Now ask on its own is silent; the map's status line says so when a rebuild is turned away. |
| `502` | The AI genuinely failed | Reports it. Questions: three in a row drop to a 2-minute backoff. The map: retried in two minutes, twice, then at its usual interval (below). |

This path used to return `insights` as well — candidate **Key Insights** the
operator kept into the summary. Retired in v0.22.0: the same tick budget now
builds the **meeting progress map** instead, which shows where the meeting has
got to rather than offering one-line lessons to approve. The summary's
`keyInsights` is unaffected — it comes from the post-meeting pass over the full
transcript, which was always the higher-quality source.

Both loops run on **Ollama and `settings.live_model`**, whatever `AI_PROVIDER`
says, and they share that one model deliberately: a separate map model would
make Ollama unload and reload between the two asks on every tick they share.
They also never ask at once — a try-lock in the main process (`liveGpuLock.js`)
applies the same rule to the live loops that `_require_gpu_free` applies to
the pipeline. It is a TRY-lock, not a queue: a queued ask would wait out the
other's 110-second timeout and then ask with a window that had gone stale while
it waited, whereas a skipped tick costs nothing because each loop keeps its own
high-water mark and the unread speech goes into the next ask whole.

Four rules these features are built around, all learned from them not working:

- **The server owns the configuration.** Everything (on/off, `LIVE_MODEL`,
  interval, window, timeout, keep-alive, token budget) lives in `server.env` and
  is edited on the dashboard's **Settings → Live suggestions**, with a **Test
  live suggestions** button that runs the real path over a fixed sample
  conversation. The laptop has no live-suggestion settings of its own — it asks.
- **`clientTimeoutSec` > `timeoutSec`, always.** The laptop must be the more
  patient of the two. It was not: a hard-coded 45 s client timeout against a
  60 s server budget meant a home PC running a big model failed *every* ask
  from the client side while answering fine — three failures, then a two-minute
  backoff, and the feature was dead for the rest of the meeting. Nothing on
  screen said so either, which is why the rail now carries a status line.
- **Warm up, THEN ask.** The laptop awaits `/live/warmup` before scheduling its
  first ask. An ask fired during a cold model load queues behind that load
  inside Ollama and can burn its whole timeout waiting — which made the first
  suggestion of the meeting, the one that tells the operator this works at all,
  the single most likely to fail.
- **Never compete with the pipeline for the GPU.** `/live/questions`,
  `/live/map`, `/live/now` and `/live/warmup` answer `409` while any job is `transcribing`
  or `summarizing`.
  A live ask and a pipeline stage are two models wanting the same VRAM; with a
  separate `LIVE_MODEL` they can thrash Ollama into unloading and reloading
  between every call, making both slow. (`normalizing` is brief CPU ffmpeg work
  and doesn't count.)
- **The map has its own model** (`MAP_MODEL`, v0.25.0; a 4-bit Gemma 4 12B,
  `gemma4:12b-it-q4_K_M`, by default, blank = the live model), used by both `/live/map` and `/live/now`.
  The owner's call: a whole-map rebuild on the summary-sized model took long
  enough to feel broken. `/live/warmup` loads it beside the live model.

Asks also skip the network when there is nothing to ask about: fewer than ~200
new characters of draft transcript since the last successful ask (~600 for a map
rebuild, ~120 for its Now line), and the tick is skipped. The questions rail
says the room has gone quiet once it has been quiet for a while; the map just
looks again at its next tick (every minute until its first map). The window sent is anchored just before where
the previous ask ended (with ~600 characters of overlap for questions, so a Q&A
pair split across two asks survives whole, and ~300 for a map rebuild, so a
sentence is read whole) rather than being a blind tail slice — less prompt, and
far less already-mined text to filter back out as duplicates.

When `LIVE_SUGGESTIONS` is false, `/live/config` answers `enabled: false`
(a normal answer, not an error) and `/live/questions` + `/live/warmup` return
`503`. `LIVE_MAP` does the same for `/live/map` and `/live/now`, independently.

### The meeting map (v0.22.0; rebuilt as a Timeline in v0.24.0)

A picture of where the meeting has got to, built from the live draft transcript
and shown in its own tall, always-on-top window. It is made for the right 30 %
of the meeting-room TV, beside whatever is presented on the other 70 %, and is
read from across the room — by the people who were there, and by the people
who walked in late. It replaced the live rail's *key insights* half; the rail
still offers questions.

**What it shows** (option A, *Timeline*, as the owner chose it from a board of
three): the subjects the meeting has discussed, down a time rail, in the order
it turned to them. A return to a subject is a new chapter with a back arrow;
the subject's points sit at its latest chapter and the earlier ones keep only
their time and title, in grey. Each subject keeps at most three points, each
marked by shape as well as colour (decided, open question, action, point), and
a point can name another subject it links to. Under the map, the **Now line**:
which subject the room is on, and what is being said about it, as of when. The
Now line is a setting on the window (on by default), remembered per laptop.

**Two asks, on two cadences, and one at the end.**

| Ask | Cadence | Window | Returns |
| --- | --- | --- | --- |
| Rebuild, `POST /live/map` | every `LIVE_MAP_REBUILD_SEC` (600 s); the first at min(5 min, interval) | everything said since the last rebuild, up to `LIVE_MAP_EXCERPT_CHARS`, with `[mm]` minute markers | the whole map |
| Closing rebuild, the same route | once, at Stop | what was said since the last rebuild (up to three excerpts) | the whole map |
| Now, `POST /live/now` | every `LIVE_NOW_INTERVAL_SEC` (120 s); the first at 60 s | the last ~2,500 characters | one line |

**The closing rebuild.** Without it the map stopped at the last ten-minute
mark, and whatever the meeting decided in its last minutes — often the minutes
that matter — was never on it, under a header that said *Ended*. At Stop,
`liveMap.stop()` reads the speech since the last rebuild while the transcript
still exists (`ipc.js` stops the map before the transcriber), and sends it as
one more rebuild; the header reads *Map up to … · adding the last minutes*
meanwhile. A rebuild in flight at Stop lands after all — it is this meeting's
map — and the closing one goes on from where it stopped, or from the mark if
it failed. It takes the GPU lock like any ask and never queues for it — a
busy GPU (409) is tried again up to three times, thirty seconds apart
(`CLOSING_BUSY_TRIES`, `BUSY_RETRY_MS`), and a meeting started meanwhile
ends the tries — but first it waits for any Now or questions ask that Stop walked away from to
come back (`liveGpuLock.whenSettled`, bounded by that ask's own time limit —
the home server's, with Google Drive's slack on top — never a fixed figure),
so it is never sent beside one. Its
answer is kept only while it is still the closing under way: a meeting started
since, or `idle()`, has the TV now. If it fails, the map stays and the window
says, over it, that its last minutes could not be added, and why. None when
the map is off, when less than a couple of hundred characters were said since
the last rebuild, or when live transcription had already stopped (its text
went with it).

**An answer with no map in it is a failure, not an empty map.** A small model
sometimes answers with the right content under another key, an empty list, or
`{}`. Read as a map, that came back as the previous map with its mark moved
on, so the laptop took the speech as read and that stretch of the meeting was
never mapped. `run_map` now reads `subjects` in any capitalisation, one object
down (`{"map": {"subjects": [...]}}`) or as the whole answer, and answers 502
*the AI's answer held no map* when there is none, or when it lists none while
a map exists — or lists nothing usable: a subject with neither a title (read
from "title", "name", "topic" or "subject") nor the id of one already on the
map, such as `{"subjects": [{}]}` — on the first rebuild as on any other.
The laptop's mark moves only when a rebuild lands, so the next rebuild reads
the same speech again, and the window says so. (An empty first LIST is an
answer: nothing worth mapping has been said yet.)

**The map is rebuilt whole, not patched.** v0.22.0 sent the model a digest and
took back a list of changes. That kept ids stable, but a diff format can only
add: it cannot rename a subject once it is clear what it is, merge two that
turned out to be one, or swap an answered question for the decision that
answered it. Those are the edits that keep a map readable, and without them it
stopped being readable around minute forty. So each rebuild sends the previous
map (rendered within `LIVE_MAP_PREVIOUS_CHARS`) plus the speech since, and gets
the whole map back.

Rebuilding whole has one cost: a small local model asked to copy a map forward
will, sooner or later, forget a subject, reuse `s1` for something new, move a
visit into the past, or drop a decision while rewording the rest. None of that
may reach the TV, because history is history. `livemap.reconcile_map` checks
every answer against the previous map before it leaves, deterministically:

1. Every previous subject survives. One the model left out comes back as it
   was, less any point the model moved into another subject (a merge it did
   not declare); one the model names as merged into another is folded into
   that one. A point counts as moved only when it reappears elsewhere as the
   same kind, with the same owner, at the minute it was said (give or take
   the rebuild's overlap), in the same words or, at that very minute,
   reworded ("Maria covers Dec 26" → "Maria takes the Dec 26 shift"). A
   point that is only alike — an open question asking the decision again,
   another person's action in the same words, "Budget approved" decided
   about another budget at another time — moved nowhere, and stays. Nor is
   a point another subject already had in the previous map evidence of a
   move, at whatever minute: Radiology's own "Budget approved" since minute
   6, or since 30, says nothing about Pharmacy's at 4 (counted as moved, it
   left Pharmacy and folded into Radiology's own, and two decisions showed as
   one). Nor is one said after the previous mark at another minute: that is
   new speech, and "Radiology budget approved for Q1" a minute after the mark
   is Radiology's own, not Pharmacy's "Budget approved for Q1" moved. An owner the model left off
   is not another owner. A subject the model listed is not given back a
   point it moved either, so a moved decision shows once, where the model
   put it. Not caught: a moved decision the model also re-dated to now,
   which shows in both places.
2. **A previous id reused for something unrelated is a new subject**, with a
   fresh id. Small models reach for `s1` every time, and without this rule a
   new subject overwrites an old one and the map stops growing while looking
   as if it works. When the reused id brings new speech (a visit or a point
   after the previous mark), it keeps its subject only if its title is the
   old one or just adds to it — each having a word the other lacks makes two
   ("Pharmacy budget review" / "Nursing budget review") — or if it shares a
   visit or a point with it, or claims its past (rule 3). An id the answer
   reuses for a new subject does not count as naming its old subject, so the
   old one can still be found renamed under another id — the model that
   numbers subjects by position renames `s2` as `s3` and gives `s2` to the
   next new subject. With no new speech
   it can only be the old subject copied forward, so sharing more than half
   of the shorter title's words is enough ("Contract labor costs" → "Agency
   and contract labor", even with the minute a little out or the visits left
   out); one shared word is not ("Coverage review" and "Pharmacy review" are
   two subjects). Titles naming different wards, units or quarters ("Ward 4B"
   / "Ward 5B", "ED" / "OR", Q1 / Q2) are never one subject.
3. A subject whose title matches another's word for word is that subject,
   whatever id the model gave it. So is a newly-titled subject that shares a
   visit (to the minute, give or take two: the laptop rounds its `[mm]`
   markers, and a small model copies them loosely) with a previous subject the
   answer otherwise left out, **and** either a point it copied (dated before
   the previous mark, or to the old point's own minute give or take the slip
   of a copy, two minutes early or one late — a point said since is the new
   subject's own), or most
   of its title ("Contract labor costs" → "Agency and contract labor"): the
   model renamed it and handed it a new id too, and without this the TV showed
   it twice, the copy as a chapter at a minute nothing was said. With new
   speech in it, the title is held as strictly as under rule 2. A visit before
   the previous mark is enough on its own — the model can only have copied it
   from the map — unless a point dated then says something the old subject
   never did, or the proposal brings new speech with no return visit, under
   another title, sharing nothing with the old subject: that is a new
   subject the model dated into the past (rule 4), and read as the old one it
   took that subject over — "Pharmacy budget review" at, or a minute off,
   "Agency nurse spend"'s minute erased Agency's title and points and showed
   its decision under Pharmacy. The same holds under the old subject's own
   id, and for a visit at exactly the old minute: a shared visit is a shared
   past only if every point the proposal dates in that past is one the old
   subject said, reworded as rule 6 allows. One that lists the old minute AND a new one ("PTO approval backlog" at
   11 and 20 for "Vacation requests" at 11) is the old subject renamed and
   come back; the words alone cannot tell that from a new subject that
   copied the old minute, and it is read as the rename. A subject the last rebuild caught as it began, with nothing said
   in it yet, needs only the minute: its title was a first guess ("Q1 budget"
   → "First quarter spending cap"). With its visits left out, a title or its
   history is all there is to go on: one copied point when nothing new is
   said in it (it cannot be a new subject with nothing in it), most of the
   old subject's points — copied, or changed since ("by Friday" now "by
   Monday") — when something is. With only a return visit given, its points
   dated before the mark — at least one, all of them the old subject's,
   reworded or not — say it is that subject, with the same proviso, or a
   title like its own. One point of three is a **move** (rule 1), not a
   rename: a new "Night porter hiring" holding one of Holiday cover's
   decisions, with Holiday cover forgotten, took Holiday cover over before
   this — its title went, and its other decisions showed under the porters.
   A rename that
   also copied the minute out or dropped the visits ("Vacation requests" at
   11 → "PTO approval backlog" at 12 or 13, or at no minute at all) split the
   subject in two before this, under a new id or its own. **One that also
   rewords its point past rule 6 still splits, by choice** ("14 PTO requests
   pending approval" → "Backlog of 14 leave requests" under "PTO approval
   backlog"): from the words alone it cannot be told from a new subject the
   model dated at the old minute under the old id, and reading the figure and
   a word in common as the rename let "Stroke audit" ("12 stroke patients
   missed the audit") take "Bed capacity" ("12 beds closed on the stroke
   ward") over, its title and point gone (review, round 12). Shown twice, a
   subject loses nothing; merged with another, it loses a title and a point.
4. Visits never un-happen, and a new visit earlier than the previous rebuild's
   mark (less a little overlap) is dropped: the model had no new speech from
   then. Nor can one be later than the newest minute marker: a made-up minute
   is dropped, not drawn as a return happening now. A new subject left with
   nothing after the mark lands at the mark — small models get minutes wrong
   — unless its title is an old subject's, held as strictly as under rule 2,
   and it says nothing that subject did not: then it is a copy, and is
   dropped. ("Nursing budget review" is news with the minute wrong, not a
   copy of "Pharmacy budget review", bare or with "Nursing budget approved
   for Q1" beside Pharmacy's "Pharmacy budget approved for Q1".) If it restates one of that
   subject's points since the mark, it is that subject come up again, and the
   point goes there.
5. Decisions and actions are sticky: one the model dropped comes back, within
   rule 6's three points per subject — unless the model put a new one of the
   same kind and owner in that subject that rule 6 would call the same point,
   or that takes it back: "not" added or removed, the same ward, unit and
   figures, and all of its words still there, or all but one when it has four
   or more ("Tom will not cover Dec 25; Ana will" for "Tom covers the Dec 25
   night") — left out, never replaced by another: "Radiology budget not
   approved for Q1" is another budget than "Pharmacy budget approved for
   Q1", "… for night porters" (or "… for Theatres nurses") other staff than
   "… for night nurses", and "Maria will not cover the Dec 25 night"
   Maria's, not Tom's. Any word the new one adds names another thing,
   wherever it stands in the sentence ("Budget for Radiology not approved
   for Q1", "Radiology will not hire two technicians", "ICU nights not
   booked with Bank nurses"), except a word that names nothing — "after
   all", "anymore", "either", "yet", "again", "instead" — or says when
   ("No weekend overtime for ICU nurses this month", "… until tomorrow",
   "… for the time being"). A month or a day says when only for a decision
   that named none ("… until March" overturns "Weekend overtime for ICU
   nurses approved"; "No leave for January" leaves "Approve leave for
   December" standing). Capitals decide nothing — departments, staff banks
   and suppliers are written with them. A new owner named after a break,
   in any words ("…; Ana will", "; Ana is covering", ", so Ana covering",
   " - Dr Lee instead"), is a hand-on, not another thing. Then the new one
   stands, one for one. Rule 5 holds the same line
   as rule 6, so a decision does not survive or vanish by whether the model
   copied it: "Approve overtime for weekdays" and "… for weekends", Tom's and
   Maria's night shifts, ICU's and ED's agency nurses, "night porters" and
   "day porters" are two either way, and so are "Approve overtime for
   weekdays" and "Do not approve overtime for weekends". The one looser case
   is the model's own copy reworded as it carried it forward, dated to the
   old one's minute (give or take the overlap, either way: copies are often
   dated a minute or two early), in the same ward or unit, with the same
   figures, the same "not" ("no longer" is one), no "on hold" it did not
   have and none dropped ("Night porter hiring on hold" back as "Hire night
   porters" is its opposite), no "another" or "second", and more than half
   the words — a quantity word is how either may be put ("Add a triage nurse
   in the ED" → "ED gets a triage nurse"), though the decision then keeps the
   words it was said in, so a later "Hire three more night porters" still
   revises "Hire two more", and one already off may say so in other words
   ("Visitor restrictions lifted" → "… restrictions end", "stopped",
   "dropped" — never "off" or "over", which "signed off", "kicks off" and
   "handed over" say the other way). The copy is found as the copy wherever
   the model listed it, before or after a revision it also kept: taken for
   the decision's stand-in, a revision listed first left the copy beside it
   (review, round 12). "Tom
   covers the Dec 25 night" back as "Tom takes the Dec 25 night shift", both
   at minute 3, is one decision; said twenty minutes later, it is new speech,
   and two. So does one with a
   figure revised — a sum, a count, a percentage, or one date moved ("Q1
   budget capped at $2.1M" → "$2.3M" or "raised to $2.3M", "Badge go-live set
   for Jan 12" → "moved to Feb 2", "Minutes out by Friday" → "by Monday"),
   when every other word (bar the verb a figure is set with: capped, raised,
   lowered…), the ward, unit or quarter, and the owner are the same. One
   figure changes, not two: a time AND a day, or a count AND a month, is
   another decision unless it says it moved ("Theatre list starts 8am
   Mondays" and "… 9am Fridays" are two lists; "… moved to 9am Fridays" is
   one). A
   qualifier the other lacks ("… 12 hours a week **for ICU**", "… 1 extra
   nurse **on nights**") counts only when the new one says it changes the old
   ("moved", "raised", "instead", "now"), and one that says it is **another**
   ("Dev audits 2 **more** wards by Monday", "**Second** flu clinic opens
   Thursday", "… for January **too**") is never a revision, nor the same
   point: read as one, a second true decision deleted the first. And so
   does one **handed to someone else**, said as a change and naming who had
   it, with the same figures and half the longer one's words: "Ana covers Dec
   25 instead of Tom", "Ana takes Dec 25, not Tom" or "Dec 25 night moved from
   Tom to Ana" for Tom's "Tom takes the Dec 25 night shift", reworded by an
   earlier rebuild until an overturn shared too few words with it. Not for a
   point with no owner, nor for the owner's own second decision that day
   ("Tom will not cover the Dec 25 day shift" leaves "Tom covers the Dec 25
   night" standing), nor for one about something else that names him ("Ana
   orders Dec 25 lunch, not Tom", "Maria will not swap with Tom on Dec 25",
   "Ana won't cover Dec 25 either, Tom stays": a hand-on points AWAY from the
   old owner — "instead of Tom", "not Tom", "from Tom", "Tom is out"), nor
   for another shift or part of the week ("Ana covers the Dec 25 DAY shift,
   not Tom" leaves Tom's night). A shift or part of the week named by one and
   not the other ("Approve overtime for the ED" / "Do not approve overtime
   for the ED on weekends") is part of it, not the whole, and never takes it
   back. Never one said before it: a declared merge
   that carried an original decision in, while the model dropped its
   overturn, does not undo the overturn (the minute or two of slip is for the
   model's copies only, never for a change). The prompt asks the model to
   keep earlier decisions and replace one changed or called off; it often
   keeps the old one **beside** its
   replacement: then a later decision or action from the same owner with a
   figure revised or taken back ("Tom will not cover Dec 25; Ana will"), one
   handed on, or a question asking it again or a point calling it off, in
   the same subject, takes over, and only the later one shows — the same as
   when the model dropped it. Merely about the same thing is not enough when both are kept —
   "covers the Dec 25 night" and "covers the Dec 25 day shift" are two — and
   said in the same minute, which came last is unknown, so both stay. A changed date
   counts only for one date (a deadline, a go-live, a start, or worded as
   moved): "Per-diem pool covers Dec 24 nights" and "… Dec 31 nights" are two
   nights covered. Fixed-date holidays read as their dates ("Christmas Eve" is
   Dec 24). A decision also gives way to a question that asks it again ("Do
   we still need night porters?"), an action to decide it again ("Revisit
   night porter hiring in January"), or a point or a decision that calls it
   off ("Night porter hiring on hold", "… cancelled", "Leave freeze
   lifted"), in its own words: the figure may be left out but not changed —
   nor its month or day ("January leave freeze lifted" is another freeze
   than December's, "Sunday … opening on hold" only Sunday's; a month added
   to a decision that named none is when it is looked at again, "Revisit
   night porter hiring in January", and "on hold until April", "deferred
   to March" or "paused till May" says how long; "for" and "by" do not, so "Leave freeze lifted
   for January" is January's and "Do weekend discharges still start by
   March?" asks about March) —
   the call-off may say less than the decision but nothing it does not ("Day
   porter hiring on hold" is another hire), and at least two words are
   shared ("hire"/"hiring" and "frozen"/"freeze" are one word). A bound is
   not a call-off: "ED waits no longer than 4 hours" restates "ED waits
   capped at 4 hours", as "no more than" and "no later than" do. Not caught:
   a change worded with none of the old one's words ("No more than 6 float
   nurses per shift" → "Float pool cap raised to 8 nurses"), which stays
   beside it. A subject with more
   than three keeps the newest three — as when two subjects merge and their
   decisions add up — and the oldest goes. An open question or a plain point
   may go, answered or superseded; a subject copied forward with no points at
   all keeps the ones it had, because nothing answered them.
6. Reworded duplicates collapse to one, the more important kind winning — but
   never two whose numbers differ ("Dec 24" and "Dec 26" are two decisions),
   nor one that says "not" and one that does not, nor one that says it is
   off ("… on hold") and one that does not, nor — for decisions, actions and
   questions — one that says it is another ("2 **more** night porters") and
   one that does not (a word naming an earlier one — "another", "a second",
   "also" — decides when either has one, so "Add a second evening
   radiologist" is "Second radiologist on evenings" reworded and "Add
   **another** triage nurse" is a second; otherwise a quantity word — "more",
   "extra", "add" — so "Add a triage nurse" is "Extra triage nurse"), nor two
   owners' decisions or actions (unless one names the other's owner: "Ana
   covers the Dec 25 night instead of Tom" is Tom's decision handed on —
   said in a later minute; in the same minute, which came last is unknown,
   and both stay, rather than the order the model listed them in
   deciding). Decisions, actions and open questions are held to more than
   "mostly the same words": two that each have a significant word the other
   lacks are two ("on weekdays" / "on weekends", "Tom covers" / "Maria
   covers"), and they are one only when one says everything the other does
   (allowing "approve" / "approved", "hire" / "hired", "fund" / "funding",
   and a count in words or digits: "Hire 2 night porters" / "Two night
   porters to be hired"), the later one kept. Plain
   points merge at 60 % of their words in common, or when one's words are all
   in the other. A decision or action and the very same words with a "not"
   ("Tom covers the Dec 25 night" / "Tom will not cover the Dec 25 night"),
   said at a later minute, are the first taken back, and only the later
   stands, as it does when the model drops the first (rule 5); with anything
   else changed ("Approve overtime for weekdays" / "Do not approve overtime
   for weekends"), or said in the same minute, they are two. Two plain points
   with the same figure and more than half the words are one too ("14 PTO
   requests pending approval" / "14 vacation requests still pending"), but
   never two in different wards or units ("ED waits up to 3 hours" / "Floor
   waits up to 3 hours"). A department and its people are different words
   ("pharmacy" / "pharmacists", "surgery" / "surgeons"), so "Pharmacy gets
   two new pharmacists" and "Radiology gets two new pharmacists" are two
   decisions. A subject keeps at most
   three points: decisions, then actions, then open questions, then plain
   points, the newest of each kind first.
7. A link must name another subject on the map.
8. Adjacent visits to the same subject are one chapter, and chapters are
   capped at 24 and subjects at 16. The cap drops a subject with nothing
   decided or owed before one with, however recent; among those, the one
   whose latest visit is oldest — but never the
   subject being discussed now, nor one visited in the speech this rebuild
   read, while anything older is left to drop.

`test_live_map.py` pins each rule.

**The prompt fits the context window.** A rebuild is one prompt, never
chunked, and Ollama does not refuse one that is too long: it drops the start,
which is the instructions and the map to keep. `livemap.prompt_budget` sizes
the previous map (its share first) and the excerpt to fit `NUM_CTX` beside the
reserved answer, and `/live/config` tells the laptop the excerpt size, so a
small window means more catching up, never skipped speech. Every subject's
title always goes in, though, and titles in another script cost three times as
much, so `run_map` measures the finished prompt too: at a small `NUM_CTX`
whatever is still over comes out of the oldest speech of that rebuild (logged),
never the instructions or the map. The attendee line is capped and counts the
names it leaves out, in the Now ask as well.

**The answer fits its budget too.** A rebuild answer cut off mid-object parses
to nothing, and the next rebuild, carrying the same map, is cut off in the same
place: the map would freeze for the rest of the meeting. So
`LIVE_MAP_REBUILD_NUM_PREDICT` (4352 from v0.27.0, 4096 before) is sized for a map at every cap, 16
subjects of three points with every field as long as the prompt allows, eight
named stretches, and
a name as long as the server keeps (`livemap.full_map_answer`, which the suite checks against the default), and
the prompt asks for one subject per line with empty keys left out. A cut-off
answer is logged as cut off, with the setting to raise. The dashboard's
context-window check counts this reserve only while the map is on, so a small
GPU can turn the map off rather than shrink its answer.

**Named stretches and the whole screen (v0.27.0).** Each rebuild also names
the runs of related subjects (`stretches`: a first-visit minute and three to
six words, at most eight). Rule 9 (`merge_stretches`) keeps every earlier
stretch's name and lets the model rename only the last one, which is still
growing. When the TV runs out of room, the laptop folds older chapters into one
line per stretch, not one "Earlier" line, so the flow of the meeting stays
readable at a glance. In room mode, an hour into a live meeting
(`FULL_AFTER_MIN` in `map.js`), the map takes the whole screen: a two-column
timeline on the left and the current subject in full on the right. The TV screen
page can turn this off; with it off, the tracker stays beside the map all
meeting.

**The Now line is asked for only while it is shown.** The map window tells the
main process whether it wants the line (`map:nowWanted`: open and toggled on);
closed or off, the loop stops asking, which leaves the GPU to the rebuild.
Turned back on mid-meeting, the next line comes five seconds later. A Now line
older than six minutes, or one left when live transcription stopped, reads
*Last heard*; after the meeting, *Last discussed*. When the room has gone back
to a subject the map has not caught up with yet, it reads *Now · back to …*,
and on a subject the map does not have at all, *Now · new: …*, so the line and
the highlighted chapter never name two subjects with no reason. Both only when
the line is newer than what it is compared with (the latest chapter's start,
the map's minute): a line older than the rebuild is not news.

**Bounded by subject count, not meeting length.** The previous map has its own
budget, separate from the transcript window. Both grow, for unrelated reasons,
and a shared budget would let a long meeting's map crowd out the speech being
read. The subject and chapter caps keep the map itself bounded. So a rebuild
in the second hour costs no more than the caps allow, however long the meeting
has run, and the second hour, when the map is most worth having, is not the
hour it stops working.

**The laptop loop** (`app/src/main/liveMap.js`) holds the map. The server is
stateless, so each rebuild sends the map back. A rebuild that fails is retried
in two minutes (three in a row, then the usual backoff), a `409` in 30 seconds.
A rebuild that leaves more than `MIN_NEW_CHARS` unread catches up 20 seconds
later rather than waiting out the interval — measured against the speech there
was when it ASKED, so a slow rebuild (two minutes of answer on a small GPU)
does not read the talk during its own wait as a backlog and ask again and
again. A `/live/config` that failed at the start is read again after the
first rebuild that works, so a map that started on the defaults picks up the
dashboard's settings. The two asks share the
GPU try-lock and hold it **by token**, so an ask abandoned by `stop()` cannot
release a lock a later ask took. `stop()` **abandons** a hold rather than just
releasing it: the lock is free at once, so the next meeting never waits on the
last one, but the ask is remembered as still out at the home server until its
late `finally` releases it, and the closing rebuild waits for that. Before the first map, too little speech
means looking again in a minute, not waiting out the interval, so a slow start
does not cost the room its first ten minutes. A recording without live
transcription (off, or the audio tap failed) tells the map why, instead of
leaving the last meeting's map up, looking current; and live transcription
giving up mid-meeting (whisper failing three times running) stops the map and
says so — the header reads *Map stopped* (the meeting goes on), not a minute
count over a map that is no longer moving; with no map yet, the body says the
map cannot be built. Those messages are plain words for the room: the raw
error goes to the console. The transcriber's self-stop hook does this at once, and each
tick checks again in case it did not. A failure on the TV is named by kind,
with a next step where there is one (the connection code not accepted, the AI
on the home server failed, not reachable, too slow, not set up in Settings,
Google Drive relay), with the full error in the log. A retry keeps the busy or
failed line up until it works: the line is not blanked for the ask, so it
neither flickers nor stops saying the map is stale while a slow retry runs.
A meeting that ends with no map says why (the last failure, the server busy,
or too little said), never "turn on Live transcript" when it was on.
`mapLoop.test.js` runs these on a mock clock.

**The map holds still between rebuilds** (the board's promise). The fit
measures the room between the header and the Now line, and that room changes
every couple of minutes. So the renderer keeps a fit until the map, the
window, the Text size, the contrast or the faces change, and redoes it only
when what it shows would no longer fit (a status line appearing, say, takes
room once; its going gives nothing back until the next rebuild). A fit made
afresh sets aside room for the tallest Now line the meeting has had, so a Now
line moves the map only the first time one that tall arrives. Reserving room
for the tallest possible Now line from the start would never move, but costs
decisions in every meeting. The header never promises a rebuild time already
past: while one is in flight it says *updating now*. The *Meeting map* button
shows whether or not a recording is running, so the window can be put on the
TV before the meeting and read after it.

**Not built yet.** The board the owner chose (AHMC repository,
`studio/notation-meeting-map.html`) has the home server transcribe the meeting
as it goes, from one-minute pieces of audio the laptop sends through Google
Drive, so that the map no longer depends on the laptop's live transcription.
That half is not built: the map is still made from the laptop's live draft,
and needs Live transcript on for the recording. Through the Drive relay its
rebuild and Now asks travel like any other call.

**Where it lives.** In the main process, next to the live transcript it derives
from — not in the renderer's `ctx.state`, which is persisted to `localStorage`
on every change and merged by top-level key on load, so a half-built map would
survive a restart into a different meeting. The map is live-only: never
written to disk, never part of the meeting record, never seen by the AI that
writes the notes, and cleared by the next `start()`. **Save as PNG** is the only
way it leaves the window: the main process captures the window as shown, with
its controls hidden.

**Drawing** (`app/src/renderer/js/map.js`, `styles/map.css`). The column is laid
out at the TV's real size, 576 x 1080 CSS px (30 % of 1920), and scaled by the
smaller of the two ratios to fit the window, so a laptop window reads like the
TV and a wide one gets longer lines rather than taller type. Nothing is set
under 24 px, and the operator's Text size scales it up, never down. A TV cannot
scroll, so the page fits the column to the screen. What gives way, first to
last: older points are written in their short form (only where the short
form is shorter); plain points are left out, oldest first; then actions — but
a chapter at the top that shows only its title folds away before any of them
goes, because a grey title line is worth less than who is doing what; then the
current chapter's plain points, though it always keeps its most important
point (so all of them go when it holds a decision, action or open question).
The board said the part being discussed now is never cut; giving up its plain
points for older decisions is a change from that, for the owner to confirm.
Then decisions and open
questions, which rank together, oldest first, each chapter folding once it is
bare. (Ranked below decisions, an open question reached the TV in one
90-minute meeting in six of a twelve-meeting simulation; level with them, in
more than half, for about a tenth of the decisions. An owner decision.) Only
when the current chapter alone is taller than the screen does it lose more:
first its "links to" notes, then its points, keeping its newest, most
important one; if even that will not fit whole, every line is clamped, never
cut mid-line, and lines get their full length back one at a time, the current
title first. The give-back runs in reverse: decisions and open questions; then
folded chapters that hold them, with them (a chapter shown without what it
decided would say nothing was decided there); then actions; then the remaining
folded chapters; then points; then links and the full wording. While a
decision or open question is still out, nothing lesser comes back, even where
it would fit. When something cannot come back, bare titles at the top fold to
make room for it. Whatever stays out is counted on a line of its own under the
timeline ("Not shown, to fit: 2 decided · 1 open · 3 actions"), so nothing
vanishes silently. The fold line says when and how many, and names the first
folded subject (which came first) and the last folded chapter (the one leading
into the screen, "back to" if it was a return); past three lines it names only
the first, and past three lines even so, none. A screen reader hears the full
list. The key lists only the marks on screen, and the column is fitted again
in the room a shorter key frees. A Text size or contrast change in the main
window reaches an open map at once. `map.spec.js` pins the 15, 45 and 90-minute
meetings, the two-hour one, and the regressions reviewers found, and runs the
fit over forty seeded random maps, checking on each that the column fits,
that nothing lesser shows while a decision is out, that the current chapter
shows a point, and the count line and the key. The finer order rules above
(decisions and open questions ranking together, points before actions, bare
chapters folding first) are not checked there, and no test holds them yet. The AHMC faces are
bundled (`src/renderer/fonts/`, OFL 1.1), because the fit measures text and a
wider fallback face would leave less room for what was decided. The column is
light, like the TV it is for (and, since v0.25.0, like the rest of Notation), and still follows the
operator's Text size and contrast settings.

**The window** (`app/src/main/mapWindow.js`) follows `miniManager.js` with three
differences: it is resizable and remembers its bounds (kept inside the display
it opens on, so bounds saved on the TV do not run off a laptop screen), it does **not** close
when recording stops (the minute after a meeting ends is when someone reads what
it turned into), and it does not minimize the operator window. It **must** close
when the operator window does — `window-all-closed` only quits on the last
window, so a map left behind would keep the whole app alive with its loop still
asking the home server about a meeting that ended.

### `POST /jobs/{id}/pdf`

- Auth: Bearer token.
- Body: `multipart/form-data`, file field `file` — the PDF rendered on the
  laptop.
- Only valid when the job state is `ready`/`pdf_received`/`emailed`; otherwise
  `409`. Unknown id → `404`.
- The server stores the PDF, marks the job `pdf_received`, then emails it via
  SMTP and marks it `emailed` on success.
- Response: `200`

  ```json
  {"ok": true, "emailed": true, "error": null}
  ```

  If the PDF was stored but the email failed, the response is still `200`
  (the upload leg succeeded) with:

  ```json
  {"ok": false, "emailed": false, "error": "…smtp error…"}
  ```

  The laptop shows the error; retry by sending again — no re-upload of the
  audio needed.

### Live monitoring (v0.2.0)

Written once in `server/app/routes/monitor.py` and mounted twice: bearer-gated
at the API root for the laptop, and loopback-only under `/setup` for the local
dashboard (which therefore works even before first-run setup).

| Laptop (Bearer) | Dashboard (loopback) | What it returns |
| --- | --- | --- |
| `GET /jobs?limit=50` | `GET /setup/jobs` | `{"jobs": [...]}` — trimmed records: `id, state, progress, createdAt, updatedAt, title, error, pdf`. Never transcript/summary/questions. |
| `GET /events` | `GET /setup/events` | Server-Sent Events: `hello` snapshot (`serverTime, configured, version, jobs[]`), then `job` (trimmed record on every store change) and `log` (`{line}`) events, `: ping` comments every 15 s, `Last-Event-ID` replay from a 256-event ring. |
| `GET /logs/tail?lines=200` | `GET /setup/logs` | `{"lines": [...]}` from an in-memory 500-line log ring (`RingLogHandler`). |

### The Google Drive relay (v0.24.0)

From the owner's workplace the laptop cannot reach the home PC at all —
Tailscale does not get through — but both computers reach Google Drive. So a
folder in Drive becomes a mailbox, and the protocol is the HTTP API above,
written down as files. Setup for the owner: `docs/SETUP_DRIVE.md`.

| File | Written by | Holds |
| --- | --- | --- |
| `blob-<rid>-<field>` | laptop, FIRST | an attached file (the recording, the PDF) |
| `req-<rid>.json` | laptop | `{v, rid, method, path, query, auth, json \| form, files: {field: {id, name, type}}, deadline}` |
| `res-<rid>.json` | server | `{v, rid, status, contentType, encoding: utf-8 \| base64, body, relay?}` — `relay: true` when the relay itself answered (unreadable request, a restart mid-way, too late, not allowed) rather than a route |
| `server.json` | server, every minute | the heartbeat: `{v, version, at}` |

Every file is found by its `appProperties` (`{notation: kind, rid}`), never by
name or folder. The server marks a request it has taken with a `claimed`
property, answers it, then deletes the request and its attachments; the
laptop reads the answer once and deletes it — an upload's answer only after
the job id in it is saved on disk, because it is the only record of the job.
`drive.file` is the only Drive
scope: each end sees only files made through the one OAuth client, which is
why both machines must load the **same** Desktop-app client file and sign in
to the **same** account — two clients see two empty folders, which looks
exactly like a home PC that never answers.

**The server answers by calling itself.** `relay/poller.py` runs each request
through the app in-process (httpx's ASGI transport) with the laptop's own
bearer token, so every route behaves exactly as over Tailscale and none is
re-implemented. An allow-list keeps it to the laptop's routes (never `/setup`,
`/admin`, `/events`, `/updates`), and the in-process caller is not loopback,
so the `/setup` guard would refuse it anyway. It looks every 30 s, and every
5 s for 15 minutes after a request. A request found after its deadline is
answered `410`, not run (nobody is waiting, and a stale upload would make a
meeting the laptop gave up on); one claimed by a previous run that died is
answered `503`, not re-run. A claim whose reply Google lost may have landed,
so this run remembers the claims it tried: finding its own on one it never
started, it runs it, where answering "restarted" deleted a recording nothing
had gone wrong with. Unread answers are swept after an hour, except an
upload's: it carries the job id, the laptop may stay shut for days, and it is
kept for 30.

**A request runs once, and is always answered.** Its outcome is recorded in
memory before the answer is written; an answer that cannot be written is
retried (three tries, then again every cycle), and the request is deleted only
after its answer exists, so a Drive hiccup never runs a meeting twice and
never leaves the laptop waiting on nothing. A request whose `rid` is not the
laptop's shape (`<base36 time>-<12 hex>`) is deleted unanswered — no
Notation laptop made it, and the rid is copied into the answer it would get —
and a request with an attachment has its token checked before the attachment
is downloaded into a folder of its own (a random name, never the rid). Attachment names are reduced to a safe base
name; file ids are URL-quoted. Both ends look the Notation folder up again
every few minutes, so a folder put in the bin is replaced instead of
swallowing what is sent into it.

**The bearer token travels in every request file** (`auth`), as it does in
every header over Tailscale. `drive.file` limits what *Notation* can see, not
who can see the folder: the owner can open these files, and so can anything
with full access to the owner's Drive (Google Drive for desktop syncing it, or
another app granted all of Drive), and anyone the folder is shared with. Each
request is deleted once answered, so the token sits there for seconds to
minutes, but the folder is not to be shared or synced.

**The laptop chooses per call** (`app/src/main/transport.js`, Settings → *Reach
the home server*): `direct`, `drive`, or `auto`. Auto asks `/health` directly
(4 s), remembers the answer for a minute, and a call that cannot reach the
server switches to Drive at once. Without a Drive sign-in every call goes
direct, exactly as before the relay. `homeClient.call()` is the one place a
call is sent either way, and a relayed answer comes back as a fetch
`Response`, so callers cannot tell the difference except by time: every
timeout gets 75 s on top through Drive, and none is shorter than 90 s. The
one exception is deliberate: a relay-written 5xx (`relay: true`) becomes an
error, not a status, because the live loops read a route's `503` as
"switched off for this meeting", and a home server that restarted mid-request
is nothing of the kind.

**Uploads and downloads resume.** Both ends upload large files in pieces
through Google's resumable-upload session. A piece that breaks off, gets a
5xx, 429 or 408, or a 403 whose reason is a rate limit, is followed by a
growing wait (capped at 30 s) and a status check, and the upload goes on from
the byte Google says it has. Only a try that gains nothing counts against it —
a 308 from the status check does not reset the count — so six such tries end
it, as does a closed session (404). On the laptop a dropped connection gets
twelve (about three and a half minutes, since a workplace uplink comes back);
the server, on a home network, stops at six. The laptop also gives a piece
five minutes before treating it as broken off; the server's calls time out
after 60 s (15 s to connect). When the laptop gives up, nothing has been sent
to the home PC and the message says to upload again.

**Every other call to Drive is tried again too.** Making the request file,
listing the folder, reading an answer, deleting: a 5xx, 429, 408 or
rate-limit 403 is followed by the same growing wait, six tries in all (about
half a minute), before it counts as a failure. A dropped connection is tried
again only where a second try cannot make a second file — every call but a
plain create, whose first try may have landed. The request file is the one
create that matters, and it carries its own id: when its POST goes
unanswered, the laptop waits a moment, looks for it by that id, and makes it
again only if it is not there; the home PC runs one request per id, and
deletes a second copy a lagging listing let through. A passing error there
(the six tries above used up) is waited out the same way. The request file
keeps trying for up to ten minutes — longer than the recording's own pieces
ride out a dropped link — but never past the request's own deadline, the
call in flight included (`within` on `call`, `find` and `create`: a hung
POST ran to its own five-minute limit), and so are the token refresh inside
a call, its backoffs, the folder lookup before the POST, the look between
tries and the body of an error answer (a 503 whose body stalled held its
call for good). Whatever Google does, an ask ends by its deadline plus
`AFTER_DEADLINE_MS` (20 s) for the clean-up after it: the last look, the
take-back and one late collect, each held to what is left of the twenty
seconds. `homeClient.askLimitMs` is that sum plus five seconds, and it is
the time the GPU lock remembers an abandoned ask for — so the closing map
rebuild can no longer go out beside one that ran past it (review, round 11:
a hung token refresh kept a three-minute ask out for 13 minutes). A live ask (a map rebuild, about
three minutes) gives up when its caller does, saying Google kept failing,
and the wait before each look is cut to the time left. Out of time on a POST
that got no answer, it looks once more (`LAST_LOOK_MS`, 15 s) before taking
the recording back: the request may have landed, and would point the home PC
at files deleted under it. One that went in late, after Google had been
failing, with under a minute left (`PICKUP_MS`: the home PC looks every half
minute) and was then not collected is put down to Google too, not to a home
PC "asleep or off" (`relay: 'unreadable'`); one that went in with time to
spare after a blip and was not collected is the home PC not looking
(`'uncollected'`) — any retry used to blame Google. One dropped
connection there, after an hour's recording had gone up, used to throw the
recording away; three tries, about 35 seconds, did the same on a link that
blinked out for a minute. Each call gets five minutes, and the token refresh inside it
one minute, tried again like the call; a token answer of 200 whose body broke
on the way is asked for again too. A request whose file cannot be made
has its uploaded recording deleted again, so nothing is left in Drive for no
one. A listing whose body breaks off is a passing error too, never an empty
folder. And while the laptop waits for an
answer, a look that fails is only a look that failed: the home PC may be
running the request that minute, and giving up there made the caller ask
again and run it twice. It looks again until the deadline, and once more
after it — an answer written just after the last look took its request with
it, and read as "not collected" it was left unread and the caller invited to
ask again; only a lost sign-in ends the wait early, and a wait that ends
with Drive still failing says so (`relay: 'unreadable'`), not that the home
PC was slow. `jobs.json`, the only record of which job each recording
became, is written beside and renamed over, with a copy kept and read when
the file cannot be; a copy that cannot be written is only a copy, and never
fails the save it copies.

The home PC's download of a recording resumes the same way, from the byte it
reached (Google documents the `Range` header; its `206` and `416` are plain
HTTP, RFC 9110), and six tries that get no further hand it on: a
passing failure before the route has run (reading the request, fetching the
recording) leaves the request where it is for the next cycle rather than
answering it, because answering deleted the recording with it, and one blip
on the home network cost the owner a 600 MB upload. After at least six
cycles **and** five minutes the laptop is told, with `502` — both, because a
claimed request puts the poller on its 5-second cycle, and six of those alone
gave a Google outage about 25 seconds. The token refresh inside any of these
calls is held to the same rules: a dropped connection there is passing too,
on both computers, and the laptop's is tried again and time-limited like the
call it serves; in a download it is one more blip, and the download goes on
from the byte it reached (it went back to byte 0 when the hourly token fell
due beside a break). A resume that asks for a `Range` past the end (every
byte had arrived when the connection broke) is answered `416` by plain HTTP,
and read as a finished download when its `Content-Range` total, or failing
that the file's own `size`, says every byte is here — never unchecked: a
recording cut short would be transcribed as the whole meeting. A sign-in
client that no longer exists (`deleted_client`, documented by Google; Google
deletes clients long unused) is a lost sign-in on both computers, saying to
make a new client, not a passing error — on the laptop's Settings note, its
upload card and the map's header too, which used to say only "sign in again",
and signing in again with a deleted client cannot work.

**An upload through Drive does not wait for its job.** The home PC may be
asleep. The upload returns as soon as the recording is in Drive, with a
stand-in id, `drive:<rid>`, which the app keeps as the meeting's job id for
good; `drive/jobs.js` records the real job id once the server's answer is
read, and every later call maps it. Until then the job reads
`drive_waiting`, with a note built from the heartbeat (never checked / last
checked at … / checks every half minute), or "collected, being taken in" once
the server has claimed the request. A refusal (`410`, `503`, `401`, …) is
recorded too, in plain words per status, because the answer is gone once
read: the job fails and stays failed, as a *handover* failure whose card
offers *Upload again* rather than *Retry AI*. A request that has left the
folder with no answer beside it — still so two minutes later, since Google's
listings can lag — is recorded as a lost answer, titled as one, pointing at
the home PC's Jobs list and offering *Upload again*. A recording still not
collected an hour past its week is taken back out of Drive (unless the home PC
has just claimed it) and the job fails saying so: otherwise a home PC that
never came back left the meeting saying "waiting" for good.

**An upload that ends after the meeting was replaced** (New meeting, or another
meeting opened from History) gives its job to that meeting's History entry,
which is saved even untitled while an upload is on its way; dropping it left
the notes on the home PC for a meeting no one could open. For the same reason
a meeting holding a job, a recording, a transcript or a picked file that
failed to go up is kept in History (and offered Undo) on New meeting whether
or not it has a title; History says of the last "Recording not sent". A job
that failed before its transcript offers *Upload again*, after it *Retry AI*,
and a home server that restarted mid-job says which (`store.py`).

**How a job ended is kept with its meeting** (`state.job`: `error`,
`summaryError`, `questionsError`, `handover`, `lost`), from the window's own
look and from the follower's (`job:followed` carries them, `jobOutcome`). So
a failed meeting opened again — from History, or after a restart — shows its
card and its reason at once, whether or not the home PC answers (opened
while it slept, the strip said "what to do is under Generate" over an empty
Generate, and the status "the job carries on when it wakes" for a job that
had failed), and History says "The AI step failed", not "Notes ready", for
notes the AI could not write. It then asks the home PC once more, for the
reason only: that look never replaces the meeting's own transcript or
summary while the job still stands where it ended (`reasonOnlyFor`). Nor
does any answer whose AI step failed replace a summary with something in it
— the home PC stores an EMPTY summary for a failed AI step, and taking it
wiped the summary the owner had imported from an outside AI, the way the
failure card itself offers; a meeting whose AI failed and that has a summary
in it since is not asked about at all; saving one clears the failure card,
whose main button re-ran the AI over it, and a re-run then asks first. A
failure opened before anything of it was fetched — the home PC asleep —
shows the card for the reason it kept (a `failed` job almost always failed
before its transcript: an AI failure ends `ready`; the answer, when it
comes, puts the right card in its place), and the strip says
the AI failed, never "generate the PDF" over nothing. Names fixed here that
the home PC could not take are kept with the job (`job.namesPending`) and
sent first by *Start AI* and *Retry*, which do not run the AI on the old
names; until then no answer replaces the meeting's transcript. An upload is
kept with the meeting until it is sent (`state.upload`): one the app closed,
or crashed, in the middle of reopens with the *Upload again* card, not as a
fresh meeting, and is kept on New meeting like any other. *Open* in History
on the meeting already on screen keeps the meeting on screen and brings its
History copy up to date: the copy is older (in the relay's flow always —
opened from the notification, then added to), and opening it put it over
the owner's questions and summary edits, unasked (review, round 11).

Uploads through Drive run the AI without stopping at the names checkpoint —
nobody may be at the laptop to click *Start AI*. **Every recording sent
through Drive is followed from the main process** (`drive/follower.js`, once a
minute) until it settles, whichever meeting the window has open: the window
polls only its own meeting, so starting a new one used to leave the last
one's answer unread and its notification unsent. *Retry summary* and *Start
AI* on a Drive meeting that had settled follow it again (`jobs.rerun`, dated
from the re-run, so a meeting weeks old is followed too), and tell the
notifier the AI is running again, so the new notes are announced too. The
home PC reads `summarizing` from the moment it queues a re-run
(`routes/monitor.py`), however long another meeting holds its worker: until
then it still read `ready`, and the follower announced the OLD notes as the
new ones. The window's own look settles a finished Drive job as well, not
only the follower's next minute: notes watched arriving, then the app closed
within that minute, were announced again on the next launch. Neither
settles one with an answer asked before a re-run (`jobs.stamp` taken before
each look, `rerunAt` kept by `jobs.rerun`): the window's look at a failed
meeting just reopened was still out through Drive when Retry went in, and
its old "ready" marked the re-run settled while the home PC was still
summarizing, so the new notes were neither followed nor announced (review,
round 11). While Retry is being asked, the window drops its own looks'
answers as well, which put the old failure back on the status line. A record `jobs.json` cannot save (a full disk, a folder it may not
write) is kept in memory and written with the next save that works, so the
recording is still followed and, after a week, taken back; one with no
record at all is dated by its id (`ridTime`). `jobNotifier.js` raises a
desktop notification when a followed job turns ready (or ready with the AI
step failed, which says so) or failed, while the window is not in front or
the job is not the one on screen. The follower's first look at a recording
counts as news when it finds it finished: it lists only those that had not
settled when last looked at, so one finished while the app was closed is
announced when the app opens, not only listed in History. That first look
waits fifteen seconds, for the window to report which meeting it shows: that
one is announced by the window's own toast. It names the meeting (the title is kept
with a Drive upload, since the job has no meeting of its own until the home
PC answers), and clicking it opens that meeting (`job:open`); every state a
followed job reaches is sent to the window too (`job:followed`), so History
shows where it stands, not where it stood when saved. "On screen" is what the window reports it
shows (`job:shown`, sent from the renderer's `persist()`, so every change of
meeting reports it, `null` for none) — not the job it last asked about, which
stayed set after New meeting and held back the previous meeting's
notification. On Windows that needs the app's
AppUserModelID set to the installer's `appId`, which `main.js` does.

**Sign-in.** Both ends use Google's documented desktop flow: the system
browser, a one-shot listener on `127.0.0.1` at a free port, PKCE, and a
checked `state`. On the home PC the dashboard usually sits inside the app's
own window, where Google refuses to sign in; so no page in the app can open a
window of its own — every `window.open` and `target=_blank` goes to the system
browser (`main.js`, `web-contents-created`), which also keeps the preload, and
`window.api` with it, out of any page that asked. A sign-in left open can be
replaced by pressing Connect again; it is never locked for its ten minutes. The laptop keeps the refresh token sealed by the OS key store
(Electron `safeStorage`), and refuses to keep it where there is none; the home
PC keeps it in its data folder beside its other secrets. Drive calls on the
laptop use Electron's `net.fetch`, so a workplace proxy applies as it does in
the browser. A consent screen left in *Testing* expires refresh tokens after
seven days; the sign-out message says so.

**Tested against documentation, not yet against Google.** `tests/drive_fake.py`
and `app/test/unit/helpers/fakeGoogle.js` answer as Google's REST API is
documented to. Nobody has run the relay against the real service from this
repository yet; when the first real run disagrees, the fakes change to what
was observed, dated (the stub lesson in CLAUDE.md). `test_relay_parity.py`
runs the laptop's real `relay.js` under Node against the server's real poller
over one folder, so a field renamed on one end fails a test.

### Remote server administration (v0.21.0)

Every server setting used to be reachable from exactly one place: the dashboard
at `http://127.0.0.1:8080/setup`, loopback-only because `GET /setup/state`
returns `BEARER_TOKEN`. That is the right guard for a page that shows a
credential, and the wrong situation for an operator in a meeting room thirty
miles from the home PC — which is how a one-field fix cost a whole meeting's
live suggestions.

So the same dashboard is served at a second mount with a different guard:

| | `/setup/*` | `/admin/*` |
| --- | --- | --- |
| Guard | loopback-only, **unauthenticated** | **Bearer token**, any origin |
| Reachable from | the home PC only | the laptop, over Tailscale |
| `BEARER_TOKEN` in `state` | yes (the UI renders the connection code) | **redacted**, with `tokenSet` instead |
| Writing `BEARER_TOKEN` | yes | **400** — a remote rotation would 401 itself mid-request |
| `connection-code` | yes | **not mounted** — it is the token in another wrapper |
| SMTP password, GitHub token | write-only (blank = keep) | write-only (blank = keep) |

Route names mirror each other exactly, and `server/app/routes/admin.py` contains
no logic — every handler is a one-line delegation to the body in
`server/app/setup/routes.py`, the same "written once, mounted twice" idiom as
live monitoring above. `dashboard.js` reads `window.MM_API_BASE` (injected only
by the `/admin` page) and makes every request relative to it, so both mounts
serve a byte-identical script; `tests/test_admin.py` pins all of that.

The laptop opens it in a dedicated `BrowserWindow` (`app/src/main/adminWindow.js`)
whose session attaches the bearer token in `onBeforeSendHeaders` — in the MAIN
process, scoped to `<origin>/admin*`. The window gets **no preload**, so the
token and `window.api` never enter a renderer that loaded a document over the
network. `app/test/unit/adminWiring.test.js` asserts each of those properties
against the source, because none of them is visible to a functional test.

**Why `require_loopback` checks more than the peer address.** `tailscale serve`
proxies from `127.0.0.1`, so a tailnet request reaches uvicorn with a loopback
peer. What corrects it today is a chain of third-party defaults: Tailscale sets
`X-Forwarded-For`, and uvicorn's `ProxyHeadersMiddleware` (`proxy_headers=True`,
`forwarded_allow_ips="127.0.0.1"`) rewrites the client before the app sees it.
Those options are now passed explicitly in `desktop.py` rather than inherited —
and note that turning `proxy_headers` **off**, the instinctive "we are not
behind a proxy" hardening, is what would *open* the hole. `require_loopback`
additionally rejects any request carrying a forwarding header at all, and any
whose `Host` is not itself a loopback name; that second check needs no
cooperation from either dependency.

### One app, two modes (v0.3.0)

One installer ships everything. The Electron app reads `APP_MODE` from
`laptop.env` on startup (`src/main/config.js:resolveMode` — a config with a
server URL + token but no mode is inferred as operator, so v0.2.x laptops
auto-update seamlessly) and branches in `src/main/main.js`:

- **No mode yet** → a first-run chooser (`mode.html`); the choice persists and
  the app relaunches into it. Modes can be switched later (operator Settings ↔
  server boot page/tray) — switching just rewrites `APP_MODE` and relaunches.
- **Operator** → the meeting-capture UI exactly as before.
- **Home server** → `src/main/serverManager.js` spawns the bundled PyInstaller
  server (`resources/server/MeetingMasterServer.exe`, dev fallback:
  `server/.venv` python) with `MM_SIDECAR=1`, waits on `/health`, and restarts
  it (bounded backoff) if it crashes. The window shows `serverBoot.html` until
  the sidecar is healthy, then navigates to the loopback dashboard. The app
  lives in the tray (close = hide), registers itself as a login item, and owns
  the whole desktop experience — with `MM_SIDECAR=1` the Python side skips its
  own tray/browser-open/self-update. If the port is already served by a
  matching version (dev server) it is adopted; a version mismatch (the old
  standalone Home Server install) surfaces as a "conflict" screen telling the
  operator to uninstall it.

### Auto-updates (v0.2.1, unified v0.3.0)

The home server is the update hub. `server/app/updates.py` checks GitHub
Releases for `UPDATE_REPO` (private repos need `GITHUB_TOKEN` — a fine-grained
PAT with contents:read, entered on the dashboard's Settings tab) on boot and
every `UPDATE_CHECK_HOURS`, picking the newest non-draft release (pre-releases
included) and caching its assets under `<config home>/updates/<tag>/`:
`latest.yml`, `MeetingMaster-Setup-<ver>.exe` (+ `.blockmap`).

- **Both modes update via electron-updater** (generic provider) against
  `GET /updates/laptop/*` (bearer-gated, strict name whitelist). Operator
  machines point at the home server over Tailscale; the home server machine
  points at its own sidecar's loopback feed (token read from `server.env`) —
  nobody's Electron app ever talks to GitHub. Updates download in the
  background; "Restart to update" (toast in operator mode, tray item in server
  mode), and they also apply on the next quit. Before installing, server mode
  stops the sidecar so the installer never hits in-use files; updating the app
  updates the bundled server with it (one version, always in step).
- The GitHub check/cache runs through the setup task machinery
  (`bootstrap.register_component`), so the dashboard's progress bars drive it.
  The pre-v0.3.0 bat-based server self-update remains only for old standalone
  installs and refuses to run in sidecar mode.
- **Fonts note:** the operator's licensed fonts live in the update-proof user
  folder (`userData/fonts`, see docs/FONTS.md) precisely so updates can be
  automatic without losing them.

`GET /setup/assets/{name}` serves the dashboard's CSS/JS by strict whitelist
(deliberately not a `StaticFiles` mount, which would bypass the loopback
guard). The `EventBroker` (`server/app/events.py`) is wired in `main.py`'s
lifespan: `store.on_change` publishes every job mutation; a logging handler
publishes every log line. On the laptop, `src/main/sseClient.js` consumes the
stream (the renderer has no network access and never sees the token) and
re-emits events over the `server:event` IPC channel; the renderer's 3-second
polling remains the functional fallback — SSE failure is only ever cosmetic.

## IPC channels

Channel names live in `app/src/shared/schema.js` (`CHANNELS`) and are used by
both the main process (`src/main/ipc.js`) and the preload script.

| Channel | Direction | `window.api` method |
| --- | --- | --- |
| `job:upload` | renderer → main | `uploadMeeting(meeting, wavFilePath) -> {jobId}` |
| `job:status` | renderer → main | `getJobStatus(jobId) -> Job record` |
| `job:progress` | **main → renderer** | `onJobProgress(cb)` — `cb({jobId\|null, state, message})`; returns an unsubscribe fn |
| `job:draftAnswers` | renderer → main | `draftAnswers(jobId, questions, attendees) -> {answers}` — drafts answers for blank cards from the transcript around each card's capture stamp |
| `pdf:render` | renderer → main | `renderPdf(meeting, summary) -> {pdfPath, fontUsed, warning\|null}` |
| `pdf:preview` | renderer → main | `previewPdf(meeting, summary) -> {ok, fontUsed, warning\|null}` — shows the same render in a reusable child window instead of printing it |
| `pdf:open` | renderer → main | `openPdf(pdfPath) -> {ok}` |
| `pdf:sendHome` | renderer → main | `sendPdfViaHome(jobId, pdfPath) -> {ok, emailed, error\|null}` |
| `pdf:sendLaptop` | renderer → main | `sendPdfViaLaptop(meeting, pdfPath) -> {ok, error\|null}` |
| `file:pickWav` | renderer → main | `pickWavFile() -> {filePath\|null}` |
| `file:pickSave` | renderer → main | `pickSavePath(defaultName) -> {filePath\|null}` |
| `config:get` | renderer → main | `getConfig() -> {serverUrl, emailMode, pageSize, hasToken, configPath}` |
| `map:open` / `map:close` | renderer → main | `mapOpen()` / `mapClose()` — the pop-out map window |
| `map:pin` | map window → main | `mapPin(bool)` — toggle always-on-top |
| `map:get` | renderer → main | `getMap() -> {map, now, status, live, startedAt, nextRebuildAt, pinned}` — the **pull**, because the window opens mid-meeting and would otherwise sit blank until the next rebuild |
| `map:notice` | renderer → main | `mapNotice(reason)` — a recording started without live transcription; the map says why instead of showing the last meeting's |
| `map:nowWanted` | map window → main | `mapNowWanted(bool)` — the window's Now toggle, on load and on every change; off stops the Now loop asking, not just the line showing |
| `map:capture` | map window → main | `mapCapture() -> {ok, png}` — Save as PNG, captured by the main process, base64 |
| `map:state` | **main → BOTH windows** | `onMapState(cb)` — the whole map on every change |
| `file:saveBinary` | renderer → main | `saveBinaryFile(filePath, base64)` — the generic sibling of `file:saveText`, for the map's PNG export |
| `drive:state` | renderer → main | `driveState() -> {clientSaved, clientId, signedIn, email, signingIn, lapsed, mode}` — local only (`handleLocal`); `lapsed` when Google refused the saved sign-in the last time it was used |
| `drive:loadClient` | renderer → main | `driveLoadClient()` — a file dialog for the Desktop-app client JSON; a different client signs the laptop out |
| `drive:connect` / `drive:disconnect` | renderer → main | the Google sign-in through the system browser, and forgetting it |

The preload exposes exactly this surface via `contextBridge` — no
`ipcRenderer`, no Node globals. `getConfig()` reports `hasToken` as a boolean
and **never** exposes the token itself to the renderer. Note the renderer
first calls `pickWavFile()` and then passes the returned path to
`uploadMeeting(meeting, wavFilePath)` — the WAV path never enters the renderer
any other way.

## The two-round-trip PDF/email flow — and why

```text
Round trip 1:  laptop --WAV+meeting--> home PC --transcript+summary--> laptop
Round trip 2:  laptop --rendered PDF--> home PC --SMTP--> recipients
```

1. **The PDF is rendered on the laptop, not the server**, because that is
   where the app's bundled AHMC faces and brand files live and where Electron's
   `printToPDF` produces exactly what the print template shows — WYSIWYG. A
   server-side renderer would need a second copy of the fonts plus a
   duplicate of the whole HTML/CSS print stack, and any drift between the two
   would produce PDFs that don't match what the user reviewed.
2. **The email is sent from the home PC, not the laptop** (default
   `EMAIL_MODE=home`), because the Gmail App Password then never touches the
   work laptop, and corporate networks that block outbound SMTP (port 465)
   can't break the send. `EMAIL_MODE=laptop` exists as a fallback that sends
   directly from the app via `smtp.gmail.com:465` (it needs the `SMTP_*`
   values in `laptop.env`).

So the finished PDF travels laptop → home PC once more (`POST
/jobs/{id}/pdf`), and the server does the send. The cost is one extra upload
of a small file; the benefit is perfect typography **and** reliable email.

## Deliberately not built

Kept out on purpose — each would add moving parts without paying for itself
at this scale (one user, a few meetings a week):

- **No database.** Jobs live in a dict and persist as
  `DATA_DIR/<id>/job.json`. Restart-safe enough: terminal jobs reload,
  in-flight jobs are marked `failed`.
- **No Celery / Redis / task broker.** A single `asyncio` worker loop
  processes jobs one at a time — which is also exactly what a single GPU
  wants (one whisper/Ollama job at a time).
- **No streaming / real-time transcription.** The meeting is recorded
  externally (Vibe/OBS) and processed as a batch afterwards. Simpler, and the
  meeting room laptop does no AI work.
- **No server-side PDF rendering.** See the two-round-trip rationale above.
- **No TLS or certificate handling in the app code.** `tailscale serve`
  terminates HTTPS with automatically provisioned certs; the FastAPI process
  only ever speaks plain HTTP on the tailnet-facing loopback.
- **No user accounts.** One shared bearer token; this is a single-user
  system on a private tailnet.
