# Redaction

Everything that stops sensitive data leaving the browser. The companion document is
[automation/agent.md](automation/agent.md), which covers the loop that consumes what
this produces.

The rule the whole design serves: **the server is untrusted**. It gets a picture with the
sensitive parts painted over, a list of elements with synthetic ids, and nothing else.
Real values, the `id → element` map and the `token → value` map never leave `content.js`'s
module scope.

## 1. Four detectors

| Layer | Where | Catches | Cost |
|---|---|---|---|
| Regex + Luhn | `redact.js` `PII_PATTERNS` | structured PII — 18 patterns, 14 types | microseconds |
| Local NER | `bert-small-pii-detection`, int8 29MB, offscreen doc | names, addresses, ages — what no pattern can | ~110–190ms/step |
| Field-name heuristic | `redact.js` `SENSITIVE_FIELD_RE` | password/OTP/CVV fields, by *name* not content | free |
| Faces | `background.js` `detectFaces`, pico.js cascade 234KB | frontal faces | ~200ms/step |

None of them is authoritative alone, and they deliberately overlap: the regex layer covers
the whole page, the model covers only the first `NER_CHAR_BUDGET` characters, so anything
past the budget still has pattern coverage.

## 2. Every type, and what happens to it

Patterns are tried in the order below and **the first match at a position wins**, which is
why the secrets sit at the top — a DB URL's `user:password@host` would otherwise be carved
up into a bogus email.

| Type | Matches | Treatment |
|---|---|---|
| `PRIVATEKEY` | PEM block, any `BEGIN … PRIVATE KEY` | `[SYNTHETIC_PRIVATEKEY]` |
| `DBURL` | postgres / mysql / mongodb(+srv) / redis / amqp **with `user:password@`** | `[SYNTHETIC_DBURL]` |
| `JWT` | `eyJ…` three dot-separated segments | `[SYNTHETIC_JWT]` |
| `APIKEY` | OpenAI + Anthropic `sk-…` (incl. `sk-proj-`, `sk-ant-`), AWS `AKIA`/`ASIA` | `[SYNTHETIC_APIKEY]` |
| `PASSWORD` | value after a `password:` / `pwd=` label, 6+ chars, must contain a digit or symbol | `[SYNTHETIC_PASSWORD]` |
| `CARD` | 13–19 digit run, **Luhn-checked** — fails the check, the hit is dropped entirely | `[SYNTHETIC_CARD]` |
| `SSN` | `123-45-6789` | `[SYNTHETIC_SSN]` |
| `AADHAAR` | `1234 5678 9012` and bare 12-digit | `[SYNTHETIC_AADHAAR]` |
| `PAN` | `ABCDE1234F`, case-insensitive | `[SYNTHETIC_PAN]` |
| `GSTIN` | state code 01–38 + PAN shape + `Z` + check char | `[SYNTHETIC_GSTIN]` |
| `BANK` | digits **only** when preceded by an `a/c` or `account no:` label | `[SYNTHETIC_BANK]` |
| `EMAIL` | standard | token `EMAIL_1` |
| `PHONE` | `+…` international, India mobile (`98765 43210`), US `123-456-7890` | token `PHONE_1` |
| `IFSC` | `ABCD0123456` | token `IFSC_1` |
| `NAME` | NER `PERSON` | token `NAME_1` |
| `ADDRESS` | NER `LOCATION` | token `ADDRESS_1` |
| `AGE` | NER `AGE` | token `AGE_1` |
| `PASSPORT` `LICENSE` `ITIN` `IBAN` `IMEI` | NER only, no regex | `[SYNTHETIC_<TYPE>]` |
| face | pico.js frontal cascade | box labelled `FACE` |

Sensitive **fields** are matched structurally rather than by content: any
`type="password"`, or a `name`/`id`/`autocomplete`/`aria-label`/`placeholder` matching
`password|passwd|passphrase|otp|one-time|cvv|cvc|card number|ccnum|ssn|aadhaar|passport|pin|security code|secret`.
Those get `redacted: true`, no label, and a full-element blackout.

### The three treatments

**Token** (`EMAIL_1`) — reversible, and the map is client-side only. This exists so the
agent can carry a value between fields without ever seeing it: the planner says
`value: "EMAIL_1"` and `resolveValue()` swaps the real string in at typing time. A repeated
value always gets the same token, so it stays stable across a task.

**`[SYNTHETIC_<TYPE>]`** — irreversible, no token. Everything in `REDACT_FULL`. The
placeholder names the *kind* (`[SYNTHETIC_PAN]`) because the screenshot panel stamps it
anyway and the planner acts better knowing which field it is looking at; `resolveTokens`
only matches a trailing `_<digits>`, so it is unresolvable by construction. The agent never
needs a card number to decide *what to click*, so it never gets one.

