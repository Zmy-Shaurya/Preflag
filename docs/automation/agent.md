# The agent loop

How a task becomes actions on a real page. The companion document is
[../redaction.md](../redaction.md), which covers everything that sanitizes what this loop
sends. This one assumes that work already happened.

Nothing runs continuously. One step is **scan → capture → redact → ask → act → settle**,
repeated until the planner says `done`, the user halts (Halt button or Esc), `MAX_STEPS` is reached, or the
loop-breaker gives up.

## 1. One step

```
popup.js  START {task, context, secrets, serverUrl}     task typed, or spoken and passed
   │                                                    through normalizeSpoken() first
   │
   ▼
background.js  runLoop()
   │  toSecrets(task) / toSecrets(context)   PII the user typed → local vault
   ▼
   loopSteps()  ── for step in 0..MAX_STEPS ──────────────────────────────┐
     │                                                                    │
     │  1. SCAN + captureVisibleTab          in parallel (scanAndCapture) │
     │       content.js scan() → elements, redactRects, tokenized url/title
     │       page navigated away? wait for load, re-attach, retry (×3)    │
     │  2. loop-breaker check                                             │
     │  3. redactImage()                     faces + panels → 768px upload│
     │     (hi-res inspector preview starts rendering, not awaited)       │
     │  4. POST /step                        server → Gemini → action     │
     │     (rec.leaks: vault values found verbatim in the body)           │
     │  5. EXECUTE                           content.js execute()         │
     │  6. settleFor(action)                 MutationObserver, not sleep  │
     │  7. record the step for the inspector                              │
     └────────────────────────────────────────────────────────────────────┘
```

`scan()` and the screenshot are captured in parallel because neither depends on the other,
and the scan is the slower of the two now that it includes the NER round trip.

## 2. What the planner sees

`POST /step`, typed by `server/schema.py`:

```python
StepRequest:
  task, context          str    PII already swapped for SECRET_<key>
  url, title             str    tokenized
  elements               [Element]   id / tag / type / role / label / redacted
  screenshot_b64         str    redacted, 768px wide, jpeg
  history                [HistoryItem]   action + result + reasoning, per step
  secret_keys            [str]  key names only, never values
```

Each `Element` is a synthetic id (`el_7`), never a selector and never raw DOM. `label` is
tokenized; `redacted: true` replaces the label entirely for sensitive fields.

It replies with exactly one action:

```python
Action: type: "click" | "type" | "scroll" | "select"
        target_id: "el_7" | None
        value: str | None
StepResponse: reasoning, action, done, summary
```

Pydantic enforces the shape server-side, so a malformed model reply fails at the boundary
rather than halfway through the executor.

## 3. Building the element list

`scan()` in `content.js`:

1. Everything matching `INTERACTIVE`, filtered by `isVisible` (real box, on-screen, not
   `display:none`/`visibility:hidden`/`opacity:0`).
2. Plus a `cursor:pointer` sweep, capped at `POINTER_SWEEP_CAP` (40). SPA nav tabs and
   custom menu items routinely carry no `role`, `href` or `onclick` and are otherwise
   invisible to the planner entirely.
3. Sorted top-to-bottom, left-to-right. Deduplicated on `tag|role|label|sensitivity`, which
   drops the desktop/mobile/footer copies of the same nav.
4. Capped at `MAX_ELEMENTS` (60). The list is in reading order, so the tail is usually the
   least relevant — but see the limits below.

Each surviving element gets `data-agent-id`, and the `id → element` map stays in
`content.js`. The server can only ever name an id it was given.

## 4. Executing an action

`execute()` in `content.js`. Two things here exist because of specific failures on real
sites, and both are worth understanding before touching them.

**Clicks fire a real pointer sequence.** `el.click()` dispatches only a `click` event. Any
widget that opens on `pointerdown`/`mousedown` — flight city pickers, date pickers, most
custom comboboxes — never sees it, so the click "succeeds" and nothing happens.
`realClick()` fires pointerdown → mousedown → focus → pointerup → mouseup → click. The
trailing `click()` is load-bearing: `guard.js` holds sends off that event.

**Typing retargets through the field that opens.** The visible "field" on those same
widgets is frequently a `div`, or a **`readonly`** display input whose real, typeable input
only mounts once activated — often in a portal at body level, not inside the element that
was clicked. `typeableFrom()` therefore: returns the element if it is genuinely typeable
(not `readonly`, not `disabled`); otherwise activates it, waits a short settle, and takes
`document.activeElement`, then a typeable descendant, then whichever typeable input just
appeared anywhere in the document.

