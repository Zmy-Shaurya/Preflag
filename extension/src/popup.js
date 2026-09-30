/*
 * popup.js — one state at a time: idle (compose a task), running (live monitor),
 * end (result). Reads live state from the worker with the proven STATUS poll; the
 * only thing it persists is settings text and which finished run was dismissed.
 * maskValue() comes from redact.js — vault values are never printed in full here.
 */
const $ = (id) => document.getElementById(id);

const MAX_STEPS = 20; // mirrors background.js, display only
const PHASES = ['scan', 'protect', 'ai', 'exec'];
const INSPECTOR = chrome.runtime.getURL('src/inspector.html');

let tab = null;           // the tab a run will act on
let lastStatus = null;
let dismissedRun = null;  // startedAt of a finished run the person moved past
let healthOk = null;
let startingAt = 0;       // set on Run until the worker reports the new session

/* ---------------------------------------------------------------- settings */

function parseSecrets(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*([\w.-]+)\s*[=:]\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

async function load() {
  const s = await chrome.storage.local.get(['serverUrl', 'task', 'context', 'secretsText', 'dismissedRun', 'model']);
  $('server').value = s.serverUrl || 'http://localhost:8000';
  $('task').value = s.task || '';
  $('context').value = s.context || '';
  $('secrets').value = s.secretsText || '';
  dismissedRun = s.dismissedRun || null;
  modelOverride = s.model || '';
  autosize();
  renderVault();
  renderContext();
  loadTab();
  checkHealth();
  updateStatus();
}

// Settings save as they are typed, so closing the popup never loses an edit.
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => chrome.storage.local.set({
    serverUrl: serverUrl(), task: $('task').value, context: $('context').value, secretsText: $('secrets').value,
  }), 250);
}
const serverUrl = () => ($('server').value.trim() || 'http://localhost:8000').replace(/\/+$/, '');

/* ---------------------------------------------------------------- target tab */

// Chrome refuses to inject into its own pages, the Web Store and PDFs; say so up front
// instead of letting the run fail on its first step.
const unscriptable = (url) => !/^https?:|^file:/.test(url || '')
  || /^https:\/\/chrome\.google\.com\/webstore|^https:\/\/chromewebstore\.google\.com/.test(url);

async function loadTab() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const fav = $('fav');
  fav.textContent = '';
  if (!tab) return;
  let host = tab.url || '';
  try { host = new URL(tab.url).hostname || tab.url; } catch (_) { /* keep raw */ }
  $('host').textContent = host || 'this tab';
  if (tab.favIconUrl && /^https?:|^data:/.test(tab.favIconUrl)) {
    const img = document.createElement('img');
    img.src = tab.favIconUrl;
    img.alt = '';
    img.onerror = () => { fav.textContent = (host[0] || '?').toUpperCase(); };
    fav.appendChild(img);
  } else {
    fav.textContent = (host[0] || '?').toUpperCase();
  }
  const bad = unscriptable(tab.url);
  $('site-sub').textContent = bad
    ? 'the agent cannot run on this page — open a normal website'
    : `target · tab ${tab.index + 1} · active`;
  $('site-sub').classList.toggle('bad', bad);
  $('start').disabled = bad;
  $('run-host').textContent = host;
}

/* ---------------------------------------------------------------- planner health */

let modelOverride = '';
let healthTimer = null;
async function checkHealth() {
  const url = serverUrl();
  $('planner-desc').textContent = `proxy ${url.replace(/^https?:\/\//, '')}`;
  $('planner-val').textContent = 'checking…';
  $('health-dot').className = 'dot';
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`${url}/health`, { signal: ctrl.signal });
    const body = await res.json();
    healthOk = !!body.ok;
    const model = modelOverride || body.model || 'server default';
    $('planner-val').textContent = model;
    $('health-note').textContent = modelOverride ? 'model override set in inspector' : 'reachable';
  } catch (_) {
    healthOk = false;
    $('planner-val').textContent = 'offline';
    $('health-note').textContent = 'no response — is the server running?';
  } finally {
    clearTimeout(t);
  }
  $('health-dot').className = `dot ${healthOk ? 'ok' : 'bad'}`;
  renderHeader(lastStatus);
}

