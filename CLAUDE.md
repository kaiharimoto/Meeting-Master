# Working on Meeting Master

Notes for whoever picks this up next — human or agent. Short on purpose.

## Branching: `main`, and only `main`

**`main` is the release branch and the default branch. Work on it.**

This is written down because the alternative was tried and failed. For a while
every session cut its own `claude/<topic>` branch, and the result was five
branches where the newest release (v0.19.3) lived on one of them, the
repository's default branch pointer sat on another that was **twelve minor
versions behind**, and three finished commits on a third were orphaned for a
month before anyone noticed. Two consecutive sessions started from v0.7.0
believing it was current. A short-lived branch for a risky experiment is fine;
a long-lived one is how work gets lost.

From v0.20.2 `build-installers.yml` builds `main` and nothing else — the push
trigger used to name a topic branch too, which is half of how the mess above
happened. Commit to `main`, push to `main`, tag from `main`.

**Two pieces of that cleanup are still owed, both needing the GitHub web UI:**

1. **The default branch pointer is still `claude/meeting-notes-generator-o80jz1`**
   (Settings → General → Default branch → `main`). It is 27 behind as of v0.20.2
   and further behind now. Until it moves, a fresh clone lands on a v0.19-era
   tree. This is not hypothetical: the v0.21.0 session started on a **v0.7.0**
   branch, diagnosed a bug against code that was thirteen minor versions stale,
   and had to be told by the user that it was on the wrong tree.
2. **Six stale branches to delete**, once the pointer has moved off the first
   one. Nothing is lost — re-verified against `main` at v0.21.0 with
   `git rev-list --count origin/main..<branch>`, not assumed:

   | branch | commits not on `main` | note |
   | --- | --- | --- |
   | `claude/meeting-notes-generator-o80jz1` | 0 | currently the default — delete last |
   | `claude/pdf-layout-typography-phzoi2` | 3 (tip `90f6d38`) | **superseded**: the same PDF type scale / large print / `**emphasis**` work was redone on `main` as `fcba549` in v0.20.0. Confirmed present: nine `--fs-*` tokens in `print.css`, emphasis instructions in `summarize.py` and `extract.py` |
   | `claude/program-improvement-ideas-ohvtfe` | 0 | |
   | `claude/transcript-prompt-feedback-mdtj9g` | 0 | |
   | `claude/transcription-alignment-suggestions-erw76y` | 0 | |
   | `claude/whisper-vulkan-gpu-error-aijuxj` | 0 | missing from this list until v0.21.0 — tip `74951ef` is the v0.20.2 commit itself |

   **Both items need the web UI.** These credentials get 403 on `refs/tags/*`
   *and* on branch deletion (`git push origin --delete` → 403), so an agent
   session cannot do either no matter how carefully it verifies them.

## Every session that ships, ships a release

There is no separate release process. Finish the work, then:

1. **Bump the version in all three places.** CI fails fast if they disagree,
   and again if the tag does not match:
   - `app/package.json`
   - `app/package-lock.json` — **two** `"version"` entries near the top
   - `server/app/config.py` → `APP_VERSION`
2. Commit the bump together with the feature work, the way every release so
   far has.
3. `git push -u origin main`
4. `git tag -a vX.Y.Z -m "…" && git push origin vX.Y.Z`

The tag is what publishes. `.github/workflows/build-installers.yml` builds the
Windows installer and cuts a GitHub Release on any `v*` tag; pushing to `main`
alone only runs the build. Releases stay `prerelease: true` until the builds
are code-signed and the licensed fonts are bundled — the home server's
auto-update feed reads them either way.

**Expect to need this.** Two consecutive sessions (v0.20.2, v0.21.0) could push
commits to `main` but got 403 on `refs/tags/*`. Treat the dispatch route as the
normal one, not the fallback.

**If you cannot push a tag, dispatch the workflow instead.** Actions →
build-installers → Run workflow on `main`. The release job takes
`workflow_dispatch` as well as a `v*` tag, reads the version from
`app/package.json`, and `action-gh-release` creates the tag at that commit —
so the result is identical to step 4. v0.20.2 shipped this way, from a session
whose credentials could push commits to `main` but got 403 on `refs/tags/*`.

Minor bump for features, patch for fixes. Nothing here is at 1.0, and the two
halves ship as one product, so their version numbers are the same number.

## Tests: three suites, all of them

```
cd app    && npm run test:unit      # node:test, structural invariants
cd app    && npx playwright test    # Chromium against the real renderer
cd server && python -m pytest tests/ -q
```

Green in all three before the version bump, not after. The app suites need no
home server; the server suite stubs whisper and the model (`server/tests/stubs/`).

