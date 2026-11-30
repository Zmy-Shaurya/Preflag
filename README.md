<p align="center">
  <img src="extension/src/logo.png" alt="PREFLAG Logo" width="320" />
</p>

<h3 align="center">Privacy Firewall & Reasoning Loop for Browser Agents</h3>

<p align="center">
  <em>SIH 2026, PS 26171 — On-device visual/DOM perception + local PII redaction + server-side VLM reasoning loop.</em>
</p>

**The problem.** AI browser agents work by screenshotting your screen and sending it to a cloud
model at every step, so names, card numbers, Aadhaar, passwords and faces leave the device. The
same happens when people paste PANs and API keys into AI chats. PREFLAG is a Chrome extension
that runs the agent loop itself and **redacts personal data on the device first**: the cloud
planner only ever sees a redacted screenshot and a list of elements with synthetic ids, and real
values are filled in locally.

Docs: [docs/architecture.md](docs/architecture.md) (app flow, files, stack) ·
[docs/redaction.md](docs/redaction.md) (privacy pipeline) ·
[docs/automation/agent.md](docs/automation/agent.md) (step loop, executor, stop rules) ·
[docs/design.md](docs/design.md) (UI) · [docs/PRD.md](docs/PRD.md) ·
[docs/Phases.md](docs/Phases.md) (what is built, what is next).

## What runs where

```
extension/  Manifest V3 extension (the privacy boundary)
  src/redact.js       PII detection (regex + NER span mapping) + reversible tokenization,
                      and normalizeSpoken() for voice input (unit-tested)
  src/content.js      DOM scan, element-id assignment, screenshot blackout rects, action executor
  src/guard.js        prompt guard on AI chat sites: holds a send whose text has PII and
                      shows what it found, by category, value masked
  src/offscreen.js    local models, one instance for all tabs: the NER model for the page
                      scan and the Moonshine-tiny speech model for voice input
  src/background.js   the loop: scan → capture → redact image → POST /step → execute → settle;
                      retries a scan when a click navigated the page away
  src/popup.{html,js} one state at a time — idle (site, task with a mic, vault, standing
                      instructions, planner health) → running (live stage monitor) → result
  src/mic-permission.{html,js}  one-time microphone grant for voice input
  src/inspector.{html,js}  the audit trail: timeline → screenshot canvas with a draggable
                      privacy boundary → per-step properties; telemetry charts, event
                      stream, the on-device privacy log, configuration (own key / model)
  src/theme.css       the "graphite" design system (every UI colour lives here)
  src/face-test.{html,js}  face-detector tuner: sweep detect width x quality threshold
                     against the agent's real last capture
  src/ner-test.{html,js}   local-NER probe: runs the real message path and shows which
                     model entities were kept vs dropped, and why
  vendor/ models/     transformers.js + ONNX runtime + NER, speech and face models + UI
                      fonts (fetched, gitignored)

scripts/fetch-model.mjs  downloads the above; run once after cloning

server/     FastAPI, one real endpoint
  vlm.py     Gemini (vision) with a response schema → structured {reasoning, action, done}
  schema.py  Pydantic wire types
  main.py    POST /step, GET /health (reports the live model), permissive CORS for local demo

test/       node --test suites for the redaction core, voice normalisation and the face
            cascade (40 tests); pii-benchmark.cjs — labelled recall/precision run;
            guard-harness.html — serve the repo (`python -m http.server`) and open
            /test/guard-harness.html in Chrome
```

The server only ever receives: a **redacted** screenshot, an element list with
synthetic ids (`el_7`) and tokenised labels (`EMAIL_1`), `redacted: true` plus the
*kind* that was hidden (`[SYNTHETIC_PASSWORD]` — never the value) for password/OTP/card
fields, and the task / URL / title with any PII swapped for a token or a `SECRET_…`
placeholder. Real values, the `id → element` map, and the `token → value` map stay in
the browser — as do voice audio (recognised on-device), the inspector's high-resolution
screenshots, and the privacy log, none of which ever touch the network.

## Run it

**Local models** (once — MV3 forbids remote code, so everything is vendored)

```bash
node scripts/fetch-model.mjs
```

**Server**

```bash
cd server
python -m venv .venv && . .venv/Scripts/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env      # then paste your key into .env (gitignored)
uvicorn main:app --reload --port 8000
```

**Extension**

1. `chrome://extensions` → enable Developer mode → **Load unpacked** → select `extension/`.
   After editing `background.js`, press **Reload** on the card — the popup and inspector pick
   up file changes on their own, the service worker does not.
2. Open a normal web page (not `chrome://`), and reload tabs that were open before loading.
3. Click the extension icon. Type the task — or tap the mic and say it — and add any
   sensitive values to the **Vault** as `key = value` lines. The **Planner** row shows
   whether the server is reachable and which model it runs.
4. **Run agent** (⏎). The popup switches to a live monitor: scan → mask → planner →
   execute, masked/sealed/face counts, the last action, the event stream. Esc halts.
5. **Open audit trail** for each step's screenshot — drag the boundary between the raw page
   and the sanitized payload — plus the planner's decision, timings and the exact payload.
   Set your own Gemini API key / model under Configuration to bypass the server's.

**Voice** runs on-device only: Chrome's built-in recognizer when its model is installed,
otherwise PREFLAG's bundled Moonshine-tiny model (Brave, Edge). The first mic tap opens a
one-time microphone permission page. Spoken emails and numbers are converted back to written
form so the vault catches them.

**Tests**

```bash
node --test "test/**/*.test.cjs"     # 40 unit tests: redaction core, voice, face cascade
node test/pii-benchmark.cjs          # recall / precision of the pattern layer (see below)
```

## API

The server is stateless and has two endpoints (`server/main.py`, wire types in `server/schema.py`).

