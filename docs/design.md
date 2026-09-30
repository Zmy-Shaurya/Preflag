# Design

The visual system for the popup ([popup.html](../extension/src/popup.html)), the inspector
([inspector.html](../extension/src/inspector.html)) and the prompt-guard dialog
([guard.js](../extension/src/guard.js)). Tokens live in one place —
[theme.css](../extension/src/theme.css) — and nothing outside that file may hardcode a hex.
guard.js mirrors the tokens by hand (a shadow root cannot reach the extension's stylesheet),
so the two change together.

**v3 "graphite"**, adopted 2026-09-25, replacing the Raycast near-black system of
2026-09-12. The premise: it's an audit tool, so it should read like systems software —
deterministic stages, measured numbers, an evidence canvas — not like a chatbot wrapper.

## Principles

- **Keep every piece of information; calm it with structure, not deletion.** The popup
  groups its settings into one list (like a system settings pane); the inspector gives each
  datum one fixed place (rail → band → timeline → canvas → properties). A redesign that
  "declutters" by dropping data was explicitly rejected.
- **Tone, not borders.** Sections separate by surface shade and 1px *inset* rules
  (`box-shadow: inset 0 0 0 1px var(--rule)`), never stacked bordered cards or drop shadows.
- **Systems vocabulary.** Stages are `scan → mask → planner → execute`; counts are
  "variables masked / fields sealed / faces masked"; the proxy is the "local redaction proxy".
- **Only claim what is measured.** The vault is labelled "on-device", not "encrypted" (it is
  plain `chrome.storage.local` today). "Vault leaks" is a real per-step check in
  background.js (`rec.leaks`: vault values found verbatim in the outgoing body), not a promise.
  Don't add a label the code can't back.

## Color

Soft graphite, chosen to be easy on the eyes: off-white ink on dark gray instead of pure
white on black.

| Band | Tokens |
|---|---|
| Surfaces | `--deep` `#0f1013` (rail, footer) · `--sunk` `#121317` (inputs, wells) · `--bg` `#16171b` (canvas) · `--panel` `#1b1c21` · `--row` `#202127` · `--row-hi` `#262830` |
| Ink | `--hi` `#f6f6f8`, `--ink` `#e8e8eb`, `--body` `#c3c4ca`, `--muted` `#999aa2`, `--faint` `#72747c`, `--dim` `#50525a` |
| Rules | `--rule` 6% white, `--rule2` 10%, `--rule3` 16% |
| Primary | off-white pill gradient `--primary-a` → `--primary-b` on `--on-primary` — the only primary |
| Status | `--mint` `#5fd6a0` ok/protected · `--amber` `#e3ac52` warning · `--rose` `#cc6670` destructive/sealed (muted, a kill-switch not an alarm) · `--sky` `#72bce8` reversible token |
| Chart series | `--series-cap` `#039863`, `--series-redact` `#0d8dc8`, `--series-llm` `#cc2e37`, `--series-exec` `#bb8d07` |

**Token chips** say what a value became, everywhere: sky `EMAIL_1` (reversible), rose
`[SYNTHETIC_PAN]` (sealed), mint `SECRET_email` (vault reference), amber `FACE`.

The chart series are **not** the status colours. They were re-validated against `--panel`
on 2026-09-25 with the dataviz validator (dark mode): lightness band, chroma floor, CVD
separation (worst adjacent deutan ΔE 11.6), normal-vision floor (ΔE 16.8) and contrast all
pass. **The order is load-bearing**: it is the stack order of the latency bar, and blue sits
between red and green because those two collapse under deuteranopia when adjacent.
Changing the surface, re-ordering, or adding a series means re-running the validator.

## Typography

Inter for labels, **JetBrains Mono for data**: ids (`el_7`), tokens, timestamps, timings,
counts, step numbers, section labels. Both are vendored variable WOFF2s
(`extension/vendor/fonts/`, fetched by `scripts/fetch-model.mjs`) — extension pages may not
load fonts from a CDN. Missing files fall back to the system faces. `ss03` stays on via
`--features`. The guard dialog uses the system stacks (a page's CSP governs its shadow root).

Headings are deliberately large against small data: inspector view titles 26px, step title
21px, band task 18px, card headings 18px, band numbers 19px, metric numbers 36px, mono section
labels 11.5px uppercase. Inspector body text is 14px (13.5–15.5px in lists and properties) —
raised on 2026-09-27 for visibility on wide screens.

## Brand

The original PREFLAG assets, not a drawn mark: the white wordmark `logo-white.png` (the flag
in the "F") in the popup header, at the start of the inspector band and on the microphone
page; the flag mark `icon_mark.png` (the toolbar icon's flag, inverted to white) in the
inspector's narrow icon rail. `logo.png` is the dark-on-light version for the README.

## Layout

- **Popup** (392px): one state at a time — *idle* (site hero + task + grouped
  Vault / Standing instructions / Planner rows), *running* (task line, four-stage stepper
  with live per-stage timings measured from observed phase changes, protection trio, last
  action, event stream, Halt), *end* (result block with measured facts, protection trio,
  audit / retry / new task). Keys: ⏎ runs, ⇧⏎ newline, Esc halts.
- **Voice** (popup task box only): a 22px mic beside the ⏎ keycap. Listening = mint fill, a
  breathing ring scaled by the live mic level (`--lvl`), and the task box's focus ring in
  mint; the note line under the task says what is happening ("listening… pause when you're
  done", "transcribing on this device…") and then the measured timings. Spoken words stream
  in muted until final (built-in engine). The one-time **microphone page**
  (`mic-permission.html`) is a single centred card in the same system.
- **Inspector**: icon rail (Audit trail · Telemetry · Event stream · Privacy log ·
  Configuration, `#hash`-addressable) + a band with headline numbers. Audit trail is three
  panes: timeline rail → canvas with the **boundary slider** (wipe / split / sent / original)
  → properties (decision parsed/raw, placeholder resolution, timing, page, planner context
  elements/payload). ↑/↓ or j/k move between steps. The single-column views (Telemetry,
  Event stream, Privacy log, Configuration) sit in a centred column up to 1320px wide
  (820px for Configuration) instead of hugging the rail.
- **Screenshots in the inspector** are a local 1600px render of the same redaction, labelled
  "full-res render of what was sent"; the footer shows both sizes (`preview 1600×900 · sent
  768×432 jpeg`) and an "exact upload ↗" link opens the real 768px file.

## Charts

Hand-rolled inline SVG in inspector.js — MV3 forbids remote code and there's no bundler.
Marks carry the series colour; labels, ticks and legends wear text tokens; a 2px surface
gap separates stacked segments; bars ≤24px with a 4px rounded data end; only the slowest
latency column is labelled; a legend for ≥2 series; every chart has a tooltip and a
"View as table" disclosure.

## What this system deliberately does not have

No light mode (a second token set plus a second validated chart palette for a surface no one
demos on). No drop shadows for structure. No chart library, icon font or CSS framework. No
blur on the redaction boxes in the payload image — those must stay opaque; blur is for UI
chrome only (corner labels, lightbox).