The server suite runs in its own config home (`conftest.py` sets
`MEETING_MASTER_HOME` to a temp folder before anything imports the app). Until
v0.24.0 it did not, and running it wrote `BEARER_TOKEN=test-token` and the map
tests' clamped settings into the real `server.env` of whoever ran it — on the
home PC, the token every laptop uses. Never take that line out.

## Invariants that tests enforce, and why

Several tests read source files instead of running them. That is deliberate —
they cover wiring that no functional test can reach — so when one fails, fix
the code, not the test.

- **`app/src/renderer/print/print.css` has no literal `font-size`.** Six
  `--fs-*` tokens on `:root` from v0.26.0 (nine before), each with one job,
  sized for large print (14pt body, nothing under 10pt). It drifted to
  fourteen sizes once, five of them a half-point apart. `print.spec.js` checks
  the stylesheet *and* the computed sizes.
- **The PDF is the owner's settled design, built on a line grid** (from
  v0.26.0; the decision is `docs/decisions/notation-pdf.md` in the design
  repository). Layout A: the overview paragraph and Decided on page 1, the map
  always on a page of its own. Spacing B: a 22pt line, headings hanging in the
  left 150 px, and only 0, half a line, one line or two lines between things.
  `print.html` builds the pages itself at real paper size (`printToPDF` margins
  are 0), so every line starts on the grid. The template, the AHMC faces and
  the lockup are loaded from inside the app archive, beside each other; a copy
  outside it loses `../fonts` and `../brand`. The logo is the design
  repository's own file, unchanged: never typed, redrawn or recoloured, and
  never with a name in its place (`check_lockup.py` there, on the whole app).
- **`app/src/renderer/css/app.css` has no literal `font-size` either** — every
  step is `calc(… * var(--fs-scale))` so the Text size setting works.
  (`textscale.spec.js`.)
- **Notation is light only, in the AHMC brand** (from v0.25.0, the owner's
  call): ink and Delft on white, hairlines instead of shadows, AHMC Sans for
  the interface and AHMC Serif at Regular 400 for headings, both bundled. Every
  colour is a token in `app.css`'s one `:root` block plus the high-contrast
  overlay; there is no dark palette to keep in step, and an old stored dark
  choice is ignored. `contrast.test.js` and `theme.spec.js` pin it. The
  installer `productName` is still Meeting Master on purpose: it decides the
  install folder and the update feed, so changing it is a release of its own.
- **The live transcript draft never becomes `state.transcript`,** and the AI
  prompt is always built from the server transcript. `transcriptSource.test.js`
  pins the exhaustive list of writers.
- **The laptop's offline AI prompt is generated, never hand-copied.**
  `app/src/renderer/js/aiPromptText.js` is written by
  `cd server && python -m app.tools.export_ai_prompt` from
  `summarize.external_prompt()`. Change a prompt → re-run it;
  `test_prompt_parity.py` fails on a stale file and runs the JS under Node
  against the Python. The one other `state.transcript` writer besides the
  server job is **Load transcript…** — a file the operator picked, never the
  live draft (`transcriptSource.test.js`).
- **The PDF transcript appendix is opt-in and off by default,** and all three
  IPC hops carry the argument. `pdfWiring.test.js`.