/* ---------------------------------------------------------------- vault + rows */

function renderVault() {
  const secrets = parseSecrets($('secrets').value);
  const keys = Object.keys(secrets);
  $('vault-desc').textContent = `${keys.length ? `${keys.length} entr${keys.length === 1 ? 'y' : 'ies'}` : 'no entries'} · on-device`;
  const table = $('vault-table');
  table.textContent = '';
  for (const k of keys) {
    const tr = document.createElement('tr');
    const tk = document.createElement('td');
    tk.className = 'k';
    tk.textContent = k;
    const tv = document.createElement('td');
    tv.className = 'v2';
    tv.textContent = maskValue(secrets[k]).replace(/•{9,}/, '••••••••'); // never the real value; dots capped for width
    const ts = document.createElement('td');
    ts.className = 's';
    ts.innerHTML = '<span class="dot ok"></span>on-device';
    tr.append(tk, tv, ts);
    table.appendChild(tr);
  }
  $('vault-empty').hidden = keys.length > 0;
}

function renderContext() {
  const v = $('context').value.trim();
  $('ctx-val').textContent = v ? `${v.length} chars` : 'none';
}

function toggleRow(row, sub, force) {
  const open = force != null ? force : row.getAttribute('aria-expanded') !== 'true';
  row.setAttribute('aria-expanded', String(open));
  $(sub).hidden = !open;
  return open;
}

function setVaultEditing(on) {
  $('vault-edit').hidden = !on;
  $('vault-view').hidden = on;
  $('vault-toggle').textContent = on ? 'done' : 'edit values';
  if (on) $('secrets').focus();
  else renderVault();
}

$('vault-row').onclick = () => {
  const open = toggleRow($('vault-row'), 'vault-sub');
  if (!open) setVaultEditing(false);
};
$('vault-toggle').onclick = () => setVaultEditing($('vault-edit').hidden);
$('ctx-row').onclick = () => { if (toggleRow($('ctx-row'), 'ctx-sub')) $('context').focus(); };
$('planner-row').onclick = () => { if (toggleRow($('planner-row'), 'planner-sub')) $('server').focus(); };

$('secrets').addEventListener('input', () => { saveSoon(); renderVault(); });
$('context').addEventListener('input', () => { saveSoon(); renderContext(); });
$('server').addEventListener('input', () => {
  saveSoon();
  clearTimeout(healthTimer);
  healthTimer = setTimeout(checkHealth, 500);
});