**`SECRET_<key>`** — the inverse. PII the **user typed themselves** into the task or
standing instructions goes into a local vault via `toSecrets()`. The planner sees
`SECRET_email_1`; the value is filled in locally. The user put it there to be used, so
unlike page PII it stays usable.

**Spoken tasks** get one extra step first. Voice input writes PII the way it is said —
"rahul dot sharma at gmail dot com", "nine eight seven six…" — and no detector matches
that. `normalizeSpoken()` (redact.js) restores the written form (`at` / `at the rate` → `@`,
`dot` → `.`, 4+ spoken digits → a number, `plus` before digits → `+`) on the spoken text
only, before `toSecrets` runs. A small stop list keeps commands like "open the site at
google dot com" intact. `test/voice.test.cjs` pins both directions.

## 3. Where redaction is applied

`scan()` runs all of this in one pass and one model round trip:

1. **Screenshot — page text.** DOM text ranges → `Range.getBoundingClientRect()` →
   labelled blackout panels. `drawRedaction` writes the *kind* into the box (`EMAIL`,
   `CARD`), so a judge sees what was hidden rather than just that something was.
2. **Screenshot — sensitive fields.** Whole element blacked out, kind `field`.
3. **Screenshot — values typed into inputs.** Not DOM text nodes, so checked separately.
4. **Screenshot — faces.**
5. **Payload text.** Element labels, `url` and `title` tokenized (a Gmail title carries an
   address, a reset link carries a token). Task and standing instructions run through
   `toSecrets()`.

Plus a live on-page flash overlay, which is cosmetic only — the background stays the source
of truth for what actually leaves.

**Conflict rule:** on overlapping spans `mergeHits` gives regex priority over NER when
they start at the same place. A precise pattern beats a fuzzy model on the same
characters. (A later hit that only *partly* overlaps an earlier one is currently dropped
rather than merged — see Known limits.)

## 4. Screenshot pipeline

```
captureVisibleTab(jpeg, CAPTURE_QUALITY 95)   full resolution, device pixels
   ├── detectFaces()      at FACE_DETECT_WIDTH 1280, on the ORIGINAL capture
   ├── renderShot(768)    draw redactions → jpeg SHOT_QUALITY 0.72     → the UPLOAD
   └── renderShot(1600)   same rects + faces, raw frame and redacted   → inspector only,
                          jpeg 0.9, started after the step is recorded (never uploaded,
                          not counted in ms.redact)
```

Both renders come from one function with the same rects, so the inspector's sharp preview
cannot disagree with what was sent about where a box went; the exact upload is one click
away in the inspector ("exact upload ↗").

Face detection deliberately runs before the downscale: it spends pixels the upload throws
away. Redaction geometry is DOM-derived and scaled at draw time by `k = dpr * scale`, so
shrinking the upload never blurs a box or leaks anything — which is the reason there is no
OCR.

`CAPTURE_QUALITY` is 95 rather than 70 because the capture is itself a lossy JPEG: a low
value there is a *first* destructive pass that `SHOT_QUALITY` can never undo, and it costs
nothing on the wire since the re-encode sets the upload size.

## 5. Tuning

`FACE_DETECT_WIDTH` and `FACE_MIN_FRACTION` are coupled. `run_cascade` walks scales up from
`minsize` with `step = 0.1 * scale`, so cost is dominated by the smallest scale and lands
near `(width × height) / minsize²`. Measured on a 1200×800 frame:

```
320px/20 =  29ms      960px/20 = 317ms
640px/20 = 123ms     1280px/20 = 496ms      1280px/38 = 197ms
```

A fixed `minsize` therefore makes width quadratically expensive. Expressed as a *fraction*
of the frame, 20px@640 and 38px@1280 mean the same thing — "faces down to ~3% of width" —
and cost the same, but at 1280 the cascade judges each face on twice the linear detail.
That is the difference between a small face being detected on some frames and on all of
them.

`FACE_MIN_QUALITY` is the remaining judgement call and can only be set against real pages.
Two tools:

- **`extension/src/face-test.html`** — sweeps detect width × quality over an image and
  draws the boxes. Use **"Load the agent's last capture"**, not a screenshot: an OS
  screenshot is lossless and full-window, while `captureVisibleTab` is JPEG, at the device
  pixel ratio, and covers only the visible viewport. Tuning against the wrong image is
  exactly how "it detects in the tuner but not on the page" happens.
- **The per-step log** — `faces: K kept of N candidate(s) at q>=50 — capture WxH → detect
  WxH, minsize Npx, top scores …`. `N=0` means nothing was found at all (not in the frame,
  too small, or JPEG damage); `N>0, K=0` means the quality gate rejected it.

For NER, **`extension/src/ner-test.html`** runs the real message path and shows which model
entities were **dropped** and why. That distinction matters: "the model found nothing" and
"we discarded its answer" are indistinguishable from outside, and the second one hid a
total NER failure for the entire life of the project.

## 5b. Guard-only detectors (prompt text, not pages)

