# Phases

Status as of 2026-11-30. This is the practical build order, not the pitch order — each phase
is scoped so the project is demoable at the end of it, and later phases only add to a working
whole.

## Phase 0 — Planning ✅ done

Architecture, key decisions, and risks written down before any code, so the redaction
boundary was designed in rather than retrofitted.

- Decided: build a full-stack agent (extension + our own server), not a plug-in for an
  existing agentic browser — the rubric scores the whole pipeline, not just redaction.
- Decided: two independent redaction pipelines (image-level, text-level) rather than one
  conflated system.
- Identified up front: OCR latency risk, cloud-VLM round-trip cost, multi-model resource
  pressure, the industry-wide "this is inherently multi-second-per-step" reality.

## Phase 1 — Vertical slice ✅ done

Everything needed for one real task to complete end to end.

- MV3 extension scaffold; DOM scan with synthetic element ids.
- Text-level PII detection: regex + Luhn (structured) and local NER-hit merging
  (contextual), with reversible client-side tokenization.
- Image-level redaction: blackout compositing on the captured screenshot.
- FastAPI server, Gemini vision planner, strict JSON action schema.
- Action executor with the native-setter workaround for controlled (React/Vue) inputs.
- The full iterative loop with `MutationObserver`-based settle instead of fixed sleeps.

## Phase 2 — Presentability & transparency ✅ done

The redaction pipeline worked but was invisible — nothing to show a judge except a log of
JSON blobs. This phase made every claim in the PRD checkable in the UI itself.

- Popup redesign (restrained visual system, see [design.md](design.md)) + generated toolbar
  icons.
- Redaction made visible: every redact rect tagged with a `kind`; screenshot redactions drawn
  as labelled panels; a live on-page blur flash per step; redaction/face counters.
- **Inspector page**: per-step redacted screenshot, sanitized DOM, the planner's raw
  response, and the exact `/step` payload — the actual audit trail.
- User-supplied API key / model override, so a demo isn't blocked by one shared quota.
- Face detection implemented (was stubbed): pico.js, no WASM, ~5ms/step.
- Robustness pass found *while building the demo path*, not separately: `scroll` now
  targets the nearest scrollable ancestor (was silently scrolling the window and looping
  forever in SPA sidebars); stale-element re-resolution by `data-agent-id`; a loop-breaker
  that nudges then aborts a repeating planner; a `cursor:pointer` sweep + own-text labelling
  so custom nav controls (no `role`/`href`/`onclick`) are visible to the planner at all;
  PII typed into form field *values* (not just DOM text) now gets redacted from the
  screenshot; planner prompt tightened to stop wrong-field fills and unnecessary actions.
- `type` on contentEditable (rich-text) boxes — Instagram DM, most chat/comment widgets —
  now actually works instead of silently no-opping while reporting success: real
  `execCommand`-driven input events instead of a raw `textContent` write, the write
  verified (not assumed) against an adaptive settle window, and no executor action can
  throw past `execute()` anymore. Full incident + a since-fixed perf regression in the
  verification itself: [contenteditable-typing-fix.md](contenteditable-typing-fix.md).

## Phase 2.5 — Category-labelled redaction + privacy log ✅ done

Redaction said *that* it happened, never *what* it hid.

- `[REDACTED]` → `[SYNTHETIC_PAN]` / `[SYNTHETIC_CARD]` …, in the tokenizer, in the
  element list on the wire (`Element.kind`, new in `schema.py`), in the planner prompt
  and in the inspector's sanitized-DOM panel. Unresolvable by construction: the
  `resolveTokens` regex needs a trailing `_<digits>`.
- Prompt guard redesigned to Preflight's dialog — risk badge, three category count
  cards, per-finding detail. Values shown **masked**: the agent runs on `<all_urls>`,
  so a screenshot on the same tab would otherwise carry the real value to Gemini.
  (Reverses the design decision recorded in §17.)
- Preflight's business rules finally ported, but **guard-only** — on an ordinary page
  they blind the agent, which is what §16 rejected them for. Business findings are
  flagged, never swapped: replacing a function signature destroys the prompt.
- **Privacy log**, `chrome.storage.local`, service worker as single writer, inspector
  tab with JSON export. Guard rows keep type + masked value + decision; agent rows keep
  category counts + timestamp only. No network, ever.
- Checks: 30 node tests, 20 in `test/guard-harness.html`.

## Phase 2.6 — Metrics + Raycast design system ✅ done (design since superseded by 2.7)

Closes the "client-side latency/resource instrumentation" item that Phase 3 had been carrying.

- **Metrics tab** in the inspector: time-per-step stacked by phase, a hero figure for the
  on-device share, redactions by kind, and bytes-per-step split screenshot vs the rest.
  All of it reads data the loop already recorded; only `rec.bytes` was new (3 lines).
- Chart palette re-stepped from Raycast's accents into the OKLCH dark band and **validated**
  as a categorical set, not eyeballed — red/green collapse under deuteranopia, so blue is
  ordered between them and the series order is load-bearing.
- Design system replaced with Raycast's: `#07080a` canvas, four-step surface ladder, 1px
  hairlines, no shadows, one white primary pill, Inter + `ss03`. See [design.md](design.md).
  **Dark only** — the theme toggle and light token block were removed.
- Still not built on purpose: a precision/recall chart. No ground truth on a live page
  means any number would be invented; the labelled-fixture version is the real one.

## Phase 2.7 — UI v3 "graphite" ✅ done

Both extension pages rebuilt on a new design system; every earlier feature kept.
See [design.md](design.md).

- Soft graphite palette (`#16171b` canvas) instead of near-black; sections separate by tone,
  not bordered cards; Inter for labels, JetBrains Mono for data — both vendored.
