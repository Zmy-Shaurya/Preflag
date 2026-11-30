# Brag Plan: PREFLAG

## What is this app?
A Chrome extension that runs a browser agent's loop but redacts personal data on the device first, so the cloud planner only ever sees a redacted screenshot and synthetic element ids.

## The angle
Quiet, confident security film. The product's own diagram is the joke and the proof: the agent "screenshots your screen at every step", so we show the screen, then watch the privacy boundary sweep across it and turn real values into labelled black bars. No scare tactics, just the before/after.

## Hook (first 3s)
Large type, one line at a time: "AI browser agents screenshot your screen." / "At every step." Behind it, a blurred fake bank page with fictional PII.

## Key moments
- The audit-trail boundary: a draggable line sweeps across a page; left raw, right sanitized. Name, card, Aadhaar, password, face flip into kind-labelled blackout bars one by one.
- The wire: the exact payload the planner gets types out: `el_7`, `EMAIL_1`, `[SYNTHETIC_PASSWORD]`. Real values stay in the browser.
- Proof: pattern-layer benchmark, 97.2% precision, 83.3% recall (58 labelled samples), ~60 MB of local models, CPU only.

## Outro / punchline
Logo, then "Privacy Firewall & Reasoning Loop for Browser Agents."

## User flow worth showing
Type the task (`open Home Loans`) and add a vault line → agent scans, masks, sends the redacted step → audit trail shows raw page vs sanitized payload with the draggable boundary.

## Tone
- Preset: polished
- Creative direction: quiet premium security product film
- Interpretation: few scenes, long holds, restrained motion, graphite palette, mint reserved for "safe" moments.

## Format: landscape — 1920x1080
## Duration: 21s

## Visual identity (from the project, `extension/src/theme.css`)
- Background: #16171b (panels #1b1c21, sunk #121317)
- Accent: mint #5fd6a0 (safe), rose #cc6670 (exposed), amber #e3ac52
- Text: #e8e8eb, headings #f6f6f8, muted #999aa2
- Display font: Inter (project falls back to system sans)
- Body font: Inter; JetBrains Mono for payload and labels
- Strongest visual element: the inspector's raw-vs-sanitized boundary and the kind-labelled blackout bars

## Fictional data note
All names, card, Aadhaar and email values on screen are invented stand-ins. No real user data from the repo.

## Share copy (draft)
Browser agents screenshot your screen at every step. PREFLAG redacts it on-device first, so the cloud planner never sees your PAN, your face or your password.

## Audio direction
- Role: sparse professional accents
- Music: happy-beats-business-moves-vol-12 (steady and clean, ~110 BPM)
- Music treatment: starts 0s, volume ~0.30, fade out over the last 2s
- Music cue guidance: preset read. Strong cues 8.74s, 13.11s, 17.47s, 18.56s; beat grid ~0.55s. Lock boundary sweep start to ~8.74 only if readability allows; lock logo to 17.47s. Mask bars may tick on beats (non-text accents).
- Audio-reactive treatment: subtle; music RMS/bass makes the mint glow on the safe side breathe. No waveform visuals.
- SFX posture: sparse; one soft hit per redaction bar group, key ticks on the payload typing, one bell on the logo
- Restraint rule: nothing aggressive, music never above 0.4

## Storyboard

### Scene 1 — Hook — 3.5s
Blurred fake bank page, fictional PII. Line 1 "AI browser agents screenshot your screen." holds ~1.5s, line 2 "At every step." lands and holds ~1.2s.
Sequential/interaction: lines appear one after the other
Audio intent: tension, low bed only
Transition mood: soft → Scene 2

### Scene 2 — The boundary — 6.5s
Page unblurs; a thin mint line sweeps left to right. Behind it, name, card number, Aadhaar, password field and a face become black bars with kind labels (NAME, CARD, AADHAAR, PASSWORD, FACE). Caption: "Redacted on the device first." (holds ≥1.5s)
Sequential/interaction: bars flip as the line passes, on beat
Audio intent: precise, satisfying
Audio-coupled idea: soft drop per bar group
Transition mood: slide → Scene 3

### Scene 3 — The wire — 5.5s
Terminal-like card types the request: `task: "open Home Loans"`, `el_7 · label: EMAIL_1`, `redacted: true · kind: SYNTHETIC_PASSWORD`. Caption: "Real values never leave the browser." (holds ≥1.5s)
Sequential/interaction: payload types out line by line
Audio intent: focused
Audio-coupled idea: keyboard ticks while typing
Transition mood: soft crossfade → Scene 4

### Scene 4 — Proof and logo — 5.5s
Three stat cards one by one: "97.2% precision", "83.3% recall", "~60 MB local models" with small footnote "pattern layer, 58 labelled samples". Then logo and tagline.
Sequential/interaction: yes — cards in order, hold full set before the logo
Audio intent: resolve
Audio-coupled idea: card placement per stat, bell on logo
Transition mood: fade out

**Music mood:** clean, steady
**Audio summary:** quiet bed, soft accents on redactions, bell on the logo.
