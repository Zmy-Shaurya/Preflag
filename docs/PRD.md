# PRD — Privacy-Preserving Browser Agent

**Competition:** Smart India Hackathon (SIH) 2026, Problem Statement 26171
**Title (official):** "On-device Visual Perception for Light-weight Browser Agents"
**Organization:** ISRO, Department of Space · **Category:** Software · **Theme:** Smart Automation

## 1. Problem

Browser agents that let an LLM "drive" your browser (Comet, Operator, and similar) work by
sending screenshots and page state to a cloud model on every step. That means your email,
phone number, card numbers, passwords, and face can end up in a third-party LLM's context —
with no way to audit what actually left your machine. PS 26171 asks for the opposite: do the
*looking* locally, strip anything sensitive before it leaves the browser, and only then hand
the sanitized state to a cloud reasoning model.

## 2. What to build

A working, demoable Chrome (MV3) extension + local server, in one repo, that:

1. Watches a normal web page via DOM scan + screenshot capture — no server round-trip needed
   to "see" the page.
2. Detects PII **on-device**: structured patterns (email, phone, card, SSN, Aadhaar, PAN) via
   regex + Luhn, contextual PII (names, addresses) via a local NER model, sensitive form
   fields (password/OTP/CVV) by name heuristics, and faces via a local detector.
3. Redacts before anything leaves the browser: blackout/labelled panels on the screenshot,
   `[SYNTHETIC_PAN]` or a stable token (`EMAIL_1`) in the text sent to the server, `redacted: true`
   flags instead of values for sensitive fields.
4. Sends only the sanitized screenshot + a synthetic element list (`el_1`, `el_2`, ...) to a
   FastAPI server, which asks a vision-capable LLM (Gemini) for the next action.
5. Executes that action back in the real page (click / type / scroll / select), resolving any
   token or `SECRET_<key>` placeholder to a real value **locally**, and repeats until the
   model says it's done.
6. Proves all of the above happened — visibly, live, and after the fact — because "trust us"
   is not a passing answer to a redaction-precision rubric.

Out of scope for the hackathon build: OCR, an offline/local VLM, multi-browser support, a
production auth/accounts system, and anything that isn't needed to demo the pipeline end to
end. See [Phases.md](Phases.md) for what's deferred and why.

## 3. Targeted users

- **Primary (who the deliverable is actually for): SIH judges/evaluators.** They score against
  a fixed rubric (§5) in a short live demo on their own laptop. The product has to *show* its
  redaction, run acceptably on modest hardware, and survive being clicked on unpredictably.
- **Secondary (who the product is designed to eventually serve): privacy-conscious everyday
  users in India** — students, freelancers handling client data, and employees in IT, finance
  and government teams — and organisations that want AI help without personal data leaving
  the device. In practice: a person who wants an AI agent to fill forms / navigate sites on their behalf without handing
  their PII to a cloud model they don't control, and who wants to see, per action, what the
  agent could and couldn't see.
- **Not targeted:** enterprises needing SSO/accounts, non-Chromium browsers (Firefox
  portability is a noted stretch goal, not a requirement), fully autonomous unattended agents.

## 4. Features

### Must-have (scored directly by the rubric)
- Local PII detection: regex+Luhn (structured) and NER (contextual) — [redact.js](../extension/src/redact.js)
- Local face detection + redaction — [background.js](../extension/src/background.js) `detectFaces`
- Redacted screenshot compositing — labelled panels, not just black boxes
- Sanitized DOM element list with synthetic ids — [content.js](../extension/src/content.js) `scan()`
- Iterative action loop: scan → capture → redact → `/step` → execute → settle → repeat — [background.js](../extension/src/background.js) `loopSteps`
- Structured action schema enforced server-side (Pydantic) — [schema.py](../server/schema.py)

### Should-have (not scored directly, but load-bearing for the demo) — built
- **Inspector / audit trail** — each step's screenshot with a draggable boundary between
  the raw page and the sanitized payload, the sanitized element list, the planner's raw
  response, how placeholders were resolved on-device, timings, and the exact `/step`
  payload. This is the rubric's redaction-precision and visual-context-extraction claims
  made checkable, not asserted.
- **Telemetry** — time per step by phase, redactions by kind, bytes sent per step, and the
  share of step time spent on-device (the resource-use and latency rows, measured).
- **Live on-page redaction flash** — the judge watches PII get covered in real time, not just
  in a log.
- **Prompt guard on AI chat sites** (ChatGPT, Claude, Gemini, Copilot, Perplexity): a send whose
  text contains PII is held, the findings are shown by category with the values masked, and
  the user can replace them with safe placeholders or send anyway. Synchronous, no network.
- **On-device privacy log** — types, masked values and category counts only, never URLs.
- A live popup monitor: stage progress, masked / sealed / face counts, the last action, and a
  measured **vault leaks** count at the end of a run.
- User-supplied API key / model override, so a judge (or a demo laptop with a dead quota)
  can swap in their own Gemini key without touching the server.
- **Voice input for the task** (accessibility) — recognised on-device only (Chrome's
  recognizer or a bundled Moonshine-tiny model), with spoken PII normalised so the vault
  still catches it.

### Nice-to-have / deferred
- OCR-based redaction of PII baked into images/canvases (DOM text + face detection cover the
  common cases at near-zero cost; OCR costs roughly 1–3 s per screenshot, a real latency risk).
- Offline/local VLM swap-in (Gemini is the demo-reliable choice; Qwen2-VL/CogAgent noted as
  the "yes, it can run offline" answer for the write-up).
- WebSocket transport / diff-based context instead of full resend per step.

## 5. Success criteria (the official rubric)

| Metric | Weight |
|---|---|
| Accuracy of visual context extraction | 25% |
| Recall/precision of PII detection | 20% |
| Precision of redaction | 20% |
| Client-side resource utilization | 20% |
| End-to-end task latency | 15% |

Redaction (detection + precision) is 40% combined — more than raw vision accuracy alone.
Resource use and latency are scored independently, so "slow but light" and "fast but heavy"
are both partial failures. That ordering drove the build: redaction correctness first, then
resource footprint, then raw speed.

### Where the build stands against it

- **PII detection:** on a labelled 58-sample set the pattern layer measures **83.3% recall and
  97.2% precision** (`node test/pii-benchmark.cjs`); names/addresses come from the NER model and
  faces from pico.js and are not in that number.
- **Resource use:** about 60 MB of local models, CPU/WASM only, no GPU; a 40 KB page scan takes
  a few milliseconds.
- **Latency and visual context:** per-phase timings and bytes per step are recorded for every
  run in the inspector's Telemetry view; the planner receives a redacted screenshot plus a
  structured element list.

## 6. Roadmap

1. A lightweight on-device UI-element detector (ONNX, YOLO/ViT class) for canvas- and
   image-rendered content the page structure cannot expose.
2. A swappable on-premise open vision-language planner behind the same `/step` API, for
   air-gapped government and space-sector use.
3. Bind vault values to the site they were given for, to resist prompt-injection of the vault.
4. Wider detector coverage (UPI ids, passport numbers, hyphenated Aadhaar, Google/GitHub keys),
   re-measured with the benchmark.
