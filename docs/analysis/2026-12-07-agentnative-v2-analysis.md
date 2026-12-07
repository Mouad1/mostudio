# Analysis of `agentnativeinc/v2` for MoStudio & Crafter Studio

- **Source analyzed:** `https://github.com/agentnativeinc/v2` (MIT license, inspected locally on 2026-12-07)
- **Target systems:**
  - **MoStudio** (`/home/mouad/projects/mostudio` — Node 22 / TypeScript CLI + local dashboard + step pipeline)
  - **Crafter Studio** (`/home/mouad/mouad-crafter/studio` — Python 3.14 stdlib + vanilla HTML/JS control page for `@mouad.crafter` reels)

---

## 1. What `agentnativeinc/v2` Actually Is

`v2` is a Go CLI + embedded React/Vite browser diff app (`v2 diff`) that acts as a **hybrid version control system for AI-edited video projects**:

1. **Dual-tracker storage:**
   - **Git** tracks text/code ("the recipe": scripts, timelines, prompts, `assets.json`, `commit.json`).
   - **Content-addressed binary store** (`.v2/objects/<ab>/<sha256>`) stores media (footage, voice, music, renders) deduplicated by SHA-256, invisible to Git via `.gitignore` / `.git/info/exclude`.
   - **Zero-copy materialization:** APFS `clonefile` on macOS and `FICLONE` on Linux (btrfs/XFS) with transparent byte-copy fallback on ext4/exFAT + stat+inode+racily-clean hash cache (`size + mtime + ctime + inode` + disk clock probe).
2. **Structured, prompt-linked commits (`commit.json`):**
   - Every save requires `-m <title>`, `--prompt <exact user prompt>` (repeatable), `--model`, and typed timed `--change` entries (`span`, `moment`, `cut`, or whole-video, tagged with `kind`: `text | captions | graphics | video | voice | music | sfx` and optional `type`: `added | retimed`, plus referenced `src` file verified on disk).
   - Refuses saving if secrets/API keys match in `-m`, `--prompt`, or `--change`.
3. **Interactive visual review (`v2 diff`):**
   - **Synchronized side-by-side playback (`Compare.tsx` + `History.back`):** Plays `vN` next to any earlier `vM` and maps `vN`'s playhead backward across every intermediate cut so both videos stay aligned, flashing *"Skipped X s that vK cut"*.
   - **Multi-lane editor change timeline (`Timeline.tsx`):** Lanes per `kind`, stacked overlaps, red cut markers, and 10 ms loudness peaks (`/peaks/vN` decoded via ffmpeg at 8 kHz, ~24 KB/min cached by hash).
   - **Frame-annotated timed comments (`CommentMode.tsx` + `Ink.tsx`):** User pauses on a frame, draws directly on the video via `<canvas>`, saves the baked frame+strokes PNG in `.v2/comments/`, and the agent inspects the PNG and resolves it with `v2 save --resolves <id>`.
4. **Collaboration & adversarial hardening (`v2 push` / `v2 sync` / `v2 merge`):**
   - Hosted `v2.video` sharing, client review links, named branches, two-step merge review that highlights command-executing files (`.claude/`, `AGENTS.md`, `package.json`, lockfiles, render scripts) with Unicode NFKC normalization and symlink-escape protection.

---

## 2. Side-by-Side Comparison Matrix

| Dimension | `agentnativeinc/v2` | **MoStudio** | **Crafter Studio** |
|---|---|---|---|
| **Primary job** | VCS + visual diff for arbitrary agent video repos (Remotion, Manim, ffmpeg…) | Automated multi-step editing pipeline (`ingest → transcribe → cut → captions → mix → assemble → qa`) | End-to-end reel studio (`sujet → script → tournage → montage → publication → resultats`) with feedback loop |
| **Versioning model** | Git tags `v1..vN` + SHA-256 binary object store + forward-only `restore` | Step ledger (`run.json` + `steps/<step>.json` + content-hashed step caches) | Immutable `<step>/v1..vN/` folders + append-only `actions.jsonl` / `feedback.jsonl` + symlinks to shared CFR media |
| **Visual before/after** | Synchronized side-by-side video player **across cuts** + multi-lane change timeline + loudness peaks | Per-step preview cards | Single-timestamp before/after PNG stills (`frames.py`) + scrub marks |
| **Feedback to agent** | Timed comment + **canvas drawing baked onto frame PNG** + explicit `--resolves cN` lifecycle | Parameter knobs / step approval gates | Timestamp pin (`S.pin = { t }`) + text feedback; no drawing annotation yet |
| **Deterministic quality gates** | None (relies on human review + `--change` logging) | Strong (`gate.ts`, thresholds, audio loudness, verdicts) | Strong (`measure.py`: duration, silence removed, stumbles, hook words, IG lint, retention audit) |
| **Media disk efficiency** | APFS `clonefile` / Linux `FICLONE` reflinks + stat/inode hash cache | Full file reads in `hashFiles()` on every cache check | Relative symlinks to `media/` (zero copy per version) |
| **External dependencies** | Go binary + Git + FFmpeg + React/Vite | Node 22 + FFmpeg + zero runtime npm deps | Python 3.14 stdlib + vanilla JS + FFmpeg + HyperFrames |

---

## 3. Strategic Verdict: Use Directly vs. Extract vs. Skip