- **The meeting map is live-only, checked, and bounded.** Three things
  together, in `mapWiring.test.js`, `mapLoop.test.js` and `test_live_map.py`:
  1. It never reaches `state.transcript`, the AI prompt, the PDF or the saved
     meeting. It is built from the live draft by a small model, so it lives on
     the draft's side of the line above and dies with the session — same rule,
     different artefact. The map in the PDF (v0.26.0) is a different one:
     `livemap.run_final_map` rebuilds it from the FINAL transcript during
     Start AI, in the notes' own words, and it travels as `job.map` →
     `state.notesMap` → the PDF. A failure there sets `mapError` and never
     fails the job. Never let the live map stand in for it (`pdfWiring.test.js`).
  2. **Every rebuild is checked against the previous map before it leaves**
     (`livemap.reconcile_map`). From v0.24.0 the map is rebuilt WHOLE every ten
     minutes, because a list of changes can only add and could never rename,
     merge, or swap an answered question for its decision. The price is that a
     small model copying a map forward forgets subjects, reuses `s1` for
     something new, moves visits into the past and drops decisions. The eight
     rules undo each of those; history on the TV is history — within the
     caps: a subject keeps its three most important points, newest first, so
     a fourth decision (or two subjects merging) does retire the oldest. Without rule 2
     (a reused id on an unrelated subject is a NEW subject), a new subject
     overwrites an old one, the map stops growing, and it looks like it is
     working the whole time. Rule 9 (v0.27.0, `merge_stretches`): the
     stretches — named runs of subjects that the TV folds old chapters into
     when it runs out of room — keep their names; only the last, still-growing
     one may be renamed. Without it the folded history renames itself every ten
     minutes. Stretches put the rebuild answer at 4222 tokens, so
     `LIVE_MAP_REBUILD_NUM_PREDICT` is 4352; a home PC that saved 4096 cuts the
     answer off and the map freezes. After an hour, in room mode and while
     live, the map takes the whole TV (`body.full`); the timeline fit there
     measures columns, not height. The map alone on a landscape window (the
     TV, tracker off) gets that layout from the start (v0.27.2, `wideOn`):
     one column on a 16:9 TV left its right half empty. The map runs on its own Ollama model,
     `MAP_MODEL` (from v0.25.0; a 4-bit Gemma 4 12B, `gemma4:12b-it-q4_K_M`, by
     default, blank = the live model), still through `_ollama` and never `_provider`.
     The operator can correct the map (TV screen page → Fix the meeting map);
     `liveMap.editMap` re-applies those edits to every later rebuild of the
     same meeting. Misheard words they fix go to the home server's spellings
     list (`pipeline/mapterms.py`, `map_terms.json`), which every later map is
     both told in its prompt and corrected to after it answers — capped at
     120 pairs, so the prompt stays bounded. Map only, like the map.
  3. The prompt is bounded by **subject count, not meeting length** — at most
     16 subjects and 24 chapters, with the previous map and the new speech on
     separate budgets. If that ever stops being true, the second hour of a
     meeting becomes the hour the map stops working, which is the hour it is
     most worth having.
- **`app/src/renderer/styles/map.css` has no literal `font-size` either,** and
  `map.html` links the real `app.css` + `themeBoot.js`, so the operator's Text
  size and contrast settings reach the TV (Text size scales the map up, never
  down: nothing on it goes under the 24 px its board was measured at). Its colours are its own on purpose
  (light, and deliberately so even before the app went light-only: it hangs on a wall). `mini.html` copies a palette
  instead, which is exactly why the mini strip ignores theme, contrast AND
  text size — don't repeat that on a window someone stares at for an hour.
  The map's AHMC faces are bundled (`src/renderer/fonts/`, OFL, licences
  beside them) and the column is fitted again once they load: the fit measures
  text, and in a wider fallback face the 90-minute map loses decisions.
  (`mapWiring.test.js` for the stylesheet and fonts, `map.spec.js` for the
  computed response and the fit.)
- **The two live loops never ask at once, and the map window closes with the
  operator window.** The first is `liveGpuLock`, a TRY-lock (a queued ask would
  wait out the other's 110 s timeout and then ask with a stale window; a
  skipped tick costs nothing, because each loop keeps its own high-water mark).
  Every hold is a **token**, never a bare release: both loops can abandon an
  ask in `stop()` whose HTTP call returns later, and its `finally` must not
  release a lock a later ask took (the map alone runs two asks, rebuild and
  Now line). `stop()` calls `abandon()`, which frees the lock but remembers
  the ask as still out; the closing map rebuild sent at Stop waits for it
  (`whenSettled`), or it would go out beside a Now or questions ask. The second is not housekeeping: `window-all-closed` only quits on
  the LAST window, so an always-on-top map left behind keeps the whole app
  alive with its loop still asking the home server about a meeting that ended.
- **`/setup` is loopback-only and unauthenticated; `/admin` is the same
  functionality bearer-gated with the token redacted.** One body, two mounts —
  `routes/admin.py` delegates and holds no logic of its own, and both mounts
  serve a byte-identical `dashboard.js`. `test_admin.py` pins it. Related:
  `require_loopback` rejects forwarded headers and non-loopback `Host`s, because
  `tailscale serve` proxies from 127.0.0.1 and the peer address alone would let
  the tailnet read `BEARER_TOKEN`.
- **Provider-specific kwargs never cross `pipeline/_provider.py`.** `model` and
  `keep_alive` are Ollama's; the dispatcher strips them for the Claude backend,
  whose `chat_json` takes no `model` at all. This was a real outage: `run_live`
  passed an Ollama tag, the CLI got `--model qwen2.5:…`, and every mid-meeting
  tick failed while the summary — which passes no model — worked fine. Live
  suggestions now always run on Ollama whichever provider writes the notes.
- **whisper-cli is only ever passed flags its own `--help` advertised,** on
  both the server and the laptop. whisper.cpp answers an unknown argument by
  printing usage and **exiting 0**, so a wrong guess is a run that reports
  success and transcribed nothing. `whisperFlags.test.js`,
  `test_transcribe_gpu.py`.
