# Fix: `type` action failing silently on contenteditable boxes

## Symptom

The agent worked fine on plain `<input>`/`<textarea>` fields (e.g. Google Forms)
but failed on rich-text `contenteditable` boxes (e.g. Instagram's DM compose
box): the planner reported `done: true` with a summary claiming the message
was sent, but nothing was actually typed or sent. `execute()` was returning
`{ ok: true }` even though the action had no real effect.

## Root cause (three stacked bugs, all in `extension/src/content.js`)

1. **`el.textContent = value` doesn't reach the real editor.** Rich-text
   boxes (Instagram, and most modern chat/comment widgets) are backed by an
   editor framework (Draft.js/Lexical-style) that keeps its own internal
   model. Writing `textContent` directly mutates the DOM but the framework's
   model never learns about it, so anything gated on that model (e.g. a
   "Send" button's enabled state) stays inert — while `execute()` still
   reported success.

2. **`nativeSet()` crashes on a non-input element.** `nativeSet()` grabs the
   value-setter off `HTMLInputElement.prototype`/`HTMLTextAreaElement.prototype`
   and calls it on whatever element it's given. If a `type`/`select` action
   ever targeted something that wasn't truly an `<input>`/`<textarea>` (e.g.
   contenteditable wasn't detected correctly), this threw
   `TypeError: Illegal invocation`.

3. **That throw was silent.** It happened inside the `chrome.runtime.onMessage`
   listener's `async` IIFE with no `try/catch`, so `sendResponse()` never
   fired. The `EXECUTE` message just vanished — no error in the log, no
   entry in the inspector, nothing. Looked exactly like "nothing happened."

## The fix

In `execute()`'s action dispatch (the `switch (action.type)` block):

- **`type` on a contentEditable element** now goes through
  `document.execCommand('insertText', false, value)` (after selecting all
  existing content) instead of a raw `textContent` write. `execCommand`
  fires real `beforeinput`/`input` events with `inputType: 'insertText'`,
  which is the pipeline rich-text editors actually listen to — same idea as
  `nativeSet()` using the native property setter for plain inputs.

  ```js
  // contentEditable rich-text boxes (Instagram DM, most chat/comment widgets)
  // run their own editor (Draft.js/Lexical-style) with an internal model that a
  // direct `textContent =` write never reaches - the DOM looks right but the
  // editor still thinks it's empty, so a "Send" button gated on that state does
  // nothing while execute() still reports ok. execCommand('insertText', ...)
  // goes through the real beforeinput/input pipeline those editors listen to,
  // same as nativeSet() does for <input>/<textarea> via the property setter.
  function typeContentEditable(el, value) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.addRange(range);
    const ok = document.execCommand('insertText', false, value);
    if (!ok) {
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    }
  }
  ```

- **The write is verified, not assumed.** After typing into a
  contentEditable element, check that the value actually landed before
  reporting success — with a short settle window first (see "Follow-up fix"
  below for why the window is required, not optional):

  ```js
  await waitSettle(180, 50);
  if (v && !(el.textContent || '').includes(v)) {
    return { ok: false, error: 'contenteditable_write_did_not_stick' };
  }
  ```

  This matters even with `execCommand` working correctly, because some
  editors reconcile their DOM from an internal model shortly after an
  external mutation and can revert it. A `false` here now shows up in
  `history` on the next planner request, so the model gets a real signal
  instead of hallucinating success from a stale screenshot.

- **`nativeSet()` is now only called on real inputs**, and any other element
  reaching `type`/`select` returns a clear error instead of throwing:

  ```js
  const editable = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
  // ...
  } else if (editable) {
    nativeSet(el, v);
  } else {
    return { ok: false, error: 'not_a_text_field' };
  }
  ```

  Same pattern applied to `select`.

- **The whole `switch` is wrapped in `try/catch`**, so any exception (from
  this or a future bug) becomes a visible `{ ok: false, error: 'exec_threw: ...' }`
  instead of silently killing the message channel:

  ```js
  try {
    switch (action.type) {
      /* click / type / select / default */
    }
  } catch (e) {
    return { ok: false, error: `exec_threw: ${e.message}` };
  }
  ```

## Follow-up fix: the verification itself introduced a perf regression

Shipping the fix above made the agent noticeably slower — not because
`execCommand` does more real work (it does, but that's a fixed, small cost),
but because **the stickiness check originally ran with zero delay**:

```js
typeContentEditable(el, v);
if (v && !(el.textContent || '').includes(v)) {   // checked immediately, 0ms grace
  return { ok: false, error: 'contenteditable_write_did_not_stick' };
}
```

Draft.js/Lexical-style editors often reconcile their DOM from an internal
model **asynchronously** — a microtask or two after the input event, not
synchronously inside it. Checking that fast turned real successes into false
negatives. The planner would then see a failure in `history` and retry the
same field — a whole extra multi-second LLM round trip per false negative.
*That* retry cost, not the edit itself, was the actual source of "this got
slower."

Fix: give the editor one short, adaptive settle window — reusing
`waitSettle()` (already in this file, used elsewhere for the same
mutations-go-quiet purpose) instead of a blind `setTimeout` — before
checking:

```js
typeContentEditable(el, v);
await waitSettle(180, 50); // let async reconciliation finish before verifying
if (v && !(el.textContent || '').includes(v)) {
  return { ok: false, error: 'contenteditable_write_did_not_stick' };
}
```

This adds at most ~180ms (usually far less — it resolves as soon as
mutations pause for 50ms) on top of the existing post-action settle, only for
contentEditable `type` actions. That's a rounding error against the
multi-second LLM round trip per step, traded against avoiding the far more
expensive wrong-retry failure mode.

**Generalizable lesson:** never verify a DOM write against a framework you
don't control with a zero-delay read. If the framework might reconcile
asynchronously, give it one adaptive settle window before trusting a
negative result. See [rules.md](rules.md) "Error handling."

## File touched

`extension/src/content.js` — only `execute()` and a new helper
`typeContentEditable()` next to `nativeSet()`. No other files changed for
this fix.

## Gotcha hit while debugging (not a code bug, worth remembering)

Content scripts already injected into an **already-open tab** are not
replaced just by reloading the extension in `chrome://extensions`. After any
`content.js` change, reload the extension *and* hard-refresh the target tab
before retesting — otherwise you're still testing the old code and the
symptom looks unchanged.
