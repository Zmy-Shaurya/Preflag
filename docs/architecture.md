# Architecture

Deep dives live next door: [redaction.md](redaction.md) for the privacy pipeline,
[automation/agent.md](automation/agent.md) for the step loop, executor and stop rules,
[design.md](design.md) for the UI.

## 1. App flow

One iterative loop, driven entirely by the extension's service worker. Nothing runs
continuously — each step is scan → capture → redact → ask → act → settle, repeated until the
model says it's done, the user halts, or `MAX_STEPS` (20) is hit.

```
 popup.html/js                  background.js (MV3 service worker)              content.js (in the page)
┌────────────────┐    START    ┌──────────────────────────────┐   SCAN    ┌───────────────────────────┐
│ task (typed or  │ ──────────▶ │ loopSteps():                  │ ────────▶ │ scan(): walk INTERACTIVE +  │
│ spoken), vault, │             │  1. SCAN + captureVisibleTab   │           │ cursor:pointer elements,     │
│ server URL      │   STATUS    │     (parallel; retried after a │ ◀──────── │ assign el_N ids, tokenize    │
└────────────────┘ ◀────────── │     navigation, scanAndCapture)│  elements  │ labels, find PII text ranges,│
        ▲  (poll 300ms: phase,  │  2. redactImage() — labelled   │  redactRects│ flash a blur overlay         │
        │   counts, last action)│     panels + face boxes (768px │            └───────────────┬─────────────┘
        │                       │     upload); hi-res preview    │                            │
 inspector.html/js    INSPECT   │     rendered off the hot path  │                            │
┌────────────────┐  ◀────────── │  3. loop-breaker check          │  EXECUTE                   │
│ audit trail:    │  (poll, 1s) │  4. POST /step ────────────────┼──────────────┐             │
│ timeline →      │ INSPECT_THUMB│ 5. execute action via EXECUTE ─┼──────────────┼────────────▶│
│ boundary canvas │ (one image  │  6. record step (decision,     │              │ resolveEl(), │
│ → properties;   │  per call)  │     exec, timings, bytes, leaks│              │ resolveValue()│
│ telemetry, log  │             └──────────────────────────────┘              │ (SECRET_/     │
└────────────────┘                          │ fetch(POST /step)               │ tokens → real)│
                                            ▼                                 └──────────────┘
                                  ┌─────────────────────────┐
                                  │ server/main.py            │
                                  │  POST /step → vlm.decide() │
                                  │  GET /health → {ok, model} │
                                  │  Gemini (vision) → strict   │
                                  │  JSON {reasoning, action,   │
                                  │  done, summary}              │
                                  └─────────────────────────┘
```

Two more contexts sit off to the side and are only woken on demand:
- **`offscreen.html`/`offscreen.js`** — hosts the local models on transformers.js +
  onnxruntime-web WASM: the NER model (`NER` message, one batched call per `scan()`) and the
  Moonshine-tiny speech model for voice input (`ASR` / `ASR_WARM`). One instance shared by
  every tab, survives service-worker restarts. The worker creates it (`ensureOffscreen`) and
  forwards those three message types to it.
- **Face detection** runs inline in the service worker itself (`background.js`
  `detectFaces`) — it's pure JS (pico.js), no WASM, so it doesn't need the offscreen
  document's isolation.

Voice input never touches the worker's loop: the popup records, and either Chrome's own
recognizer (with `processLocally = true`) or the offscreen Moonshine model turns it into
text in the task box, which then goes through the same vault step as typed text.

## 2. Folder and file structure

```
SIH 171/
├── extension/                       Manifest V3 extension — the privacy boundary
│   ├── manifest.json                 permissions, icons, content-script registration
│   ├── icons/                        toolbar/store icons (generated, committed)
│   ├── src/
│   │   ├── background.js             the loop; screenshot redaction compositing (upload +
│   │   │                             hi-res preview); face detection; message router
│   │   │                             (START/STOP/STATUS/INSPECT/INSPECT_THUMB/LAST_SHOT/
│   │   │                             NER/ASR/ASR_WARM/PRIVACY_LOG); privacy-log writer
│   │   ├── content.js                DOM scan, element-id assignment, PII-in-value check,
│   │   │                             on-page redaction flash, action executor
│   │   ├── redact.js                 pure PII detection + reversible tokenization
│   │   │                             (regex/Luhn + NER-hit merging) + normalizeSpoken()
│   │   │                             for voice — unit-tested, loaded before content.js and
│   │   │                             by the popup/inspector (shared global scope)
│   │   ├── guard.js                  prompt guard, AI chat sites only: holds a send
│   │   │                             whose text has PII
│   │   ├── offscreen.html/js         local NER + speech models, one instance for all tabs
│   │   ├── popup.html/js             idle → running → result states; task + mic, vault,
│   │   │                             standing instructions, planner health; live monitor
│   │   ├── mic-permission.html/js    one-time microphone grant (a popup can't prompt)
│   │   ├── inspector.html/js         the audit trail (see design.md)
│   │   ├── theme.css                 design tokens + shared components ("graphite")
│   │   └── face-test / ner-test      debug pages for the two perception models
│   ├── vendor/                       transformers.js, onnxruntime-web wasm, pico.js,
│   │                                 fonts/ (Inter, JetBrains Mono) — fetched, gitignored
│   └── models/                       bert-small-pii-detection (NER), moonshine-tiny (speech),
│                                     facefinder cascade — fetched, gitignored
├── scripts/
│   ├── fetch-model.mjs                downloads everything in vendor/ + models/; run once
│   │                                 after cloning
│   └── make-icons.mjs                 generates extension/icons/*.png (pure Node, no deps)
├── server/                          FastAPI, one real endpoint
│   ├── main.py                        POST /step, GET /health, permissive CORS (local demo)
│   ├── schema.py                      Pydantic wire types (StepRequest/StepResponse/Action)
│   ├── vlm.py                         Gemini call: system prompt, model-chain rotation on
│   │                                 quota, retry/backoff, per-request key/model override
│   ├── list_models.py                 what a given API key can use
│   └── requirements.txt
├── test/
│   ├── redact.test.cjs                node:test — regex/NER/tokenization core
│   ├── voice.test.cjs                 node:test — spoken-PII normalisation + vault catch
│   ├── faces.test.cjs                 node:test — pico.js cascade smoke test (skips if
│   │                                 vendor files aren't fetched yet)
│   ├── pii-benchmark.cjs              labelled recall/precision run for the pattern layer
│   │                                 (`node test/pii-benchmark.cjs`, not part of `node --test`)
│   └── guard-harness.html             in-browser checks for the prompt guard
├── docs/                             this folder
└── README.md                         setup + run instructions, API, measured results,
                                     rubric-to-code map
```