- **Popup as a state machine**: idle (site, task, grouped Vault / Standing instructions /
  Planner rows with a live `/health` check) → running (four-stage monitor with measured
  per-stage timings, counts, last action, event stream, Halt/Esc) → result (measured facts,
  retry, new task).
- **Inspector as a three-pane tool**: icon rail + headline band; timeline → screenshot canvas
  with a draggable **privacy boundary** (wipe / split / sent / original) → properties
  (decision, how placeholders were resolved on-device, timing, page, planner context).
  Telemetry, event stream, privacy log and configuration are routed views.
- Honest labels: "on-device" not "encrypted"; **vault leaks** is a real per-step check
  (`rec.leaks`). Chart palette re-validated on the new surface.
- Inspector screenshots rendered locally at up to 1600px (the upload stays 768px), off the
  critical path; the exact upload stays one click away.
- Loop fix found in live use: a click that navigates the page (back/forward cache) used to
  end the run with "capture failed"; the scan now waits for the new page and retries.

## Phase 2.8 — Voice input ✅ done (not yet tried with a live microphone)

A small mic in the popup's task box.

- On-device only: Chrome's recognizer with `processLocally = true` where its model is
  installed (instant, streaming), otherwise the bundled **Moonshine-tiny** model in the
  offscreen document (works in Brave). No cloud fallback, ever.
- `normalizeSpoken()` puts spoken PII back in written form so the vault catches it —
  pinned by `test/voice.test.cjs`.
- Measured: Moonshine loads in 3.2s once per session (pre-warmed when the popup opens);
  a 3s command transcribes in ~270ms; text lands ~1.1s after the speaker stops, 800ms of
  which is pause detection.

## Phase 3 — Demo hardening (partly done)

Nothing here is a rubric requirement on its own — it's what makes the Phase 1–2 work reliably
reproduce live in front of judges.

- [ ] Run the full loop against 2–3 real candidate demo pages; fix whatever breaks.
- [ ] Pick and rehearse the actual demo task; write the standing instructions that make it
      reliable (specific field names beat vague ones).
- [x] Client-side latency/resource instrumentation — done in Phase 2.6 (now the Telemetry view).
- [x] Redaction panels are now fully opaque (they were 92% opaque, so a little of the covered
      text could be recovered).
- [ ] Rest of the 2026-09-25 audit: wrong-tab capture, overlapping-hit merge, skipped long text
      nodes, stale `data-agent-id` attributes, prompt-injected vault use. Listed under "Known
      limits" in [redaction.md](redaction.md) and [automation/agent.md](automation/agent.md).
- [ ] Try voice input with a live microphone in Chrome and in Brave; tune `VAD_*` if a
      real room trips the pause detector.
- [ ] Tune face detection against real demo-page photos using `src/face-test.html`
      (load the agent's last capture, sweep detect width x quality). Current minimum face
      is ~3% of frame width (≈57px on a 1920px capture); small avatars are missed. `FACE_DETECT_WIDTH` and
      `FACE_MIN_FRACTION` are now coupled so width buys detail at constant cost;
      `FACE_MIN_QUALITY` is the remaining judgement call — lowest value that catches
      every real face without inventing one. Pico has no rotation param in the vendored
      build, so a profile-angle face stays a known miss.
- [ ] Stale-element retry: currently detected and re-queried once by attribute; a full
      re-scan-and-retry on repeated staleness is still not built.
      (A page that navigates mid-step is now waited for and re-attached.)

## Phase 4 — Submission polish (mostly done)

- [x] Idea-submission deck (6 slides) and demo video.
- [x] 21-second launch video (`brag-output/brag.mp4`, plus a shorter ad cut), built from the
      UI's own design tokens with fictional data.
- [x] Measured results: labelled benchmark for the pattern layer (83.3% recall, 97.2%
      precision, `node test/pii-benchmark.cjs`), model footprint, scan speed — see the README.
- [x] Docs brought up to date: README (API, measured results, limits), architecture, PRD.
- [ ] Write the latency-vs-accuracy trade-off analysis the problem statement explicitly asks
      for. The raw material exists: the per-phase split in the inspector's Telemetry view
      (on-device perception vs the cloud round trip), OCR cost, and the resource cost of
      running three local models.
- [ ] Docker + ngrok (or equivalent) so the server can be reached from a non-localhost demo
      setup if needed.

## Phase 5 — Next version (planned)

In order, and why:

1. **On-device UI-element vision model** (small ONNX detector, YOLO/ViT class) — today's
   on-device vision is face detection plus DOM-derived redaction geometry; this adds perception
   for canvas- and image-only content the page structure cannot expose.
2. **Swappable on-premise planner** (an open vision-language model such as Qwen2-VL behind the
   same stateless `/step` API) — for air-gapped government and space-sector use.
3. **Vault origin binding** — only offer a stored value on the site it was given for, and
   confirm on first use elsewhere, so a malicious page cannot talk the agent into typing it.
4. **Detector gaps** — UPI ids, passport numbers, hyphenated Aadhaar, Google/GitHub keys,
   bracketed phone numbers; re-run `test/pii-benchmark.cjs` to measure the change.

## Explicitly deferred (not a phase — a standing decision)

These were evaluated and intentionally not built; revisit only if a specific demo failure
proves one of them is now load-bearing:

- OCR-based redaction of PII rendered into images/canvases.
- Offline/local VLM (Qwen2-VL, CogAgent) in place of Gemini.
- WebSocket transport / diff-based context instead of full resend per step.
- Aadhaar Verhoeff checksum validation (12-digit groups are flagged structurally, unverified).
- Multi-browser (Firefox/`webextension-polyfill`) support.