Text entry uses the native property setter plus `input`/`change` events, so React and Vue
controlled inputs register the change. `contentEditable` boxes go through
`execCommand('insertText')` instead, because a raw `textContent` write never reaches a
Draft.js/Lexical-style editor's internal model — the DOM looks right while the editor still
believes it is empty, and any Send button gated on that model stays dead.

### Result codes

| Code | Meaning |
|---|---|
| `ok: true` | the action ran and the page reacted |
| `click_had_no_effect` | clicked, but no DOM mutation, focus move or navigation followed |
| `stale_element` | `target_id` no longer resolves, even by `data-agent-id` |
| `not_a_text_field` | nothing typeable found, even after activating the target |
| `contenteditable_write_did_not_stick` | wrote to a rich-text box, read it back, value absent |
| `held_by_prompt_guard` | `guard.js` held the send for the user (see redaction.md) |
| `unknown_action` | action type outside the schema |
| `exec_threw: …` | anything else, surfaced instead of silently killing the message channel |
| `ok: true, navigated: true` | the page went away before it could answer — the action navigated (set by `background.js`, not `execute()`) |

`click_had_no_effect` matters more than it looks. Before it existed, every click reported
success, so a planner aiming at the wrong element got no signal at all and simply re-sent
the same click until the run died. The full history — action, result, reasoning — is fed
back each step, so the planner now learns on the next turn.

## 5. Settling

No fixed sleeps. `waitSettle(timeout, quiet)` resolves once a `MutationObserver` sees the
DOM go quiet for `quiet` ms, or the hard cap hits. The budget is chosen per action, since
most steps are `type`, which changes almost nothing and used to cost a flat 1.2s of dead
time:

| Action | Budget |
|---|---|
| `type` | 150 / 80 |
| `scroll` | 350 / 120 |
| `click`/`select`, same page | 500 / 150 |
| `click`/`select`, navigated | 1800 / 350 |

## 6. Stopping

| Guard | Value | Behaviour |
|---|---|---|
| `MAX_STEPS` | 20 | hard cap on steps per run |
| `LOOP_BREAK_AFTER` | 10 | stop after **more than** this many identical trailing actions |
| loop hint | streak ≥ 2 | injects "the previous action had NO visible effect" into the prompt |
| Halt (popup button / Esc) | — | checked at the top of every step (not yet before EXECUTE — backlog) |
| `done: true` | — | planner reports the task complete, with a summary |

The streak compares `JSON.stringify(action)`, so it only catches byte-identical repeats. A
planner alternating between two wrong targets never trips it and will spend the whole
budget — `click_had_no_effect` is the mitigation, not the streak counter.

## 7. Where state lives

| State | Home | Survives? |
|---|---|---|
| `elementMap` (`el_7` → node) | `content.js` module scope | no — cleared every scan, gone on navigation |
| `tokenState.map` (token → value) | `content.js` module scope | no — reset on navigation |
| `secrets` vault | `content.js`, refreshed by **every** `EXECUTE` | re-sent each step, deliberately |
| `session` (log, steps, counters) | `background.js` in-memory | no — lost when the service worker naps |
| `lastShot` (full-res capture) | `background.js` in-memory | no — same |
| step screenshots (`thumb` upload, `hiThumb`/`rawThumb` 1600px previews) | `background.js` `session.steps` | no — same; previews never leave the browser |

Secrets ride along with every `EXECUTE` rather than being set once at start, because a
full-page navigation reloads the content script and empties the vault — which used to make
a `SECRET_…` on the second page of a login flow get typed in literally.

The service worker napping is the usual cause of "the inspector is empty": re-run to
repopulate.

## 8. Known limits

- **`MAX_ELEMENTS = 60`** is a hard cut in reading order. On a dense page a dropdown's
  options can fall past it, leaving the planner unable to see the thing it just opened.
- **Iframes.** `all_frames: false`, so elements inside a frame are neither listed nor
  clickable. The frame's content is still in the screenshot, which means the planner can
  see a control it has no way to name.
- **Shadow DOM.** `querySelectorAll` does not pierce shadow roots, so web-component
  controls are invisible to `scan()`.
- **Stale-element retry.** Detected and re-queried once by `data-agent-id`; a full
  re-scan-and-retry on repeated staleness is not built. Old `data-agent-id` attributes are
  also never cleared between scans, so the fallback can land on a previous step's element
  (backlog, memory.md).
- **Loop control gaps (backlog).** A second START while running starts a second loop; Halt
  is not re-checked between the planner's reply and EXECUTE; `scroll` with a non-numeric
  value ("up") is a silent no-op; `select` with a missing option still reports ok.
- **Transport.** One POST per step, full context every time. WebSocket plus diff-based
  context is the upgrade.
- **Planner quota.** A wasted run costs up to 20 vision calls. A stuck one now costs 11
  before the loop-breaker fires.