`guard.js` runs `inspectPrompt` = `detectPiiInText` + `detectBusinessInText`. The second
layer never runs on a page scan: on ordinary pages those rules would black out code samples
and file names and blind the agent, whereas in a prompt the user typed they are precise.

| Type | Matches | Treatment |
|---|---|---|
| `ENVLINE` | the **value** after `NAME=` on its own line | `[SYNTHETIC_ENVLINE]` |
| `GENERICKEY` | the **value** after `api_key:` / `secret=` / `token:` … | `[SYNTHETIC_GENERICKEY]` |
| `FILENAME` | `report.pdf`, `config.yaml`, `main.py` … | flagged only |
| `CODE` | a construct (`function x(`, `class X`, `import …`, `SELECT … FROM`) — not a bare keyword | flagged only |
| `KEYWORD` | the user's own comma/newline list, 3+ chars, whole-word | flagged only |

"Flagged only" means counted under **Business Data** in the dialog and written to the
privacy log, but left untouched by *Replace with Safe Data* — swapping a function
signature for a placeholder destroys the prompt the person is trying to send.

## 6. Known limits

Items marked **(open)** are known issues from the 2026-09-25 audit that are not fixed yet.
(The redaction panels were 92% opaque in that audit; they are now solid.)

- **Wrong-tab capture (open).** `captureVisibleTab()` captures the active tab of the
  current window, not necessarily the agent's tab; switching tabs mid-run sends another
  page's pixels with this page's rects.
- **Partly overlapping hits are dropped, not merged (open).** The uncovered tail of the
  dropped span is left in clear.
- **Scan and capture run in parallel (open)**, so a moving element (carousel, smooth
  scroll) can drift out from under its box.
- **Text nodes over 4000 characters are skipped entirely (open)** — not just from NER but
  from the regex layer too.
- **The URL is sent with its query string and fragment (open)**; only regex PII in it is
  tokenized, so a non-JWT reset or OAuth token goes out as-is.
- **Detector gaps (open):** hyphenated Aadhaar, UPI ids, Stripe `sk_live_`, Google
  `AIza`, GitHub `ghp_`, US phones in parentheses, Indian passports, `autocomplete="cc-*"`
  fields.
- **Small faces.** The detector's minimum is ~3% of the frame width (≈57px on a 1920px
  capture), so small avatars are not redacted.
- **Iframes.** `all_frames: false`, so the content script runs only in the top frame. PII
  inside an embedded frame is neither scanned nor redacted — but it *is* in the screenshot.
  The most serious gap on this list.
- **Shadow DOM.** `querySelectorAll` and the TreeWalker do not pierce shadow roots, so a
  web component's text is invisible to both text layers. (`guard.js` relies on this
  property deliberately, to hide its own dialog from `scan()`.)
- **No OCR.** Text baked into an image, canvas or video is not seen. A face in a JPEG is
  caught; a phone number printed in one is not.
- **Aadhaar has no Verhoeff check** — any 12-digit group is flagged, so order numbers and
  parts of IBANs over-redact.
- **NER budget** — 8000 chars/step, so a name far down a long page is missed. Regex still
  covers the whole page.
- **`LOCATION → ADDRESS` fires on ordinary city names.** "Flights from Delhi to Mumbai"
  becomes `from ADDRESS_1 to ADDRESS_2`. Tokens keep the agent able to act, but the
  screenshot gets black boxes over the city names.
- **Fragmented low-confidence NER spans vanish.** A licence number split into two pieces
  scoring 0.58 and 0.50 loses both to `NER_MIN_SCORE` 0.6, and no regex covers licences.
- **Frontal faces only.** The vendored pico build has no rotation parameter, so a strong
  profile or tilted face is a known miss at any threshold.
- **Unmapped model labels.** `FINANCIAL` and `US_LICENSE_PLATE` exist in the model but are
  in neither `NER_LABEL_MAP` nor the documented drop list — silently unused.

## 7. Measured accuracy of the pattern layer

`node test/pii-benchmark.cjs` runs `detectPiiInText` over 58 labelled synthetic samples — 42
PII values across 14 types and 20 look-alike negatives (order numbers, ISBNs, tracking ids,
pincodes, `Password: Required`, a card "ending 1111").

| Measure | Result |
|---|---|
| Recall | 83.3% — 35 of 42 |
| Precision | 97.2% — 1 false positive |
| Speed | ~40 KB of text in about 3–5 ms |

**Misses (7):** bracketed/landline phone numbers (2), hyphenated Aadhaar, Indian passport
number, UPI id, Google `AIza…` key, GitHub `ghp_…` key. **False positive (1):** the first 12
digits of a longer serial number read as Aadhaar — the known cost of having no Verhoeff check.
The misses are kept in the set on purpose so the figure is not flattered. This covers the
pattern layer only: names and addresses (NER) and faces (pico.js) are not measured here, and
there is no labelled set for them yet.