### Should we replace MoStudio or Crafter Studio's internals with `v2`?
**No.**
- **Crafter Studio** already has a cleaner, zero-dependency, domain-specific loop (`loop.py` + `measure.py` + `frames.py` + symlinks) tailored to a single creator's 6-step reel workflow. Wrapping it in Go + Git + `v2.video` would break its stdlib-only / vanilla-JS simplicity and add friction for zero benefit.
- **MoStudio** is a deterministic step pipeline with quality gates (`gate.ts`, `workflow.ts`), not an arbitrary freeform Remotion repo.

### When SHOULD we use `v2` directly?
- **Optional companion CLI** for open-ended experimental video repos outside Crafter Studio (e.g., custom Remotion / Manim / ElevenLabs / multi-tool prototypes where an agent edits arbitrary code + generated assets and you want instant `v2 diff` / `v2 restore` / `v2 push` sharing).

### What SHOULD we extract into MoStudio & Crafter Studio? (Highest ROI)

| Priority | Pattern from `v2` | Value for **MoStudio** | Value for **Crafter Studio** | Effort / Deps |
|---|---|---|---|---|
| **P0 (Implemented in this branch)** | **Cut-aware time mapping + typed timed change log + prompt secret guard** (`core/src/version-diff.ts`) | Enables synchronized side-by-side comparison across rough-cut / re-cut iterations and prevents credentials leaking into saved prompts/logs | Directly portable (~80 lines Python/JS) so `#compare` aligns `vN` and `vM` frames accurately even after cuts shift timestamps | Low / **0 deps** |
| **P1 (Next highest ROI)** | **Canvas frame-annotation drawing (`Ink`) on pinned feedback** | Lets reviewer circle an artifact/caption/framing issue on any preview frame and attach the baked PNG to agent fix context | Huge upgrade to Crafter Studio's `Épingler 0:07`: Mouad draws a circle on the paused HyperFrames frame, `index.html` saves `pin.png` with the feedback, and `claude -p` sees *literally* what to move/blur/fix | Low (~70 lines vanilla JS canvas) / **0 deps** |
| **P2** | **10 ms Audio Loudness Peaks (`8 kHz` ffmpeg decode, ~24 KB/min)** | Upgrades `dashboard/web/views/previews.ts` and `cut` QA with real audio waveform bars without browser decoding | Adds real speech/silence waveform inside Crafter Studio's Montage scrub bar (making silence cuts & music ducking visually obvious) | Low (reuses existing `ffmpeg` + `core/src/audio/envelope.ts`) / **0 deps** |
| **P3** | **Stat+Inode+Racily-Clean Hash Cache + Reflink Copy** | Speeds up `core/src/hash.ts` on multi-GB footage (sub-ms cache hit instead of re-streaming gigabytes through SHA-256) and avoids doubling disk on APFS/btrfs | Already mostly solved by symlinks; useful if Crafter Studio ever versions generated B-roll/audio clips | Medium / **0 deps** |
| **P4** | **Multi-lane Change Timeline (`text`, `captions`, `graphics`, `video`, `voice`, `music`, `sfx`)** | Replaces flat run history with an editor-style visual overview of what changed between pipeline runs | Can auto-derive lanes deterministically from `montage.json` diffs (`segments`, `overlays`, `captions`) without asking the LLM to type `--change` flags! | Medium / **0 deps** |

### What to SKIP
- `v2.video` cloud sync, bundle proofs, collaborator branch merging, and binary self-updater — Mouad's tools are local-first single-creator systems on Mac + Minisforum over Tailscale.
- Forcing agents to manually write `--change` flags in Crafter Studio — Crafter Studio already has structured `montage.json`, so timed changes and cuts can be **computed deterministically** by diffing `vN-1/montage.json` vs `vN/montage.json`!

---

## 4. First Slice Implemented on This Branch

To immediately deliver concrete added value without adding dependencies or touching `main`:

- Added `core/src/version-diff.ts` (exported via `core/src/index.ts`) with full unit coverage in `core/src/version-diff.test.ts`:
  - **`parseChangeSpec(line)`**: parses structured timed change specs (`span`, `moment`, `cut`, `whole`, typed `kind`, `added`/`retimed` flags) with strict validation.
  - **`mapTimeBackward` / `mapTimeForward` / `projectChanges`**: exact cut-aware time projection across an ordered version history — handles cumulative cuts, detects segments removed by later versions (`gone: true`), and identifies exact skipped cut intervals for side-by-side synced video comparison.
  - **`assertNoSecrets` / `findSecretPatterns`**: guards saved prompts and version summaries against accidental API keys, tokens, private keys, and JWTs.
- Recorded MIT attribution in `docs/provenance.md`.

### Recommended Follow-Up Slices
1. **Crafter Studio (`crafter-studio` repo):** Add `<canvas>` frame-annotation drawing to `Épingler` in `index.html` + save `feedback/<fid>.png` + pass the image path into `before_agent` context for `montage`.
2. **Crafter Studio (`crafter-studio` repo):** Compute deterministic cut-aware time mapping in `frames.py` / `index.html` `#compare` so comparing `v1` vs `v3` after silence removal compares the *same spoken moment* instead of raw wall-clock `t`.
3. **MoStudio (`mostudio` repo):** Wire `core/src/version-diff.ts` into `dashboard/web/views/previews.ts` for synced before/after video comparison + waveform peak overlay using `core/src/audio/envelope.ts`.