## 3. Tech stack

**Extension — plain JS, Manifest V3, no bundler, no build step.** Content scripts share a
global scope by file order (`redact.js` before `content.js`), so there is nothing to compile.
The popup and inspector load `redact.js` with a plain `<script>` tag the same way, so none of
their top-level names may shadow one of its names. This is a deliberate choice, not an
oversight.

- `chrome.scripting`, `chrome.tabs`, `chrome.storage` (`local` for settings and the privacy
  log, none for the live run state — see below), `chrome.offscreen`.
- **Transformers.js** (`@huggingface/transformers`, vendored) + **onnxruntime-web** (WASM,
  single-threaded — extension pages aren't cross-origin isolated, so no SharedArrayBuffer/
  threading) for the local NER model (`bert-small-pii-detection`, int8, ~29 MB) and the
  voice fallback (`moonshine-tiny`, q8, ~32 MB). One runtime, two models.
- **pico.js** (5.5 KB, pure JS, no WASM) + the `facefinder` cascade (~234 KB) for face
  detection — chosen over BlazeFace specifically to avoid a second ML runtime.
- **Web Speech API** with `processLocally = true` (Chrome's on-device recognizer) as the
  instant voice engine where its model is installed; MediaRecorder + Web Audio for the
  Moonshine path.
- `OffscreenCanvas` + Canvas 2D in the service worker for screenshot redaction compositing.
- Live state (the run's step records, log, counters) lives in a plain in-memory `session`
  object in the service worker and is read by the popup (`STATUS`, every 300ms) and the
  inspector (`INSPECT` every 1s, `INSPECT_THUMB` one image at a time) via `chrome.runtime`
  messages — not persisted to `chrome.storage`, so it does not survive a service-worker
  restart mid-idle. A `chrome.storage.session` mirror was tried for the inspector and
  dropped: it introduced an async write race that silently lost the planner's response.
- `chrome.storage.local` holds durable settings (server URL, task, standing instructions,
  vault text, user API key/model, business keywords, dismissed-run marker) and the privacy
  log. Note the vault text **is** stored there in plain form — it is on-device, not
  encrypted (a known limitation).

**Server — Python, FastAPI.**
- `fastapi` + `uvicorn[standard]` — one POST endpoint, permissive CORS for local dev.
- `pydantic>=2.6` — the wire schema is the enforcement point for "the server can only ever
  receive/return this shape."
- `google-genai` — Gemini vision calls, JSON-mode response, configurable model chain
  (`AGENT_MODEL` + `AGENT_MODEL_FALLBACKS`) that auto-rotates on a per-day quota hit.
- `python-dotenv` — `server/.env` (gitignored) for `GEMINI_API_KEY`.
- No database, no ORM, no auth layer. The server is stateless — the extension resends full
  sanitized context every step (diff-based transport is future work).

**Extension pages (popup, inspector, mic permission) — hand-written HTML/CSS/JS, no
framework.** See [design.md](design.md) for the visual system.

**Tooling:** `node --test` for JS unit tests (40), `node test/pii-benchmark.cjs` for pattern
recall/precision, `python -m py_compile` as a cheap Python syntax gate, no CI configured yet.

## 4. Scaling and failure handling

Honest status: this is a single-user demo build, not a deployed service.

- **Server.** Stateless — no session, database or cache — so it can run as several instances
  behind a load balancer with no code change; that has not been done. There is no auth or
  rate limiting, and CORS is open for local use.
- **The real bottleneck is the planner API**, not the server: every agent step is one Gemini
  vision call. `vlm.py` retries 408/429/5xx with backoff and rotates through a model chain
  when a per-day quota is hit; a user-supplied key/model bypasses the chain.
- **Client-side load scales for free.** Detection and redaction run on each user's own
  machine (~60 MB of models, CPU/WASM), so adding users adds no server cost for them.
- **Fallbacks.** If the NER model is slow or missing, `scan()` degrades to regex-only and says
  so in the log; an unrecoverable planner error returns `done: true` with a summary instead of
  a 500; `execute()` never throws and returns typed errors; the step loop is bounded by
  `MAX_STEPS` and a loop-breaker.
- **Not done:** load testing, crash-restart recovery of a run (run state is in memory),
  backups (nothing to back up), CI.