// The ask grows with its content up to the CSS max-height.
function autosize() {
  const t = $('task');
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight}px`;
}
$('task').addEventListener('input', () => { autosize(); saveSoon(); });

/* ---------------------------------------------------------------- navigation */

const openInspector = (hash = '') => chrome.tabs.create({ url: INSPECTOR + hash });
$('inspect').onclick = () => openInspector();
$('settings').onclick = () => openInspector('#config');
$('open-config').onclick = () => openInspector('#config');
$('live-trace').onclick = () => openInspector('#audit');
$('open-audit').onclick = () => openInspector('#audit');
$('privacy-link').onclick = () => openInspector('#privacy');

/* ---------------------------------------------------------------- run control */

async function start(taskText) {
  if (voice.active) { voiceStop(); return; } // finish the utterance first; never run half-heard text
  const task = (taskText != null ? taskText : $('task').value).trim();
  if (!task) { $('task').focus(); return; }
  if (!tab || unscriptable(tab.url)) return;
  await chrome.storage.local.set({
    serverUrl: serverUrl(), task, context: $('context').value.trim(), secretsText: $('secrets').value,
  });
  phaseMarks = {};
  startingAt = Date.now();
  chrome.runtime.sendMessage({
    type: 'START',
    task,
    context: $('context').value.trim(),
    secrets: parseSecrets($('secrets').value),
    serverUrl: serverUrl(),
    tabId: tab.id,
  });
  // Show the monitor at once; the next poll fills it in.
  render({ running: true, phase: 'scan', steps: 0, log: [], task, startedAt: Date.now() });
}

const stop = () => chrome.runtime.sendMessage({ type: 'STOP' });

$('start').onclick = () => start();
$('stop').onclick = stop;
$('retry').onclick = async () => {
  const { task } = await chrome.storage.local.get('task');
  start(task || '');
};
$('new-task').onclick = async () => {
  dismissedRun = lastStatus && lastStatus.startedAt;
  await chrome.storage.local.set({ dismissedRun });
  render(lastStatus);
  $('task').focus();
  $('task').select();
};

document.addEventListener('keydown', (e) => {
  const state = document.body.dataset.state;
  if (e.key === 'Escape' && state === 'running') { e.preventDefault(); stop(); return; }
  if (e.key === 'Enter' && !e.shiftKey && e.target === $('task') && state === 'idle') {
    e.preventDefault();
    start();
  }
});

/* ---------------------------------------------------------------- rendering */

const fmtMs = (v) => (v == null ? '—' : v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(1)}s`);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const ERR_RE = /\b(fail|failed|fatal|unreachable|error|can't attach|stopped:)\b/i;

// Which of the three views applies. A finished run the person dismissed reads as idle.
function stateOf(s) {
  if (startingAt) return 'running';
  if (!s) return 'idle';
  if (s.running) return 'running';
  if (!s.startedAt || s.startedAt === dismissedRun) return 'idle';
  if (s.done) return 'done';
  return (s.steps || (s.log || []).length) ? 'error' : 'idle';
}

function renderHeader(s) {
  const state = stateOf(s);
  const [text, tone, dot] = {
    idle: healthOk === false ? ['offline', 'warn', 'warn'] : ['armed', 'ok', 'ok'],
    running: [{ scan: 'scanning', protect: 'masking', ai: 'planning', exec: 'executing' }[s && s.phase] || 'executing', 'ok', 'live'],
    done: ['complete', 'ok', 'ok'],
    error: ['attention', 'bad', 'bad'],
  }[state];
  $('status-text').textContent = text;
  $('status').dataset.tone = tone;
  $('status-dot').className = `dot ${dot}`;
}

function counts(s) {
  const faces = s.faces || 0;
  const sealed = s.fields || 0;
  return { masked: Math.max(0, (s.redactions || 0) - faces - sealed), sealed, faces };
}

// Stage timings are measured here, from the phase transitions this poll observes.
// Opening the popup mid-step shows "—" for stages it did not see start.
let phaseMarks = {};
let markedStep = -1;
function trackPhase(s) {
  const now = Date.now();
  if (s.steps !== markedStep) { phaseMarks = {}; markedStep = s.steps; }
  if (!phaseMarks[s.phase]) phaseMarks[s.phase] = now;
  return now;
}

function renderStepper(s) {
  const now = trackPhase(s);
  const idx = PHASES.indexOf(s.phase);
  const cur = s.current && s.current.n === s.steps + 1 ? s.current : null; // this step's record, once scanned
  const kinds = cur ? cur.kinds || [] : [];
  const faceN = kinds.filter((k) => k === 'face').length;
  const detail = {
    scan: idx > 0 && cur ? `${cur.elements} elements${s.ner ? ` · ner ${String(s.ner).split(' ')[0]}` : ''}` : idx === 0 ? 'reading page' : '',
    protect: cur ? `${plural(kinds.length - faceN, 'region')} · ${plural(faceN, 'face')}` : idx === 1 ? 'redacting on-device' : '',
    ai: idx === 2 ? 'awaiting response' : idx > 2 ? 'decided' : '',
    exec: idx === 3 ? 'running action' : '',
  };
  document.querySelectorAll('.stp').forEach((row) => {
    const p = row.dataset.phase;
    const i = PHASES.indexOf(p);
    row.dataset.st = idx < 0 ? '' : i < idx ? 'done' : i === idx ? 'active' : '';
    row.querySelector('.n').textContent = row.dataset.st === 'done' ? '✓' : String(i + 1);
    row.querySelector('small').textContent = detail[p];
    const start = phaseMarks[p];
    const next = phaseMarks[PHASES[i + 1]];
    row.querySelector('.ms').textContent = !start ? '—'
      : i === idx ? `${fmtMs(now - start)}…`
        : next ? fmtMs(next - start) : '—';
  });
}

// Everything in an action came back from the server, so it is escaped before it
// touches innerHTML — an extension page must not render markup a model wrote.
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function describeAction(a) {
  if (!a) return '';
  const target = a.target_id ? ` <code>${esc(a.target_id)}</code>` : '';
  const tokenise = (v) => esc(v).replace(/\bSECRET_[\w.-]+\b/g, '<span class="tok sec">$&</span>')
    .replace(/\b[A-Z]+(?:_[A-Z]+)*_\d+\b/g, '<span class="tok">$&</span>');
  switch (a.type) {
    case 'type': return `Typed ${a.value != null ? tokenise(a.value) : 'text'} into${target}`;
    case 'click': return `Clicked${target}`;
    case 'scroll': return `Scrolled${a.value ? ` ${esc(a.value)}px` : ''}${target ? ` near${target}` : ''}`;
    case 'select': return `Selected ${a.value != null ? tokenise(a.value) : 'an option'} in${target}`;
    default: return esc(a.type);
  }
}

function renderLast(s) {
  const last = s.last;
  if (!last) {
    $('last-line').textContent = 'Waiting for the first decision…';
    $('last-why').textContent = '';
    $('last-ico').classList.remove('bad');
    return;
  }
  const ok = last.result && last.result.ok;
  $('last-line').innerHTML = describeAction(last.action)
    + (ok ? '' : ` <span class="tok seal">${esc((last.result && last.result.error) || 'failed')}</span>`);
  $('last-why').textContent = last.reasoning || '';
  $('last-ico').classList.toggle('bad', !ok);
}

function tagFor(msg) {
  if (/^scanning/.test(msg)) return ['scan', ''];
  if (/^protecting|^no sensitive|^faces:/.test(msg)) return ['mask', ''];
  if (/^local NER/.test(msg)) return ['ner', ''];
  if (/^DONE:/.test(msg)) return ['done', 'ok'];
  if (ERR_RE.test(msg)) return ['error', 'err'];
  if (/ms total/.test(msg)) return ['exec', 'ok'];
  if (/\{.*\}$/.test(msg)) return ['planner', ''];
  return ['info', ''];
}

let lastLogLen = -1;
function renderLog(lines) {
  $('log-count').textContent = plural(lines.length, 'event');
  if (lines.length === lastLogLen) return;
  lastLogLen = lines.length;
  const box = $('log');
  const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
  box.textContent = '';
  if (!lines.length) {
    box.innerHTML = '<div class="empty">starting…</div>';
    return;
  }
  for (const line of lines) {
    const m = line.match(/^(\d{2}:\d{2}:\d{2}) \[\d+\] (.*)$/s);
    const time = m ? m[1] : '';
    const msg = m ? m[2] : line;
    const [tag, cls] = tagFor(msg);
    const row = document.createElement('div');
    row.className = 'ln';
    const t = document.createElement('span');
    t.className = 't0';
    t.textContent = time;
    const g = document.createElement('span');
    g.className = cls;
    g.textContent = tag;
    const x = document.createElement('span');
    x.className = `msg ${cls}`;
    x.textContent = msg;
    row.append(t, g, x);
    box.appendChild(row);
  }
  if (stick) box.scrollTop = box.scrollHeight;
}

function renderEnd(s, state) {
  const ok = state === 'done';
  $('end-card').classList.toggle('bad', !ok);
  const icon = ok
    ? '<svg class="i" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>'
    : '<svg class="i" viewBox="0 0 24 24"><path d="M12 8v5M12 16.5h.01"/><circle cx="12" cy="12" r="9"/></svg>';
  $('end-title').innerHTML = `${icon}<span></span>`;
  $('end-title').querySelector('span').textContent = ok ? 'Task complete' : 'Run stopped';
  const lines = s.log || [];
  const cause = [...lines].reverse().find((l) => ERR_RE.test(l));
  $('end-text').textContent = ok
    ? (s.summary || 'The planner reported the task as done.')
    : (cause ? cause.replace(/^\d{2}:\d{2}:\d{2} \[\d+\] /, '') : 'The run ended before the task was done.');
  $('f-steps').textContent = String(s.steps || 0).padStart(2, '0');
  $('f-dur').textContent = s.startedAt && s.finishedAt ? fmtMs(s.finishedAt - s.startedAt) : '—';
  $('f-retries').textContent = s.retries || 0;
  $('f-retries').className = `n${s.retries ? ' warn' : ''}`;
  $('f-leaks').textContent = s.leaks || 0;
  $('f-leaks').className = `n ${s.leaks ? 'warn' : 'good'}`;
  const c = counts(s);
  $('e-masked').textContent = c.masked;
  $('e-sealed').textContent = c.sealed;
  $('e-faces').textContent = c.faces;
  $('retry').hidden = ok;
}

function render(s) {
  const state = stateOf(s);
  document.body.dataset.state = state;
  $('v-idle').hidden = state !== 'idle';
  $('v-run').hidden = state !== 'running';
  $('v-end').hidden = state !== 'done' && state !== 'error';
  renderHeader(s);
  if (!s) return;

  if (state === 'running') {
    $('run-task').textContent = s.task || '';
    $('run-step').textContent = String(Math.min(MAX_STEPS, (s.steps || 0) + 1)).padStart(2, '0');
    $('run-time').textContent = s.startedAt ? `${((Date.now() - s.startedAt) / 1000).toFixed(1)}s` : '0.0s';
    renderStepper(s);
    const c = counts(s);
    $('n-masked').textContent = c.masked;
    $('n-sealed').textContent = c.sealed;
    $('n-faces').textContent = c.faces;
    renderLast(s);
    renderLog(s.log || []);
  } else if (state === 'done' || state === 'error') {
    renderEnd(s, state);
  }
}

async function updateStatus() {
  const s = await chrome.runtime.sendMessage({ type: 'STATUS' }).catch(() => null);
  if (!s) return;
  // Until the worker has swapped in the new session, STATUS still describes the old one.
  if (startingAt && (s.startedAt || 0) >= startingAt - 1000 && s.running) startingAt = 0;
  if (startingAt && Date.now() - startingAt > 5000) startingAt = 0; // START never landed
  lastStatus = s;
  render(s);
}

/* ---------------------------------------------------------------- voice input
 * Two on-device engines, never a cloud one (HANDOFF §21):
 *
 *   builtin — Chrome's own recognizer with `processLocally = true`. Instant, streams
 *             words while you talk. Used only when its model is already installed:
 *             without the flag Chrome silently falls back to cloud recognition, and
 *             waiting on its install hangs forever in Brave.
 *   local   — Moonshine-tiny in the offscreen document (same transformers.js runtime as
 *             NER). Records until you pause, then transcribes: ~270ms for a 3s command
 *             once warm. Works in Brave, Edge and any Chrome without the built-in model.
 *
 * Either way the finished text goes through normalizeSpoken() (redact.js) so spoken PII
 * ("rahul dot sharma at gmail dot com") is back in written form before toSecrets sees
 * it, and only the spoken part is rewritten. Timings shown are measured here.
 */
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const VOICE_NOTE = 'Values detected here move to the vault before dispatch';
const voice = { engine: null, lang: 'en-US', active: null, base: '' };

// Pause detection for the local engine. Microphones differ; these are the knobs.
const VAD_MIN_RMS = 0.012;      // absolute floor for "someone is talking"
const VAD_FLOOR_X = 2.2;        // ...or this many times the measured room noise
const VAD_SILENCE_MS = 800;     // a pause this long ends the command
const VAD_NO_SPEECH_MS = 5000;  // nothing heard at all: give up
const VAD_MAX_MS = 15000;       // hard cap on one command

function setNote(text, cls = '') {
  $('ask-note').textContent = text;
  $('ask-note').className = cls;
}

async function isBrave() {
  try { return !!(navigator.brave && await navigator.brave.isBrave()); } catch (_) { return false; }
}

async function voiceSetup() {
  const builtinOk = SpeechRec && typeof SpeechRec.available === 'function' && 'processLocally' in SpeechRec.prototype;
  let builtinStatus = 'unavailable';
  if (builtinOk) {
    // en-US first: a locale variant (en-IN) can report "downloadable" and never arrive.
    const langs = [...new Set(['en-US', navigator.language].filter((l) => /^en\b/i.test(l || '')))];
    for (const lang of langs) {
      const status = await SpeechRec.available({ langs: [lang], processLocally: true }).catch(() => 'unavailable');
      if (status === 'available') { builtinStatus = status; voice.lang = lang; break; }
      if (builtinStatus === 'unavailable' && status !== 'unavailable') builtinStatus = status;
    }
  }
  if (builtinStatus === 'available') {
    voice.engine = 'builtin';
    $('mic').title = `Speak the task — ${voice.lang}, Chrome's on-device recognizer`;
    $('mic').hidden = false;
    return;
  }

  const hasLocal = await fetch(chrome.runtime.getURL('models/moonshine-tiny/config.json')).then((r) => r.ok).catch(() => false);
  if (hasLocal) {
    voice.engine = 'local';
    $('mic').title = 'Speak the task — transcribed by PREFLAG’s on-device model';
    $('mic').hidden = false;
    // Load the model while the person reads the popup (~3s the first time per session),
    // so the first command doesn't pay for it.
    chrome.runtime.sendMessage({ type: 'ASR_WARM' }).catch(() => {});
    // Chrome can later switch to its instant engine; start that download quietly. Not in
    // Brave, where it never completes.
    if (builtinStatus === 'downloadable' && !(await isBrave())) {
      SpeechRec.install({ langs: ['en-US'], processLocally: true }).catch(() => {});
    }
  }
  // Neither engine: no mic button. Voice is a convenience, never a cloud fallback.
}

// The popup cannot show Chrome's microphone prompt, so the grant happens once in a tab.
async function micGranted() {
  const p = await navigator.permissions.query({ name: 'microphone' }).catch(() => null);
  return !!p && p.state === 'granted';
}
const askForMic = () => chrome.tabs.create({ url: chrome.runtime.getURL('src/mic-permission.html') });

function setListening(on) {
  $('mic').setAttribute('aria-pressed', String(on));
  $('mic').closest('.ask').classList.toggle('listening', on);
  if (!on) $('mic').style.removeProperty('--lvl');
}

// Shared ending for both engines: written-form PII, text in the box, the measured note.
function finishUtterance(spoken, note) {
  const box = $('task');
  box.classList.remove('interim');
  const text = String(spoken || '').trim();
  if (text) {
    box.value = voice.base + normalizeSpoken(text);
    saveSoon();
    setNote(note);
    setTimeout(() => { if (!voice.active) setNote(VOICE_NOTE); }, 6000);
  } else {
    box.value = voice.base.trimEnd();
    if ($('ask-note').className !== 'err') setNote(VOICE_NOTE);
  }
  autosize();
  setListening(false);
  $('mic').classList.remove('busy');
  voice.active = null;
  box.focus();
}

const fmtVoiceMs = (v) => (v == null ? '—' : v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(1)}s`);

/* builtin: Chrome streams interim words; onend fires once it finalises after a pause. */
function startBuiltin() {
  const rec = new SpeechRec();
  rec.lang = voice.lang;
  rec.processLocally = true; // on-device or nothing
  rec.interimResults = true;
  rec.continuous = false;    // one command, ended by a pause
  rec.maxAlternatives = 1;

  const box = $('task');
  const t0 = performance.now();
  let tFirst = 0;
  let tEnd = 0;
  let finalText = '';
  let interim = '';

  rec.onresult = (e) => {
    if (!tFirst) tFirst = performance.now();
    finalText = '';
    interim = '';
    for (const r of e.results) (r.isFinal ? (finalText += r[0].transcript) : (interim += r[0].transcript));
    box.value = voice.base + finalText + interim;
    box.classList.toggle('interim', !!interim);
    autosize();
  };
  rec.onspeechend = () => { tEnd = performance.now(); };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed') askForMic();
    else if (e.error === 'no-speech') setNote('didn’t catch that — tap the mic and try again', 'err');
    else if (e.error !== 'aborted') setNote(`voice unavailable: ${e.error}`, 'err');
  };
  rec.onend = () => {
    const done = performance.now();
    // Stopped mid-word: keep what was heard rather than dropping the unfinalised tail.
    finishUtterance(`${finalText} ${interim}`,
      `voice · first words ${fmtVoiceMs(tFirst ? tFirst - t0 : null)} · final ${fmtVoiceMs(tEnd ? done - tEnd : null)} after you stopped · on-device`);
  };

  voice.active = { stop: () => rec.stop() };
  setListening(true);
  setNote('listening… recognised on this device', 'live');
  rec.start();
}

/* local: record, end on a pause, decode to 16kHz mono, transcribe in the offscreen doc. */
function pcmToBase64(float32) {
  const pcm = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) pcm[i] = Math.max(-1, Math.min(1, float32[i])) * 0x7fff;
  const bytes = new Uint8Array(pcm.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function startLocal() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    if (e.name === 'NotAllowedError') askForMic();
    else setNote(`no microphone available (${e.name})`, 'err');
    return;
  }

  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const frame = new Float32Array(analyser.fftSize);
  const recorder = new MediaRecorder(stream);
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

  const t0 = performance.now();
  let heard = false;
  let lastVoice = 0;
  let floor = Infinity;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(meter);
    if (recorder.state !== 'inactive') recorder.stop();
  };

  const meter = setInterval(() => {
    analyser.getFloatTimeDomainData(frame);
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    floor = Math.min(floor * 1.002, rms); // slow-rising noise floor
    const threshold = Math.max(VAD_MIN_RMS, floor * VAD_FLOOR_X);
    const now = performance.now();
    if (rms > threshold) { heard = true; lastVoice = now; }
    $('mic').style.setProperty('--lvl', Math.min(1, rms / (threshold * 3)).toFixed(2));
    if ((heard && now - lastVoice > VAD_SILENCE_MS) || (!heard && now - t0 > VAD_NO_SPEECH_MS) || now - t0 > VAD_MAX_MS) stop();
  }, 50);

  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    const stoppedAt = performance.now();
    setListening(false);
    if (!heard) {
      setNote('didn’t catch that — tap the mic and try again', 'err');
      finishUtterance('', '');
      return;
    }
    $('mic').classList.add('busy');
    setNote('transcribing on this device…', 'live');
    try {
      const decoder = new AudioContext({ sampleRate: 16000 }); // decode + resample in one step
      const audio = await decoder.decodeAudioData(await new Blob(chunks, { type: recorder.mimeType }).arrayBuffer());
      decoder.close();
      const res = await chrome.runtime.sendMessage({ type: 'ASR', pcm: pcmToBase64(audio.getChannelData(0)) });
      if (!res || !res.ok) throw new Error((res && res.error) || 'voice model did not respond');
      const done = performance.now();
      const since = done - (lastVoice || stoppedAt);
      finishUtterance(res.text,
        `voice · text ${fmtVoiceMs(since)} after you stopped (model ${fmtVoiceMs(res.ms)}) · on-device`);
    } catch (e) {
      setNote(`voice failed: ${e.message}`, 'err');
      finishUtterance('', '');
    }
  };

  voice.active = { stop };
  setListening(true);
  setNote('listening… pause when you’re done', 'live');
  recorder.start();
}

async function voiceStart() {
  if (!voice.engine) return;
  if (!(await micGranted())) { askForMic(); return; }
  const box = $('task');
  voice.base = box.value.trim() ? `${box.value.trimEnd()} ` : '';
  if (voice.engine === 'builtin') startBuiltin();
  else startLocal();
}

function voiceStop() {
  if (voice.active) voice.active.stop(); // each engine finishes through finishUtterance()
}

$('mic').onclick = () => (voice.active ? voiceStop() : voiceStart());

// While listening, Esc and Enter end the utterance instead of closing the popup or
// running a half-heard task. Capture phase, so this wins over the Run shortcut.
document.addEventListener('keydown', (e) => {
  if (!voice.active || (e.key !== 'Escape' && e.key !== 'Enter')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  voiceStop();
}, true);

voiceSetup();
setInterval(updateStatus, 300);
load();
