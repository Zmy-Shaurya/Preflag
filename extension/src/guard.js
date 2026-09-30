/*
 * guard.js — prompt guard for AI chat sites (HANDOFF.md §17), ported from Preflight.
 * A send whose text contains PII (the agent's own detectors, redact.js) is held and
 * the person picks: replace the values with placeholders, send it as it is, or
 * cancel. The decision is written to the on-device privacy log (HANDOFF.md §18) and
 * nowhere else — no network, ever — and the check is synchronous, so a clean prompt
 * goes out with no added delay.
 *
 * Shares the isolated world with redact.js (detectPiiInText, tokenizeText) and
 * content.js (nativeSet, typeContentEditable), which the <all_urls> entry loads.
 */
(() => {
  // Enter-to-send only needs `input` to match, so a stale `send` selector after a
  // site redesign still leaves the most common path guarded.
  const GENERIC = {
    input: 'div[contenteditable="true"], textarea',
    send: 'button[aria-label*="send" i], button[aria-label*="submit" i]',
  };
  /*
   * Site-specific hints, NOT requirements. Verified against chatgpt.com on
   * 2026-09-12: #prompt-textarea, button[data-testid="send-button"] and
   * #composer-submit-button had all three been removed in a redesign — the composer
   * is a plain <textarea> now and the button only carries aria-label="Send message".
   * The guard matched nothing, `input` came back null, and hold() returned silently
   * on every send. Treat anything in here as a hint that may already be stale; the
   * generic selectors below are what actually has to work.
   */
  const CHATGPT = {
    input: '#prompt-textarea',
    send: 'button[data-testid="send-button"], #composer-submit-button',
  };
  const specific = { 'chatgpt.com': CHATGPT, 'chat.openai.com': CHATGPT }[location.hostname];
  // Union, not override: when ChatGPT renames #composer-submit-button the generic
  // aria-label guess still catches the click. A missed send is a silent leak; an
  // over-eager hold is one extra dialog the person dismisses.
  const site = specific
    ? { input: `${specific.input}, ${GENERIC.input}`, send: `${specific.send}, ${GENERIC.send}` }
    : GENERIC;

  let bypass = false; // true only while we re-send an approved message ourselves
  let host = null; // the open dialog's shadow host

  /*
   * Company keywords are user-supplied (inspector -> AI configuration) and live in
   * storage, but the hold must stay SYNCHRONOUS: preventDefault has to run inside the
   * event, before the site's own handler. So the list is compiled at load and refreshed
   * on change — storage is never read inside the event. Optional chaining because
   * test/guard-harness.html stubs chrome.runtime without chrome.storage.
   */
  try {
    chrome.storage?.local?.get(['bizKeywords'], (s) => {
      void chrome.runtime.lastError;
      setBusinessKeywords((s && s.bizKeywords) || '');
    });
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.bizKeywords) setBusinessKeywords(changes.bizKeywords.newValue || '');
    });
  } catch (err) {
    console.warn('[guard] keyword list unavailable', err);
  }

  const textOf = (node) => (!node ? '' : node.value !== undefined ? node.value : node.innerText);

  /*
   * One line at load, because every way this fails looks identical from the outside
   * ("I typed a PAN and it just sent"). If you see no line at all the content script
   * never injected — most often the tab was already open when the extension was
   * loaded or reloaded, and Chrome does not inject into existing tabs. Reload the tab.
   */
  console.info(
    `[guard] armed on ${location.hostname} — detectors `
    + (typeof inspectPrompt === 'function' ? 'ready' : 'MISSING (redact.js did not load)'),
  );

  /*
   * Which box is the person actually typing in.
   *
   * NOT document.querySelector(site.input): that returns the first match in DOCUMENT
   * ORDER, and on ChatGPT that is #mobile-composer-prompt — present in the DOM but
   * hidden on desktop. Reading its empty value finds no PII and lets every send
   * through, with nothing logged. Prefer what is focused (the Enter path is
   * authoritative), then the composer inside the send button's own form, then the
   * first one that is actually rendered. isVisible() comes from content.js.
   */
  function findInput(sendButton) {
    const active = document.activeElement;
    if (active instanceof Element && active.matches(site.input)) return active;
    /*
     * Walk outwards from the send button and take the first visible composer that
     * contains it. Not `closest('form')` — ChatGPT does not use one — and not "first
     * visible in the document", which is wrong the moment a page has two text boxes.
     * The tightest enclosing container is the composer that button belongs to.
     */
    for (let node = sendButton; node; node = node.parentElement) {
      const near = [...node.querySelectorAll(site.input)].find(isVisible);
      if (near) return near;
    }
    const all = [...document.querySelectorAll(site.input)];
    return all.find(isVisible) || all[0] || null;
  }

  /*
   * The single entry point for all three send paths, so nothing can throw out of a
   * capture listener and take the guard down silently — which is what every "it just
   * sent my PAN" report has turned out to be.
   */
  function onSend(event, sendButton) {
    try {
      const input = findInput(sendButton);
      if (!input) {
        console.warn(`[guard] send seen on ${location.hostname} but no composer matched —`
          + ' the selectors are stale for this site, nothing is being checked');
        return;
      }
      hold(event, input, sendButton);
    } catch (err) {
      console.error('[guard] failed, letting the send through:', err);
    }
  }

  /*
   * Diagnostic of last resort.
   *
   * A guard that quietly does nothing is the worst possible outcome, and a selector
   * that matches nothing produces exactly that: no hold, no error, no log. So when a
   * send-SHAPED gesture happens that we did not recognise, say so once per page, with
   * what we actually matched — that is the difference between "the guard is broken"
   * and "the send button on this site is not in our selector list".
   */
  let diagnosed = false;
  function diagnose(what, el) {
    if (diagnosed) return;
    diagnosed = true;
    console.warn(
      `[guard] ${what} on ${location.hostname} — THIS SEND IS NOT BEING CHECKED.`
      + ` Current selectors match ${document.querySelectorAll(site.input).length} composer(s)`
      + ` and ${document.querySelectorAll(site.send).length} send button(s).`,
      el || '',
    );
  }

  /*
   * Testing / debug seam. This component has now failed twice in production in ways
   * the harness could not see, both times in selector resolution, so that step is
   * exposed rather than sealed inside the closure:
   *   - test/guard-harness.html asserts findInput() against a real site's DOM shape.
   *   - in the extension's console context, __guard.inspect() answers the only
   *     question that matters when it looks dead: "what would you check right now?"
   * Isolated-world only — the page cannot reach this, and scan() never lists it.
   */
  self.__guard = {
    site,
    findInput,
    inspect: () => {
      const input = findInput(null);
      return { input, text: textOf(input), found: input && inspectPrompt(textOf(input)) };
    },
  };

  // preventDefault must run synchronously inside the event, before the site's own
  // handler (Preflight's hard-won rule). Detection is synchronous here, so it does.
  function hold(event, input, sendButton) {
    if (bypass) return;
    const text = textOf(input);
    // inspectPrompt = the agent's detectors PLUS the business layer, which is
    // guard-only on purpose: on an ordinary page those rules blind the agent (§16).
    const found = text.trim() ? inspectPrompt(text) : null;
    if (!found || !found.hits.length) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    console.info(`[guard] held a send: ${found.hits.length} finding(s)`);
    try {
      warn(found, text, input, sendButton);
    } catch (err) { // fail open: a broken dialog must never trap the message
      console.error('[guard] dialog failed, letting the send through', err);
      close();
      setTimeout(() => resend(input, sendButton), 0);
    }
  }

  // Document-level capture runs before the site's (React) handlers and survives the
  // composer being re-rendered between typing and sending.
  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const sendButton = target.closest(site.send);
    if (sendButton) {
      onSend(e, sendButton);
      return;
    }
    // Something button-shaped was clicked while a composer had text in it. That is
    // most likely the send button under a name we do not know yet.
    const button = target.closest('button, [role="button"]');
    if (button && textOf(findInput(null)).trim()) {
      diagnose('a button was clicked while the composer had text', button);
    }
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    const input = e.composedPath().find((n) => n instanceof Element && n.matches(site.input));
    if (input) {
      onSend(e, document.querySelector(site.send));
    } else if (e.target instanceof Element
      && (e.target.isContentEditable || /^(INPUT|TEXTAREA)$/.test(e.target.tagName))) {
      diagnose('Enter was pressed in a text box that no selector matched', e.target);
    }
  }, true);
  document.addEventListener('submit', (e) => {
    if (e.target instanceof Element && e.target.querySelector(site.input)) {
      onSend(e, e.target.querySelector(site.send));
    }
  }, true);

  function resend(input, sendButton) {
    const live = document.querySelector(site.send) || sendButton;
    bypass = true;
    try {
      if (live && live.isConnected) live.click();
      else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    } finally {
      bypass = false;
    }
  }

  function close() {
    if (host) host.remove();
    host = null;
    self.promptGuardOpen = false; // read by content.js execute()
  }


  /* -------------------------------------------------------------------------
   * The dialog.
   *
   * Still in a shadow root, for three reasons that all still hold: page CSS cannot
   * restyle it, a page CSP cannot block the styles, and the agent's scan() (plain
   * querySelectorAll) never lists its buttons — the planner must not be able to
   * approve its own held send.
   *
   * Values are shown MASKED. guard.js runs on AI chat sites, the agent's content
   * script matches <all_urls>, and both can be live in the same tab: captureVisibleTab
   * records pixels, and a shadow root hides nothing from a screenshot. Printing the
   * real PAN would hand it to Gemini in the very frame this project exists to scrub.
   * ---------------------------------------------------------------------- */

  const ICONS = {
    warn: '<path d="M10.3 3.9 1.8 18.4A2 2 0 0 0 3.5 21.4h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    shield: '<path d="M12 2.5 20 5.5v6c0 5-3.4 8.6-8 10-4.6-1.4-8-5-8-10v-6l8-3Z"/>',
    personal: '<circle cx="12" cy="8" r="3.2"/><path d="M5.5 20a6.5 6.5 0 0 1 13 0"/>',
    credentials: '<rect x="4" y="10.5" width="16" height="10" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/>',
    business: '<rect x="4" y="3.5" width="16" height="17" rx="1.5"/><path d="M9 8h2M13 8h2M9 12h2M13 12h2M10.5 20.5v-4h3v4"/>',
    chevron: '<path d="m6 14 6-6 6 6"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    send: '<path d="M21.5 2.5 2.5 10.2l7.4 2.9 2.9 7.4 8.7-18Z"/><path d="m9.9 13.1 4.3-4.3"/>',
  };

  // Icon markup only — static strings from the table above, never page or user text.
  const svg = (key, cls) =>
    `<svg class="${cls || ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor"`
    + ` stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[key]}</svg>`;

  const CARDS = [
    ['personal', 'Personal Information'],
    ['credentials', 'Credentials & Secrets'],
    ['business', 'Business Data'],
  ];

  /*
   * The inspector's design system (src/theme.css), mirrored rather than imported:
   * a shadow root cannot reach a stylesheet the page has not loaded, and making
   * theme.css web-accessible would expose it to every site. Same tokens, same
   * values — if theme.css changes, change these. Graphite v3: --card is theme.css
   * --panel, --field is --sunk, --line is --rule2 flattened onto the panel, and
   * --danger is the softened rose. No web fonts here: a page's CSP decides what a
   * shadow root may load, so the stacks fall back to the system faces.
   */
  const CSS = `
    :host {
      --card: #1b1c21; --field: #121317; --ink: #e8e8eb; --ink-bright: #f6f6f8;
      --muted: #999aa2; --faint: #72747c; --line: #2c2d32; --line-strong: rgba(255,255,255,.16);
      --primary: #ececef; --on-primary: #101114;
      --accent: #5fd6a0; --danger: #cc6670; --danger-tint: rgba(204, 102, 112, .12);
      --sans: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      --mono: "JetBrains Mono", ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace;
      --features: "calt", "kern", "liga", "ss03";
    }
    :host, * { box-sizing: border-box; margin: 0; padding: 0; }
    svg { width: 100%; height: 100%; display: block; }
    .backdrop {
      position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
      background: rgba(0, 0, 0, .62); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);
      animation: fade .14s ease-out; padding: 20px;
      font-family: var(--sans); font-feature-settings: var(--features);
      color: var(--ink); line-height: 1.5;
    }
    .box {
      width: min(560px, 100%); max-height: calc(100vh - 40px); overflow-y: auto;
      background: var(--card); border: 1px solid var(--line); border-radius: 10px;
      box-shadow: 0 24px 60px -16px rgba(0, 0, 0, .6);
      animation: pop .18s cubic-bezier(.16, 1, .3, 1);
    }
    .head {
      display: flex; gap: 12px; align-items: flex-start; padding: 16px 20px;
      background: var(--danger-tint); border-bottom: 1px solid var(--line);
    }
    .head-ico { width: 20px; height: 20px; flex: none; margin-top: 1px; color: var(--danger); }
    .head-txt { flex: 1; min-width: 0; }
    .eyebrow {
      font-size: 10.5px; font-weight: 650; letter-spacing: .09em; text-transform: uppercase;
      color: var(--danger); margin-bottom: 3px;
    }
    .head h2 { font-size: 16px; font-weight: 600; letter-spacing: -.01em; color: var(--ink-bright); }
    .head p { font-size: 12.5px; color: var(--muted); margin-top: 2px; }
    .x {
      width: 24px; height: 24px; flex: none; padding: 5px; border: 0; border-radius: 4px;
      background: transparent; color: var(--faint); cursor: pointer;
    }
    .x:hover { color: var(--ink); background: rgba(127, 127, 127, .14); }
    .body { padding: 18px 20px 20px; }
    .lede { display: flex; gap: 18px; align-items: flex-start; justify-content: space-between; }
    .lede p { font-size: 12.5px; color: var(--muted); max-width: 58ch; }
    .risk { text-align: right; flex: none; }
    .risk-label {
      font-size: 10px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase;
      color: var(--faint); margin-bottom: 5px;
    }
    .risk-badge {
      display: inline-flex; align-items: center; gap: 5px; font-family: var(--mono);
      font-size: 11px; font-weight: 700; letter-spacing: .04em; padding: 4px 9px;
      border-radius: 4px; background: var(--danger-tint); color: var(--danger);
      border: 1px solid var(--danger);
    }
    .risk-badge svg { width: 12px; height: 12px; }
    .risk-badge[data-risk="MODERATE"] {
      background: transparent; color: var(--muted); border-color: var(--line-strong);
    }
    .rule { height: 1px; background: var(--line); margin: 16px 0; }
    .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
    .card {
      display: flex; align-items: center; gap: 9px; padding: 10px 11px;
      border: 1px solid var(--line); border-radius: 6px; background: var(--field);
    }
    .card[data-hit="1"] { border-color: var(--danger); background: var(--danger-tint); }
    .card-ico { width: 16px; height: 16px; flex: none; color: var(--faint); }
    .card[data-hit="1"] .card-ico { color: var(--danger); }
    .card-name { flex: 1; font-size: 11px; font-weight: 600; color: var(--muted); line-height: 1.3; }
    .card[data-hit="1"] .card-name { color: var(--ink); }
    .card-n {
      font-family: var(--mono); font-size: 12.5px; font-weight: 700; color: var(--faint);
      font-variant-numeric: tabular-nums;
    }
    .card[data-hit="1"] .card-n { color: var(--danger); }
    .toggle {
      display: inline-flex; align-items: center; gap: 5px; margin-top: 14px; padding: 0;
      border: 0; background: none; cursor: pointer; color: var(--muted);
      font-family: var(--sans); font-size: 11px; font-weight: 650;
      letter-spacing: .07em; text-transform: uppercase;
    }
    .toggle:hover { color: var(--ink); }
    .toggle svg { width: 13px; height: 13px; transition: transform .16s ease; }
    .toggle[aria-expanded="false"] svg { transform: rotate(180deg); }
    .findings { display: grid; gap: 7px; margin-top: 10px; }
    .finding {
      display: flex; gap: 10px; padding: 11px 12px;
      border: 1px solid var(--line); border-radius: 6px; background: var(--field);
    }
    .finding-ico { width: 15px; height: 15px; flex: none; margin-top: 2px; color: var(--faint); }
    .finding-body { min-width: 0; flex: 1; }
    .finding h3 {
      font-size: 10.5px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase;
      color: var(--muted); margin-bottom: 6px;
    }
    .kv { display: grid; grid-template-columns: 92px 1fr; gap: 3px 8px; font-size: 12px; }
    .k { color: var(--faint); }
    .v { font-family: var(--mono); color: var(--ink); word-break: break-all; }
    .v.new { color: var(--accent); }
    .v.flag { font-family: var(--sans); color: var(--faint); font-style: italic; }
    .note {
      display: flex; align-items: center; gap: 8px; margin-top: 14px; padding: 10px 12px;
      background: var(--field); border: 1px solid var(--line); border-radius: 6px;
      font-size: 12px; color: var(--muted);
    }
    .note svg { width: 14px; height: 14px; flex: none; color: var(--accent); }
    .actions { display: flex; gap: 8px; margin-top: 16px; justify-content: flex-end; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 7px;
      font-family: var(--sans); font-size: 13.5px; font-weight: 550;
      padding: 8px 16px; border-radius: 4px; border: 1px solid transparent; cursor: pointer;
      transition: background .12s, border-color .12s, color .12s;
    }
    .btn svg { width: 14px; height: 14px; }
    .btn:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
    .btn-go { background: var(--primary); color: var(--on-primary); border-color: var(--primary); }
    .btn-go:hover { opacity: .88; }
    .btn-any { background: transparent; color: var(--danger); border-color: var(--line-strong); }
    .btn-any:hover { background: var(--danger-tint); border-color: var(--danger); }
    @keyframes fade { from { opacity: 0 } to { opacity: 1 } }
    @keyframes pop { from { opacity: 0; transform: scale(.98) translateY(5px) } to { opacity: 1; transform: none } }
    @media (prefers-reduced-motion: reduce) { .backdrop, .box { animation: none } }
  `;

  // On-device only (HANDOFF.md §18). Fire-and-forget: a failed log must never hold
  // up the person's send, and the worker is the single writer for the ring buffer.
  function record(entry) {
    try {
      chrome.runtime.sendMessage({ type: 'PRIVACY_LOG', entry }, () => void chrome.runtime.lastError);
    } catch (err) {
      console.warn('[guard] privacy log unavailable', err);
    }
  }

  function warn(found, text, input, sendButton) {
    close();
    const { hits, replaceable, counts, risk } = found;
    const valueOf = (h) => h.value || text.slice(h.start, h.end);

    const decide = (decision, after) => {
      record({
        source: 'guard',
        origin: location.hostname,
        risk,
        decision,
        findings: hits.map((h) => ({ type: h.type, masked: maskValue(valueOf(h)) })),
      });
      close();
      if (after) after();
    };
    const cancel = () => decide('cancelled', () => input.focus());

    host = document.createElement('div');
    host.style.all = 'initial';
    host.style.position = 'fixed';
    host.style.inset = '0';
    host.style.zIndex = '2147483647';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = CSS;

    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) cancel(); });

    const box = document.createElement('div');
    box.className = 'box';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'pg-title');
    box.tabIndex = -1;
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') cancel(); });

    /* header */
    const head = document.createElement('div');
    head.className = 'head';
    const headIco = document.createElement('div');
    headIco.className = 'head-ico';
    headIco.innerHTML = svg('warn');
    const headTxt = document.createElement('div');
    headTxt.className = 'head-txt';
    const eyebrow = document.createElement('div');
    eyebrow.className = 'eyebrow';
    eyebrow.textContent = 'Prompt guard';
    const h2 = document.createElement('h2');
    h2.id = 'pg-title';
    h2.textContent = 'Sensitive Data Detected';
    const sub = document.createElement('p');
    sub.textContent = 'Review the details before proceeding.';
    headTxt.append(eyebrow, h2, sub);
    const xBtn = document.createElement('button');
    xBtn.className = 'x';
    xBtn.type = 'button';
    xBtn.setAttribute('aria-label', 'Close without sending');
    xBtn.innerHTML = svg('close');
    xBtn.addEventListener('click', cancel);
    head.append(headIco, headTxt, xBtn);

    /* lede + risk badge */
    const body = document.createElement('div');
    body.className = 'body';

    const lede = document.createElement('div');
    lede.className = 'lede';
    const ledeP = document.createElement('p');
    ledeP.textContent = 'This prompt contains data that may expose sensitive information if sent to a public AI platform.';
    const riskWrap = document.createElement('div');
    riskWrap.className = 'risk';
    const riskLabel = document.createElement('div');
    riskLabel.className = 'risk-label';
    riskLabel.textContent = 'Risk Level';
    const riskBadge = document.createElement('div');
    riskBadge.className = 'risk-badge';
    riskBadge.dataset.risk = risk;
    riskBadge.innerHTML = svg('shield');
    riskBadge.append(document.createTextNode(risk));
    riskWrap.append(riskLabel, riskBadge);
    lede.append(ledeP, riskWrap);

    const rule = document.createElement('div');
    rule.className = 'rule';

    /* the three category cards */
    const cards = document.createElement('div');
    cards.className = 'cards';
    for (const [key, name] of CARDS) {
      const card = document.createElement('div');
      card.className = 'card';
      card.dataset.hit = counts[key] ? '1' : '0';
      const ico = document.createElement('div');
      ico.className = 'card-ico';
      ico.innerHTML = svg(key);
      const nm = document.createElement('div');
      nm.className = 'card-name';
      nm.textContent = name;
      const n = document.createElement('div');
      n.className = 'card-n';
      n.textContent = String(counts[key]);
      card.append(ico, nm, n);
      cards.appendChild(card);
    }

    /* per-finding detail */
    const toggle = document.createElement('button');
    toggle.className = 'toggle';
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'true');
    toggle.innerHTML = svg('chevron');
    const toggleText = document.createElement('span');
    toggleText.textContent = 'Hide Details';
    toggle.appendChild(toggleText);

    /*
     * Tokenize once, before rendering: each hit comes back carrying the token it will
     * actually be replaced by, so what the dialog promises and what the button writes
     * are the same string by construction. Business hits are not in `replaceable`, so
     * they get no token and render as "flagged only".
     * The map is thrown away — this is the person's own prompt, not an agent run, so
     * nothing later needs to resolve EMAIL_1 back to a value.
     */
    const safeText = replaceable.length
      ? tokenizeText(text, { map: {}, counters: {} }, replaceable)
      : null;

    const findings = document.createElement('div');
    findings.className = 'findings';
    for (const h of hits) {
      const row = document.createElement('div');
      row.className = 'finding';
      const ico = document.createElement('div');
      ico.className = 'finding-ico';
      ico.innerHTML = svg(categoryOf(h.type));
      const fBody = document.createElement('div');
      fBody.className = 'finding-body';
      const h3 = document.createElement('h3');
      h3.textContent = typeLabel(h.type);
      const kv = document.createElement('div');
      kv.className = 'kv';
      const kDet = document.createElement('span');
      kDet.className = 'k';
      kDet.textContent = 'Detected:';
      const vDet = document.createElement('span');
      vDet.className = 'v';
      vDet.textContent = maskValue(valueOf(h)); // never the real value — see the note above
      const kRep = document.createElement('span');
      kRep.className = 'k';
      kRep.textContent = 'Replacement:';
      const vRep = document.createElement('span');
      vRep.className = h.token ? 'v new' : 'v flag';
      vRep.textContent = h.token || 'flagged only — left as written';
      kv.append(kDet, vDet, kRep, vRep);
      fBody.append(h3, kv);
      row.append(ico, fBody);
      findings.appendChild(row);
    }
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!open));
      findings.hidden = open;
      toggleText.textContent = open ? 'Show Details' : 'Hide Details';
    });

    const note = document.createElement('div');
    note.className = 'note';
    note.innerHTML = svg('shield');
    note.append(document.createTextNode(
      replaceable.length
        ? 'Replacing will keep your prompt useful while protecting sensitive data.'
        : 'Nothing here can be safely auto-replaced — sending would expose it as written.',
    ));

    /* actions */
    const actions = document.createElement('div');
    actions.className = 'actions';

    const anyway = document.createElement('button');
    anyway.className = 'btn btn-any';
    anyway.type = 'button';
    anyway.innerHTML = svg('send');
    anyway.append(document.createTextNode('Send Anyway'));
    anyway.addEventListener('click', () => decide('sent_anyway', () => resend(input, sendButton)));

    // Business findings are reported but never swapped: replacing a function
    // signature with a placeholder destroys the prompt the person is trying to send.
    // tokenizeText already takes a hits argument, so this costs nothing.
    let replace = null;
    if (replaceable.length) {
      replace = document.createElement('button');
      replace.className = 'btn btn-go';
      replace.type = 'button';
      replace.innerHTML = svg('shield');
      replace.append(document.createTextNode('Replace with Safe Data'));
      replace.addEventListener('click', () => decide('replaced', () => {
        input.focus();
        if (input.isContentEditable) typeContentEditable(input, safeText);
        else nativeSet(input, safeText);
      }));
      actions.append(replace, anyway);
    } else {
      actions.append(anyway);
    }

    body.append(lede, rule, cards, toggle, findings, note, actions);
    box.append(head, body);
    backdrop.appendChild(box);
    shadow.append(style, backdrop);
    document.body.appendChild(host);
    self.promptGuardOpen = true;
    (replace || anyway).focus();
  }
})();