- **A failed Claude CLI call reports BOTH streams.** `claude -p` prints the
  reason a turn failed on **stdout**, the same place a successful answer goes,
  and exits non-zero with stderr frequently empty. Reading stderr alone turned
  every ordinary failure — usage limit spent, sign-in lapsed, model rejected —
  into `Claude CLI failed (exit 1): no error output`, which is what a lost
  meeting looked like on 2026-09-16. `_claude_cli._failure_message` reads both
  and maps the common wordings to a next step; `test_provider.py` pins it.
  The reason this shipped is worth more than the bug: every failure mode in
  `tests/stubs/fake_claude.py` wrote to stderr, so the suite was green on
  behaviour the real binary does not have. **A stub encodes what the tool was
  OBSERVED to do, never what it was assumed to do** — the same lesson as the
  whisper-cli entry above.

  It then repeated itself one release later, which is why this paragraph
  exists. v0.21.1 surfaced the reason but attached no next step, because the
  hint table had *guessed* the sign-in wording as "oauth token has expired".
  The CLI actually says `Failed to authenticate: OAuth session expired and
  could not be refreshed` — confirming, on 2026-09-18, that the lost meeting
  was a lapsed sign-in and not a spent usage limit. v0.21.2 matches on stems
  (`authenticat`, `oauth`, `api key`, `credential`, `401`…) rather than
  sentences, and `test_provider.py` holds the verbatim production string.
  **Adding a hint means pasting a string someone has seen**, and marking it
  `# OBSERVED <date>`; an unmarked fragment is a guess and is expected to miss.

  Operational note, not a bug: the Claude backend depends on an OAuth session
  that expires on its own schedule. It WILL lapse again. `claude login` on the
  home PC, as the account the server runs as, is the fix; Ollama is one setting
  away meanwhile, and the transcript survives, so Start AI redoes only the AI
  stages.

## whisper.cpp is a pinned dependency, not a moving one

`WHISPER_CPP_REF` in `build-installers.yml` is a tag. It was `master` until
v0.20.2, and that cost a working release: upstream v1.8.0 turned flash
attention on by default, which kills whisper-cli on the target AMD card, so
v0.20.0 — a release about PDFs — broke every transcription with no change in
this repository. Bumping the pin means reading upstream's notes, building, and
transcribing a real meeting before tagging. The pipeline survives the next one
regardless (`transcribe.py` retries a crashed job on safer paths), but that is
a net, not a plan.

**The pin is not the whole dependency — the BUILD MACHINE was one too.** ggml
defaults `GGML_NATIVE=ON`, and on MSVC that makes CMake compile and run an
AVX-512 probe *on the runner* and give the whole `ggml-cpu` target
`/arch:AVX512` if it passes. `windows-latest` mixes Azure SKUs (Ice Lake Xeon
has AVX-512, EPYC Milan does not), so the instruction set we shipped was decided
by whichever machine picked up the build and flipped whenever the build cache
expired. The home PC is an i7-12700F — Alder Lake, AVX-512 fused off — so it got
an installer it could not run, with the pin unchanged and this repository
untouched. From v0.22.2 `WHISPER_ISA_BASELINE: avx2` drives `GGML_NATIVE=OFF`,
and it is **part of the cache key**: the cached tree holds the compiled binary,
so flags changed without busting the key would restore the old one and ship it.
A marker file written at build time is read back on every run, cache hit
included, so a tree built under the old rules fails CI instead of becoming an
installer.

That bug cost two releases because of *where* it surfaces: `whisper-cli --help`
answers, the model loads and reports its size, and only the first CPU kernel
dies — neither of the first two is `ggml-cpu` code. It read as a GPU fault the
whole time, and the fallback ladder could not help, because `--no-gpu` runs the
same `ggml-cpu` as every other rung. **A crash that survives every rung of the
ladder is evidence against the GPU, not for it.**

## Shape of the thing

Electron app (vanilla ES modules, no bundler) + FastAPI server on the user's
home PC, over Tailscale with a shared bearer token. One installer; the mode is
picked at runtime. `contextIsolation: true` — the renderer has no `fs`, so
everything crosses through `src/preload/preload.js`.

Pipeline: ffmpeg → whisper.cpp → the AI provider (`server/app/pipeline/_provider.py`
— Ollama by default, or the locally-authenticated Claude CLI).

`docs/ARCHITECTURE.md` has the long version. `docs/SETUP_HOMEPC.md` and
`docs/SETUP_LAPTOP.md` are what the user actually follows.