`GET /health` → `{"ok": true, "model": "<model currently in use>"}`

`POST /step` — one planner turn. Request (only these fields can cross the wire):

```json
{
  "task": "open Home Loans",            "context": "standing instructions, PII swapped for SECRET_<key>",
  "url": "tokenized", "title": "tokenized",
  "elements": [{"id": "el_7", "tag": "button", "label": "EMAIL_1", "redacted": false, "kind": null}],
  "screenshot_b64": "<redacted 768px JPEG>", "screenshot_media_type": "image/jpeg",
  "history": [{"action": {"type": "click", "target_id": "el_3"}, "result": {"ok": true}, "reasoning": "..."}],
  "secret_keys": ["email_1"],
  "api_key": "optional per-request Gemini key", "model": "optional model override"
}
```

Response: `{"reasoning": "...", "action": {"type": "click|type|scroll|select", "target_id": "el_7", "value": null}, "done": false, "summary": null}`.
The model can only name an `el_N` id it was given; `SECRET_…` and token values in `value` are
resolved in the browser after the reply. Unrecoverable planner errors come back as
`done: true` with a summary, not as a 500.

## Measured results

From `node test/pii-benchmark.cjs` — 58 labelled synthetic samples (42 PII values across 14
pattern types, 20 look-alike negatives such as order numbers, ISBNs and `Password: Required`),
run against the **pattern layer** only (names and addresses come from the NER model and are not
in this number):

| Measure | Result |
|---|---|
| Recall | **83.3%** (35 of 42) |
| Precision | **97.2%** (1 false positive: a serial number read as Aadhaar) |
| Scan speed | ~40 KB of page text in about 3–5 ms on a laptop CPU |
| Local models on disk | ~60 MB: NER 29 MB, voice 31 MB, face cascade 234 KB (CPU/WASM, no GPU) |

The 7 misses are formats we do not detect yet: bracketed/landline phones, hyphenated Aadhaar,
Indian passport numbers, UPI ids, and Google/GitHub keys. They are in the set on purpose.
Per-step latency and payload size are recorded for every run in the inspector's Telemetry view.

## How it maps to the scoring rubric

| Metric (weight) | Where |
|---|---|
| PII detection recall/precision (20%) | `redact.js` regex+Luhn for structured PII incl. Indian IDs and API keys/secrets, `nerToHits`/`mergeHits` for the model layer; `content.js` `fieldSensitivity`; 83.3% recall / 97.2% precision on the pattern-layer benchmark |
| Redaction precision (20%) | `content.js` blackout rects (inputs + DOM text ranges) + pico.js face boxes, kind-labelled compositing in `background.js` |
| Visual context extraction (25%) | `content.js` `scan()` element model + redacted screenshot to `vlm.py` |
| Client resource use (20%) | int8 29MB NER model + 234KB pico.js face cascade (no wasm), both lazy; screenshot downscaled to 768px JPEG for upload, faces detected at 1280px with a size floor tied to frame width; Moonshine-tiny (~32MB) only for voice, on the same runtime |
| End-to-end latency (15%) | `MutationObserver` settle instead of fixed sleeps; single POST per step; per-phase timings in the inspector's Telemetry view; the inspector's high-res preview renders off the critical path |

## Known limits and deferred work (roadmap: [docs/Phases.md](docs/Phases.md))

- **Face detection** — done: `background.js` `detectFaces()` runs pico.js (frontal
  faces, ~5ms/step, no wasm) and the boxes redact through the same path as text PII.
  Frontal only; a profile/rotated face can slip, and faces under ~3% of the frame width
  (≈57px on a 1920px capture) are below the detector's minimum size.
- **OCR** — not used. PII on the page is caught via DOM text ranges at ~zero cost.
  OCR only pays off for canvas/image text; add it region-gated if needed.
- **Aadhaar Verhoeff checksum** — 12-digit groups are flagged structurally, unverified.
- **NER label coverage** — `NER_LABEL_MAP` in `redact.js` deliberately uses 14 of the
  model's 24 labels. ORGANIZATION / DATE_TIME / URL / TITLE fire on ordinary page
  furniture; redacting them would cost precision and blind the agent.
- **NER text budget** — `NER_CHAR_BUDGET` (8000 chars/step, `content.js`) bounds model
  latency, so PII far down a long page can be missed. The regex layer still covers all
  of it. `scan()` makes one batched call per step covering page text *and* element
  labels; if the model is slow or missing the scan degrades to regex and says so in the
  popup log, never failing the step.
- **Stale elements** — executor re-verifies `document.contains(el)` and reports
  `stale_element`; a page that navigates mid-step is waited for and re-attached.
- **Transport** — plain POST per step. WebSocket + diff-based context is the upgrade.
- **Offline VLM** — demo uses Gemini; Qwen2-VL/CogAgent swap-in is a `vlm.py` change.
- **Known open issues** — capture of the wrong tab if the user switches tabs mid-run, a hit
  that only partly overlaps another is dropped instead of merged, long text nodes (>4000
  chars) are skipped, a page could try to trick the agent into typing a vault value, vault text
  is stored on-device but not encrypted, and the server allows any CORS origin with no auth
  (local demo). Details in [docs/redaction.md](docs/redaction.md) and
  [docs/automation/agent.md](docs/automation/agent.md).
- **Visual perception** — on-device vision today is face detection plus DOM-to-pixel redaction
  geometry. A lightweight UI-element detector for canvas/image-only content is the next step.
- **Roadmap** — (1) a small ONNX UI-element vision model; (2) a swappable on-premise open
  vision-language planner behind the same `/step` API for air-gapped use; (3) bind vault values
  to the site they belong to; (4) the detector gaps above, re-measured with the benchmark.
