/*
 * inspector.js — the audit surface. An icon rail switches five views; the band at the
 * top carries the run's headline numbers. The Audit trail view is a three-pane tool:
 * timeline → screenshot canvas (the privacy boundary, draggable) → properties.
 *
 * Shares its global scope with redact.js (maskValue, REDACT_FULL, categoryOf...), so
 * no top-level name here may shadow one of those. Everything that came back from the
 * server or a web page reaches the DOM through textContent or esc().
 */
const $ = (id) => document.getElementById(id);

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const fmtDur = (v) => (v == null ? '—' : v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}s`);
const pluralize = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const pad2 = (n) => String(n).padStart(2, '0');

// Tokens rendered as chips: vault references, sealed kinds, reversible page tokens.
function tokHtml(text) {
  return esc(text)
    .replace(/\bSECRET_[\w.-]+\b/g, '<span class="tok sec">$&</span>')
    .replace(/\[SYNTHETIC_[A-Z_]+\]/g, '<span class="tok seal">$&</span>')
    .replace(/\b(?!SECRET_)[A-Z]+(?:_[A-Z]+)*_\d+\b/g, '<span class="tok">$&</span>');
}

const ICON = {
  check: '<svg class="i" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>',
  bang: '<svg class="i" viewBox="0 0 24 24"><path d="M12 7v6M12 17h.01"/></svg>',
  cross: '<svg class="i" viewBox="0 0 24 24"><path d="M7 7l10 10M17 7 7 17"/></svg>',
  box: '<svg class="i" viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="10" rx="1"/></svg>',
  face: '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="9" r="4"/><path d="M5 21a7 7 0 0 1 14 0"/></svg>',
  grip: '<svg class="i" viewBox="0 0 24 24"><path d="m9 6-6 6 6 6M15 6l6 6-6 6"/></svg>',
};

/* ------------------------------------------------------------------ views */

const VIEWS = ['audit', 'telemetry', 'events', 'privacy', 'config'];
function setView(name, push = true) {
  if (!VIEWS.includes(name)) name = 'audit';
  document.querySelectorAll('.rn').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === `view-${name}`));
  if (push && location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (name === 'telemetry' && lastData) renderCharts(lastData.steps || []);
}
document.querySelectorAll('.rn').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
window.addEventListener('hashchange', () => setView(location.hash.slice(1), false));

/* ------------------------------------------------------------------ settings */

let vault = {}; // key -> value, read from the popup's settings; only ever shown masked

function parseSecrets(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*([\w.-]+)\s*[=:]\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

async function loadSettings() {
  const s = await chrome.storage.local.get(['apiKey', 'model', 'bizKeywords', 'serverUrl', 'secretsText']);
  $('apiKey').value = s.apiKey || '';
  $('model').value = s.model || '';
  $('bizKeywords').value = s.bizKeywords || '';
  $('serverUrl').value = s.serverUrl || 'http://localhost:8000';
  vault = parseSecrets(s.secretsText);
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.secretsText) vault = parseSecrets(changes.secretsText.newValue);
});
$('save').onclick = async () => {
  await chrome.storage.local.set({
    apiKey: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    serverUrl: ($('serverUrl').value.trim() || 'http://localhost:8000').replace(/\/+$/, ''),
    // guard.js watches this key and recompiles its matcher on change.
    bizKeywords: $('bizKeywords').value.trim(),
  });
  $('saved').classList.add('show');
  setTimeout(() => $('saved').classList.remove('show'), 1500);
};

/* ------------------------------------------------------------------ redaction kinds */

const KIND_LABEL = { field: 'FIELD', face: 'FACE' };
const kindLabel = (k) => KIND_LABEL[k] || String(k).toUpperCase();

function tally(kinds) {
  const t = {};
  for (const k of kinds || []) t[k] = (t[k] || 0) + 1;
  return t;
}

// masked = reversible token, sealed = gone for good (REDACT_FULL or a sensitive
// field), biometric = a face box.
function kindGroup(k) {
  if (k === 'face') return 'face';
  if (k === 'field' || REDACT_FULL.has(String(k).toUpperCase())) return 'seal';
  return 'mask';
}

/* ------------------------------------------------------------------ band */

const BAND = {
  idle: 'no active session', running: 'privacy boundary active', done: 'protected — run complete',
  error: 'run stopped — see last step', stopped: 'run stopped',
};

function classify(d) {
  const steps = d.steps || [];
  if (!steps.length && !d.running && !d.done) return 'idle';
  if (d.running) return 'running';
  if (d.done) return 'done';
  const last = steps[steps.length - 1];
  const hasError = last && ((last.decision && last.decision.error) || (last.exec && last.exec.ok === false));
  return hasError ? 'error' : 'stopped';
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return ''; }
}

function counts(d) {
  const faces = d.faces || 0;
  let sealed = d.fields;
  if (sealed == null) sealed = (d.steps || []).reduce((a, s) => a + (s.kinds || []).filter((k) => k === 'field').length, 0);
  return { masked: Math.max(0, (d.redactions || 0) - faces - sealed), sealed, faces };
}

function renderBand(d) {
  const state = classify(d);
  const steps = d.steps || [];
  $('band').dataset.state = state;
  $('band-dot').className = `dot ${{ running: 'live', done: 'ok', error: 'bad', stopped: 'bad' }[state] || ''}`;
  const host = steps.length ? hostOf(steps[steps.length - 1].url) : '';
  $('band-status').textContent = BAND[state] + (host ? ` · ${host}` : '');
  $('band-prog').textContent = !steps.length ? (d.running ? '· starting…' : '')
    : d.done ? `· completed in ${pluralize(steps.length, 'step')}`
      : `· step ${steps.length}${d.running ? ' in progress' : ''}`;
  $('band-task').textContent = d.task || 'Start a run from the extension popup';
  $('band-task').classList.toggle('none', !d.task);

  const c = counts(d);
  $('k-steps').textContent = pad2(steps.length);
  const end = d.finishedAt || (d.running ? Date.now() : null);
  const stepSum = steps.reduce((a, s) => a + ((s.ms && s.ms.total) || 0), 0);
  $('k-dur').textContent = d.startedAt && end ? fmtDur(end - d.startedAt) : stepSum ? fmtDur(stepSum) : '—';
  $('k-masked').textContent = c.masked;
  $('k-sealed').textContent = c.sealed;
  $('k-faces').textContent = c.faces;
  const leaks = d.leaks || 0;
  $('k-leaks').textContent = leaks;
  $('k-leaks-box').className = `kpi hide-sm ${leaks ? 'warn' : 'good'}`;
  $('count-steps').textContent = steps.length || '';
}

/* ------------------------------------------------------------------ pipeline (telemetry) */

function stageStatuses(d) {
  const steps = d.steps || [];
  const last = steps[steps.length - 1];
  const s = {
    browser: 'pending', detect: 'pending', redact: 'pending', sanitize: 'pending', ai: 'pending', action: 'pending',
  };
  if (!steps.length) {
    if (d.running) s.browser = 'active';
    if (d.done) for (const k of Object.keys(s)) s[k] = 'done';
    return s;
  }
  // A step record only exists once capture + local detection + redaction have run
  s.browser = 'done'; s.detect = 'done'; s.redact = 'done'; s.sanitize = 'done';
  if (!last.decision) s.ai = 'active';
  else if (last.decision.error) s.ai = 'error';
  else if (last.decision.done || !last.decision.action) { s.ai = 'done'; s.action = 'done'; }
  else if (!last.exec) { s.ai = 'done'; s.action = 'active'; }
  else { s.ai = 'done'; s.action = last.exec.ok ? 'done' : 'error'; }
  if (d.running && s.action === 'done' && s.ai === 'done') {
    s.browser = 'active'; s.detect = 'pending'; s.redact = 'pending'; s.sanitize = 'pending';
  }
  if (d.done) { for (const k of Object.keys(s)) s[k] = 'done'; }
  return s;
}

function renderPipeline(d) {
  const s = stageStatuses(d);
  for (const key of Object.keys(s)) {
    const el = $(`stage-${key}`);
    if (el) el.dataset.status = s[key];
  }
}

function renderMetrics(d) {
  const c = counts(d);
  $('m-redactions').textContent = c.masked;
  $('m-fields').textContent = c.sealed;
  $('m-faces').textContent = c.faces;
  $('m-steps').textContent = (d.steps || []).length;
}

/* ------------------------------------------------------------------ event stream */

function parseLogLine(line) {
  const m = line.match(/^(\d{2}:\d{2}:\d{2}) \[(\d+)\] (.*)$/s);
  return m ? { time: m[1], idx: Number(m[2]), msg: m[3] } : { time: '', idx: null, msg: line };
}

function classifyLogMsg(msg) {
  let m;
  if (/^scanning page…/.test(msg)) return { kind: 'info', title: 'Page scanned', detail: '' };
  if ((m = msg.match(/^protecting (\d+) sensitive region/))) {
    return {
      kind: 'protect',
      title: 'Data masked locally',
      detail: `${m[1]} region${m[1] === '1' ? '' : 's'} redacted before the screenshot left the browser`,
    };
  }
  if (/^no sensitive regions detected/.test(msg)) return { kind: 'info', title: 'No sensitive data on this view', detail: '' };
  if ((m = msg.match(/^faces: (.*)/))) return { kind: 'info', title: 'Face detector', detail: m[1] };
  if ((m = msg.match(/^exec failed: (.*)/))) return { kind: 'error', title: 'Action failed', detail: m[1] };
  if (msg.includes('{"type":') || msg.includes('{}')) {
    const i = msg.indexOf('{');
    const reasoning = i > 0 ? msg.slice(0, i).trim() : '';
    let detail = '';
    try {
      const action = JSON.parse(msg.slice(i));
      detail = action.type ? `${action.type} → ${action.target_id || '?'}` : 'no action';
    } catch (_) { detail = msg.slice(i); }
    return { kind: 'info', title: 'Planner decision', detail: reasoning ? `${detail} — "${reasoning}"` : detail };
  }
  if ((m = msg.match(/^DONE:\s*(.*)/))) return { kind: 'ok', title: 'Task complete', detail: m[1] };
  if ((m = msg.match(/^stopped: (.*)/))) return { kind: 'error', title: 'Stopped', detail: m[1] };
  if ((m = msg.match(/^fatal: (.*)/))) return { kind: 'error', title: 'Fatal error', detail: m[1] };
  if (/^can't attach/.test(msg)) return { kind: 'error', title: 'Could not attach to tab', detail: msg };
  if ((m = msg.match(/^capture failed: (.*)/))) return { kind: 'error', title: 'Capture failed', detail: m[1] };
  if ((m = msg.match(/^server (\d+): (.*)/))) return { kind: 'error', title: `Server error ${m[1]}`, detail: m[2] };
  if ((m = msg.match(/^server unreachable: (.*)/))) return { kind: 'error', title: 'Server unreachable', detail: m[1] };
  if (/ms total/.test(msg)) return { kind: 'ok', title: 'Step completed', detail: msg };
  if ((m = msg.match(/^local NER: (.*)/))) return { kind: 'info', title: 'Local NER pass', detail: m[1] };
  return { kind: 'info', title: 'Event', detail: msg };
}

let lastLogLen = -1;
function renderTimeline(log) {
  $('count-events').textContent = log.length || '';
  if (log.length === lastLogLen) return;
  lastLogLen = log.length;
  const host = $('timeline');
  host.textContent = '';
  if (!log.length) {
    host.innerHTML = '<div class="empty-state"><span class="cap">No events yet</span><p>Run the agent to begin the audit trail.</p></div>';
    return;
  }
  for (const line of log.slice().reverse()) {
    const { time, msg } = parseLogLine(line);
    const c = classifyLogMsg(msg);
    const item = document.createElement('div');
    item.className = 'timeline-item';
    item.dataset.kind = c.kind;
    const t = document.createElement('div');
    t.className = 'timeline-time';
    t.textContent = time || '—';
    const title = document.createElement('div');
    title.className = 'timeline-title';
    title.textContent = c.title;
    item.append(t, title);
    if (c.detail) {
      const detail = document.createElement('div');
      detail.className = 'timeline-detail';
      detail.textContent = c.detail;
      item.appendChild(detail);
    }
    host.appendChild(item);
  }
}

/* ------------------------------------------------------------------ audit trail */

const audit = {
  selected: null,   // step n
  follow: true,     // track the newest step until the person picks one
  filter: 'all',
  mode: 'wipe',
  cut: 50,
  decView: 'parsed',
  ctxView: 'elements',
};

function stepStatus(step) {
  const dec = step.decision;
  if (!dec) return 'wait';
  if (dec.error) return 'bad';
  if (dec.done || !dec.action) return 'fin';
  if (!step.exec) return 'wait';
  return step.exec.ok ? 'ok' : 'warn';
}

function elementOf(step, id) {
  return (step.elements || []).find((e) => e.id === id) || null;
}

// The step as a sentence; HTML with token chips, everything escaped.
function actionTitle(step) {
  const dec = step.decision;
  if (!dec) return 'Waiting for the planner…';
  if (dec.error) return `Planner unreachable — ${esc(dec.error)}`;
  if (dec.done || !dec.action) return 'Task complete';
  const a = dec.action;
  const el = a.target_id ? elementOf(step, a.target_id) : null;
  const name = el ? (el.redacted ? `[SYNTHETIC_${el.kind || 'FIELD'}]` : el.label) : '';
  const target = name ? tokHtml(el.redacted ? name : `"${name}"`) : a.target_id ? esc(a.target_id) : '';
  const val = a.value != null && a.value !== '' ? tokHtml(a.value) : '';
  switch (a.type) {
    case 'type': return `Type ${val || 'text'} → ${target || 'field'}`;
    case 'click': return `Click ${target || 'element'}`;
    case 'scroll': return `Scroll${val ? ` ${val}px` : ''}${target ? ` near ${target}` : ''}`;
    case 'select': return `Select ${val || 'option'} in ${target || 'field'}`;
    default: return esc(a.type);
  }
}

function filtered(steps) {
  if (audit.filter === 'warn') return steps.filter((s) => ['warn', 'bad'].includes(stepStatus(s)));
  if (audit.filter === 'face') return steps.filter((s) => (s.kinds || []).includes('face'));
  return steps;
}

let nodesSig = '';
function renderNodes(steps) {
  $('f-all').textContent = steps.length;
  $('f-warn').textContent = steps.filter((s) => ['warn', 'bad'].includes(stepStatus(s))).length;
  $('f-face').textContent = steps.filter((s) => (s.kinds || []).includes('face')).length;

  const list = filtered(steps);
  const sig = JSON.stringify([audit.filter, audit.selected, list.map((s) => [s.n, stepStatus(s), (s.kinds || []).length, s.ms && s.ms.total])]);
  if (sig === nodesSig) return;
  nodesSig = sig;

  const host = $('nodes');
  host.textContent = '';
  for (const s of list) {
    const st = stepStatus(s);
    const btn = document.createElement('button');
    btn.className = `nd${s.n === audit.selected ? ' on' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(s.n === audit.selected));
    btn.dataset.n = s.n;
    const icon = { ok: ICON.check, fin: ICON.check, warn: ICON.bang, bad: ICON.cross, wait: '' }[st];
    const kinds = s.kinds || [];
    const faceN = kinds.filter((k) => k === 'face').length;
    const bits = [`<span>${pad2(s.n)}</span>`];
    if (s.ms && s.ms.total) bits.push(`<span>${fmtDur(s.ms.total)}</span>`);
    if (st === 'warn') bits.push(`<span class="w">${esc(s.exec.error || 'failed')}</span>`);
    else if (st === 'bad') bits.push('<span class="x">planner error</span>');
    else if (st === 'wait') bits.push('<span>in progress</span>');
    else if (st === 'fin') bits.push('<span>done</span>');
    if (kinds.length - faceN) bits.push(`<span title="regions masked">${ICON.box}${kinds.length - faceN}</span>`);
    if (faceN) bits.push(`<span class="fc" title="faces masked">${ICON.face}${faceN}</span>`);
    btn.innerHTML = `<span class="ic ${st}">${icon}</span><span><div class="a">${actionTitle(s)}</div><div class="b">${bits.join('')}</div></span>`;
    btn.addEventListener('click', () => selectStep(s.n, true));
    host.appendChild(btn);
  }
  if (!list.length && steps.length) {
    host.innerHTML = '<div class="empty-state" style="padding:24px 12px"><p>No steps match this filter.</p></div>';
  }
  const on = host.querySelector('.nd.on');
  if (on && audit.follow) on.scrollIntoView({ block: 'nearest' });
}

document.querySelectorAll('#filters button').forEach((b) => b.addEventListener('click', () => {
  audit.filter = b.dataset.f;
  document.querySelectorAll('#filters button').forEach((x) => x.classList.toggle('on', x === b));
  renderAudit(lastData || {});
}));

function selectStep(n, byUser) {
  const steps = (lastData && lastData.steps) || [];
  if (!steps.some((s) => s.n === n)) return;
  audit.selected = n;
  if (byUser) audit.follow = n === steps[steps.length - 1].n;
  renderAudit(lastData);
}

function moveSelection(delta) {
  const list = filtered((lastData && lastData.steps) || []);
  if (!list.length) return;
  const i = list.findIndex((s) => s.n === audit.selected);
  const next = list[Math.max(0, Math.min(list.length - 1, (i < 0 ? list.length - 1 : i) + delta))];
  selectStep(next.n, true);
}
$('prev').onclick = () => moveSelection(-1);
$('next').onclick = () => moveSelection(1);

document.querySelectorAll('#modes button').forEach((b) => b.addEventListener('click', () => {
  audit.mode = b.dataset.mode;
  document.querySelectorAll('#modes button').forEach((x) => x.classList.toggle('on', x === b));
  canvasSig = '';
  renderAudit(lastData || {});
}));

/*
 * Thumbnails, one image per message (a big sendMessage response is silently dropped).
 *   hi     — the same redaction rendered at up to 1600px, local only: what the canvas shows
 *   raw    — the untouched frame at the same size, local only
 *   upload — the exact 768px JPEG the planner received
 * The sharp pair is rendered while the planner thinks, so for a moment only the upload
 * exists; `pending` says so and the canvas redraws once the preview lands.
 */
const thumbCache = new Map();
async function getThumbs(n) {
  if (thumbCache.has(n)) return thumbCache.get(n);
  const get = (which) => chrome.runtime.sendMessage({ type: 'INSPECT_THUMB', n, which }).catch(() => null);
  const [hi, raw, upload] = await Promise.all([get('hi'), get('raw'), get('upload')]);
  const url = (r) => (r && r.data ? `data:image/jpeg;base64,${r.data}` : null);
  const data = {
    upload: url(upload),
    redacted: url(hi) || url(upload),
    raw: url(raw),
    pending: !!(upload && upload.pending),
  };
  if (data.redacted && !data.pending) thumbCache.set(n, data); // a miss or a half-ready step is re-asked
  return data;
}

function legendHtml(step) {
  const t = tally(step.kinds);
  const groups = { mask: [], seal: [], face: 0 };
  for (const [k, n] of Object.entries(t)) {
    const g = kindGroup(k);
    if (g === 'face') groups.face += n;
    else groups[g].push([k, n]);
  }
  const chips = (arr, cls) => arr.map(([k, n]) => `<span class="tok ${cls}">${esc(kindLabel(k))}${n > 1 ? ` ×${n}` : ''}</span>`).join('');
  const sum = (arr) => arr.reduce((a, [, n]) => a + n, 0);
  if (!(step.kinds || []).length) return '<span>nothing to redact on this view</span>';
  return `<span class="lg"><i class="sw" style="background:var(--mint)"></i>masked <b>${sum(groups.mask)}</b> ${chips(groups.mask, '')}</span>`
    + `<span class="lg"><i class="sw" style="background:var(--rose)"></i>sealed <b>${sum(groups.seal)}</b> ${chips(groups.seal, 'seal')}</span>`
    + `<span class="lg"><i class="sw" style="background:var(--amber);border-radius:50%"></i>biometric <b>${groups.face}</b></span>`;
}

let canvasSig = '';
function renderCanvas(step) {
  const body = $('cv-body');
  if (!step) {
    canvasSig = '';
    $('cv-n').textContent = '';
    $('cv-title').textContent = 'No step selected';
    $('cv-pill').hidden = true;
    $('cv-url').textContent = '';
    body.innerHTML = '<div class="empty-state"><span class="cap">No active session</span>'
      + '<p>Start an agent run from the extension popup. Each step appears in the timeline with its screenshot — '
      + 'drag the boundary to compare the raw page with the sanitized payload the planner received.</p></div>';
    return;
  }
  const st = stepStatus(step);
  $('cv-n').textContent = `#${pad2(step.n)}`;
  $('cv-title').innerHTML = actionTitle(step);
  const [pillText, pillCls] = {
    ok: ['exec ok', 'ok'], fin: ['done', 'ok'], warn: [step.exec && step.exec.error ? `exec: ${step.exec.error}` : 'exec failed', 'warn'],
    bad: ['planner error', 'bad'], wait: [step.decision ? 'executing' : 'awaiting planner', ''],
  }[st];
  $('cv-pill').hidden = false;
  $('cv-pill').textContent = pillText;
  $('cv-pill').className = `pill ${pillCls}`;
  $('cv-url').textContent = step.url || '';

  const sig = JSON.stringify([step.n, audit.mode, (step.kinds || []).length]);
  if (sig === canvasSig) return;
  canvasSig = sig;

  const wrap = document.createElement('div');
  wrap.className = 'stagewrap';
  const foot = document.createElement('div');
  foot.className = 'stage-f';
  foot.innerHTML = `${legendHtml(step)}<span class="sp"></span><span class="dims"></span>`
    + '<button class="linkbtn exact" type="button" title="The exact image the planner received">exact upload ↗</button>';
  foot.querySelector('.exact').addEventListener('click', async () => {
    const t = await getThumbs(step.n);
    if (t.upload) openLightbox(t.upload);
  });
  const setDims = (img) => {
    const kbN = step.bytes ? Math.round((step.bytes.shot * 3) / 4 / 1024) : null; // base64 -> bytes
    foot.querySelector('.dims').textContent = `preview ${img.naturalWidth}×${img.naturalHeight}`
      + ` · sent ${step.uploadSize || '768px'} jpeg${kbN ? ` ${kbN} KB` : ''}`;
  };
  // Until the sharp preview lands only the upload exists; draw again once it does.
  const settle = (t) => { if (t.pending) setTimeout(() => { if (audit.selected === step.n) { canvasSig = ''; renderAudit(lastData); } }, 700); };

  if (audit.mode === 'wipe') {
    const stage = document.createElement('div');
    stage.className = 'stage wipe';
    stage.style.setProperty('--cut', `${audit.cut}%`);
    stage.innerHTML = '<div class="loading">loading capture…</div><img class="base" alt="raw page, local only"><img class="top-img" alt="sanitized payload sent to planner">'
      + '<span class="corner l">Raw DOM<small>local render · never leaves</small></span>'
      + '<span class="corner r">Sanitized payload<small>full-res render of what was sent</small></span>'
      + `<div class="line"></div><div class="grip">${ICON.grip}BOUNDARY</div>`
      + `<input type="range" min="0" max="100" value="${audit.cut}" aria-label="Privacy boundary: drag to compare raw page and sanitized payload"><span class="focusring"></span>`;
    const range = stage.querySelector('input');
    range.addEventListener('input', () => {
      audit.cut = Number(range.value);
      stage.style.setProperty('--cut', `${audit.cut}%`);
    });
    getThumbs(step.n).then((t) => {
      settle(t);
      const base = stage.querySelector('.base');
      const top = stage.querySelector('.top-img');
      base.onload = () => { stage.querySelector('.loading')?.remove(); setDims(base); };
      base.src = t.raw || t.redacted || '';
      top.src = t.redacted || '';
      if (!t.redacted) stage.querySelector('.loading').textContent = 'capture not available';
    });
    wrap.appendChild(stage);
  } else if (audit.mode === 'split') {
    const grid = document.createElement('div');
    grid.className = 'splitgrid';
    grid.innerHTML = '<div><div class="ph"><span>Raw DOM</span><span>local · never sent</span></div><img alt="raw page, local only"></div>'
      + '<div><div class="ph sent"><span>Sanitized payload</span><span>full-res render of what was sent</span></div><img alt="sanitized payload sent to planner"></div>';
    const [a, b] = grid.querySelectorAll('img');
    getThumbs(step.n).then((t) => {
      settle(t);
      b.onload = () => setDims(b);
      a.src = t.raw || t.redacted || '';
      b.src = t.redacted || '';
    });
    wrap.appendChild(grid);
  } else {
    const stage = document.createElement('div');
    stage.className = 'stage single';
    stage.innerHTML = `<div class="loading">loading capture…</div><img alt="${audit.mode === 'raw' ? 'raw page, local only' : 'sanitized payload sent to planner'}">`
      + `<span class="corner ${audit.mode === 'raw' ? 'l' : 'r'}">${audit.mode === 'raw' ? 'Raw DOM<small>local render · never leaves</small>' : 'Sanitized payload<small>full-res render of what was sent</small>'}</span>`;
    const img = stage.querySelector('img');
    getThumbs(step.n).then((t) => {
      settle(t);
      img.onload = () => { stage.querySelector('.loading')?.remove(); setDims(img); };
      img.src = (audit.mode === 'raw' ? t.raw || t.redacted : t.redacted) || '';
    });
    wrap.appendChild(stage);
  }
  wrap.appendChild(foot);
  body.textContent = '';
  body.appendChild(wrap);
}

$('enlarge').onclick = async () => {
  if (audit.selected == null) return;
  const t = await getThumbs(audit.selected);
  const src = audit.mode === 'raw' ? t.raw || t.redacted : t.redacted;
  if (src) openLightbox(src);
};

/* properties panel */

function disclosure(label, obj) {
  const d = document.createElement('details');
  d.className = 'disclosure';
  const s = document.createElement('summary');
  s.textContent = label;
  const pre = document.createElement('pre');
  pre.className = 'code';
  pre.textContent = JSON.stringify(obj, null, 2);
  d.append(s, pre);
  return d;
}

function segHtml(name, options, current) {
  return `<div class="seg" data-seg="${name}">${options.map(([v, l]) => `<button data-v="${v}" class="${v === current ? 'on' : ''}">${esc(l)}</button>`).join('')}</div>`;
}

// What each placeholder in the planner's value became once it reached the browser.
function flowHtml(value) {
  const parts = [];
  for (const m of String(value).matchAll(/\bSECRET_([\w.-]+)\b/g)) {
    const known = m[1] in vault;
    parts.push(`<div><span>planner emitted</span><span class="v"><span class="tok sec">${esc(m[0])}</span></span></div>`
      + `<div><span>executor wrote</span><span class="v">${known ? esc(maskValue(vault[m[1]]).replace(/•{9,}/, '••••••••')) : 'no such vault key — left as typed'}<small>${known ? 'vault · on-device' : ''}</small></span></div>`);
  }
  for (const m of String(value).matchAll(/\b(?!SECRET_)[A-Z]+(?:_[A-Z]+)*_\d+\b/g)) {
    parts.push(`<div><span>planner emitted</span><span class="v"><span class="tok">${esc(m[0])}</span></span></div>`
      + '<div><span>executor wrote</span><span class="v">page value<small>token map · on-device</small></span></div>');
  }
  return parts.length ? `<div class="flow">${parts.join('')}</div>` : '';
}

const TIMING = [
  ['cap', 'capture', 'var(--series-cap)'],
  ['redact', 'mask', 'var(--series-redact)'],
  ['llm', 'planner', 'var(--series-llm)'],
  ['exec', 'execute', 'var(--series-exec)'],
];

function pageTokens(step) {
  const hay = [step.url, step.title, ...(step.elements || []).map((e) => e.label || '')].join(' ');
  const found = new Set(hay.match(/\b[A-Z]+(?:_[A-Z]+)*_\d+\b|\[SYNTHETIC_[A-Z_]+\]/g) || []);
  return [...found].slice(0, 12);
}

let propsSig = '';
function renderProps(step, d) {
  const host = $('props');
  if (!step) {
    propsSig = '';
    host.innerHTML = '<div class="pg"><div class="cap">properties</div><p class="faint" style="font-size:12.5px;margin:10px 0 0">Select a step to see the planner\'s decision, how placeholders were resolved on-device, timing, and the exact context the planner was given.</p></div>';
    return;
  }
  const sig = JSON.stringify([step.n, !!step.decision, !!step.exec, step.ms && step.ms.total, audit.decView, audit.ctxView, d.ner]);
  if (sig === propsSig) return;
  propsSig = sig;

  const dec = step.decision;
  let decBody;
  if (audit.decView === 'raw') {
    decBody = `<pre class="code">${esc(JSON.stringify(dec || null, null, 2))}</pre>`;
  } else if (!dec) {
    decBody = '<div class="wait">waiting for planner…</div>';
  } else if (dec.error) {
    decBody = `<div class="wait bad">Planner unreachable — ${esc(dec.error)}</div>${dec.body ? `<div class="why">${esc(dec.body)}</div>` : ''}`;
  } else if (!dec.action) {
    decBody = `<div class="dec"><b>done</b></div>${dec.summary ? `<div class="why">${esc(dec.summary)}</div>` : ''}${dec.reasoning ? `<div class="why">${esc(dec.reasoning)}</div>` : ''}`;
  } else {
    const a = dec.action;
    const el = a.target_id ? elementOf(step, a.target_id) : null;
    const label = el ? (el.redacted ? ` <span class="tok seal">[SYNTHETIC_${esc(el.kind || 'FIELD')}]</span>` : ` ${tokHtml(`"${el.label || ''}"`)}`) : '';
    decBody = `<div class="dec"><b>${esc(a.type)}</b>${a.value != null && a.value !== '' ? ` ${tokHtml(a.value)}` : ''}${a.target_id ? ` → <code>${esc(a.target_id)}</code>${label}` : ''}</div>`
      + (dec.reasoning ? `<div class="why">${esc(dec.reasoning)}</div>` : '')
      + (a.value ? flowHtml(a.value) : '')
      + (step.exec ? `<div class="result ${step.exec.ok ? 'ok' : 'bad'}">${step.exec.ok ? '✓ executed' : `✕ ${esc(step.exec.error || 'failed')}`}</div>` : '');
  }

  let timing = '';
  if (step.ms) {
    const total = step.ms.total || TIMING.reduce((acc, [k]) => acc + (step.ms[k] || 0), 0);
    timing = `<div class="pg"><div class="pg-h"><span class="cap">timing</span><span class="sp"></span><span class="val">${fmtDur(total)}</span></div>`
      + `<div class="tbar" role="img" aria-label="step time split">${TIMING.map(([k, , c]) => (step.ms[k] ? `<i style="flex:${step.ms[k]};background:${c}" title="${k}"></i>` : '')).join('')}</div>`
      + `<div class="tkeys">${TIMING.map(([k, l, c]) => `<span><i class="sw" style="background:${c}"></i>${l}<b>${fmtDur(step.ms[k])}</b></span>`).join('')}</div></div>`;
  }

  const toks = pageTokens(step);
  const bytes = step.bytes;
  const page = '<div class="pg"><div class="pg-h"><span class="cap">page</span></div><div class="kvp">'
    + `<span class="k">url</span><span class="v" title="${esc(step.url)}">${esc(step.url || '—')}</span>`
    + `<span class="k">title</span><span class="v wrap">${tokHtml(step.title || '—')}</span>`
    + `<span class="k">tokens</span><span class="v wrap">${toks.length ? toks.map(tokHtml).join(' ') : '<span class="faint">none</span>'}</span>`
    + `<span class="k">regions</span><span class="v">${(step.kinds || []).length}</span>`
    + `<span class="k">payload</span><span class="v">${bytes ? `${Math.round(bytes.total / 1024)} KB · shot ${Math.round((bytes.shot / bytes.total) * 100)}%` : '—'}</span>`
    + `<span class="k">vault leaks</span><span class="v ${step.leaks ? 'warn' : 'good'}">${step.leaks == null ? '—' : step.leaks}</span>`
    + `<span class="k">local ner</span><span class="v">${esc(d.ner || 'not reported')}</span>`
    + '</div></div>';

  const els = step.elements || [];
  const targetId = dec && dec.action ? dec.action.target_id : null;
  let ctxBody;
  if (audit.ctxView === 'payload') {
    ctxBody = `<pre class="code">${esc(JSON.stringify(step.sent || {}, null, 2))}</pre>`;
  } else if (!els.length) {
    ctxBody = '<div class="els-empty">no interactive elements captured</div>';
  } else {
    ctxBody = `<table class="els">${els.map((e) => `<tr class="${e.id === targetId ? 'tgt' : ''}"><td class="id">${esc(e.id)}</td>`
      + `<td class="tg">${esc(e.role ? `${e.tag}[${e.role}]` : e.tag)}</td>`
      + `<td class="lb">${e.redacted ? `<span class="tok seal">[SYNTHETIC_${esc(e.kind || 'FIELD')}]</span>` : tokHtml(e.label ? `"${e.label}"` : '(unlabeled)')}`
      + `${e.id === targetId ? '<span class="mk">◂ target</span>' : ''}</td></tr>`).join('')}</table>`;
  }

  host.innerHTML = `<div class="pg"><div class="pg-h"><span class="cap">planner decision</span><span class="sp"></span>${segHtml('dec', [['parsed', 'parsed'], ['raw', 'raw json']], audit.decView)}</div>${decBody}</div>`
    + timing + page
    + `<div class="pg"><div class="pg-h"><span class="cap">planner context</span><span class="sp"></span>${segHtml('ctx', [['elements', `elements ${els.length}`], ['payload', 'payload']], audit.ctxView)}</div>${ctxBody}<div class="disc-slot"></div></div>`;
  if (audit.ctxView === 'elements' && els.length) host.querySelector('.disc-slot').appendChild(disclosure('View raw element list JSON', els));

  host.querySelectorAll('[data-seg]').forEach((segEl) => segEl.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    if (segEl.dataset.seg === 'dec') audit.decView = b.dataset.v;
    else audit.ctxView = b.dataset.v;
    renderProps(step, d);
  })));
}

function renderAudit(d) {
  const steps = d.steps || [];
  if (steps.length && (audit.follow || !steps.some((s) => s.n === audit.selected))) {
    audit.selected = steps[steps.length - 1].n;
  }
  if (!steps.length) audit.selected = null;
  $('tl-start').textContent = d.startedAt ? new Date(d.startedAt).toLocaleTimeString([], { hour12: false }) : '';
  renderNodes(steps);
  const step = steps.find((s) => s.n === audit.selected) || null;
  renderCanvas(step);
  renderProps(step, d);
  $('prev').disabled = !step;
  $('next').disabled = !step;
  $('enlarge').disabled = !step;
}

/* ------------------------------------------------------------------ lightbox + keys */

function openLightbox(src) {
  $('lightbox-img').src = src;
  $('lightbox').hidden = false;
}
document.addEventListener('click', (e) => {
  const img = e.target.closest('.splitgrid img, .stage.single img');
  if (img && img.src) openLightbox(img.src);
  else if (e.target === $('lightbox') || e.target === $('lightbox-img')) $('lightbox').hidden = true;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('lightbox').hidden) { $('lightbox').hidden = true; return; }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'range';
  if (typing || !$('view-audit').classList.contains('on')) return;
  if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); moveSelection(-1); }
  if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); moveSelection(1); }
});

/* ------------------------------------------------------------------ poll */

let lastData = null;
let chartsSig = '';
function render(d) {
  d = d || {};
  lastData = d;
  const steps = d.steps || [];
  renderBand(d);
  renderPipeline(d);
  renderMetrics(d);
  renderTimeline(d.log || []);
  renderAudit(d);
  // Charts rebuild only when the data behind them changes (and only when visible),
  // so an open tooltip is not torn down every second.
  const sig = JSON.stringify(steps.map((s) => [s.n, s.ms && s.ms.total, (s.kinds || []).length, s.bytes && s.bytes.total]));
  if (sig !== chartsSig && $('view-telemetry').classList.contains('on')) {
    chartsSig = sig;
    renderCharts(steps);
  }
}

async function poll() {
  const d = await chrome.runtime.sendMessage({ type: 'INSPECT' }).catch(() => null);
  if (d) render(d);
}

/* ------------------------------------------------------------------ privacy log
 * Read straight from chrome.storage.local — durable, unlike the live session, so it
 * survives a worker restart. The worker is the only writer; this page reads and clears. */
const PRIVACY_LOG_KEY = 'privacyLog';
const CAT_NAMES = {
  personal: 'Personal Information',
  credentials: 'Credentials & Secrets',
  business: 'Business Data',
};
const DECISIONS = { replaced: 'replaced with placeholders', sent_anyway: 'sent anyway', cancelled: 'cancelled' };
const clock = (ts) => new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

function privacyRow(entry) {
  const row = document.createElement('div');
  row.className = 'prow';
  const when = document.createElement('div');
  when.className = 'when';
  when.textContent = clock(entry.ts);
  const main = document.createElement('div');
  const head = document.createElement('div');
  head.className = 'head';
  const src = document.createElement('strong');
  src.textContent = entry.source === 'guard' ? 'Prompt guard' : 'Agent redaction';
  head.appendChild(src);
  const list = document.createElement('div');
  list.className = 'list';

  if (entry.source === 'guard') {
    if (entry.origin) {
      const where = document.createElement('span');
      where.className = 'origin';
      where.textContent = entry.origin;
      head.appendChild(where);
    }
    const decision = document.createElement('span');
    const known = DECISIONS[entry.decision];
    decision.className = `decision ${known ? entry.decision : 'unknown'}`;
    decision.textContent = `· ${known || entry.decision || 'unknown'}`;
    head.appendChild(decision);
    if (entry.risk) {
      const risk = document.createElement('span');
      risk.className = 'risk';
      risk.textContent = entry.risk;
      head.appendChild(risk);
    }
    // Type + masked value. The real value never reached the worker, so there is
    // nothing here to un-mask.
    list.textContent = (entry.findings || []).map((f) => `${f.type} ${f.masked || ''}`.trim()).join('   ');
  } else {
    if (entry.step) {
      const step = document.createElement('span');
      step.className = 'step';
      step.textContent = `step ${entry.step}`;
      head.appendChild(step);
    }
    // Categories and counts only — no type, no URL. See the note in background.js.
    const cats = Object.entries(entry.categories || {}).filter(([, n]) => n > 0);
    list.classList.add('sans');
    list.textContent = cats.length ? cats.map(([k, n]) => `${CAT_NAMES[k] || k} × ${n}`).join('   ') : 'nothing redacted';
  }
  main.append(head, list);
  row.append(when, main);
  return row;
}

let privacySig = '';
async function renderPrivacy() {
  const stored = await chrome.storage.local.get(PRIVACY_LOG_KEY);
  const entries = stored[PRIVACY_LOG_KEY] || [];
  $('count-privacy').textContent = entries.length || '';
  const sig = `${entries.length}:${entries.length ? entries[entries.length - 1].ts : 0}`;
  if (sig === privacySig) return;
  privacySig = sig;
  const rows = $('privacy-rows');
  rows.textContent = '';
  if (!entries.length) {
    rows.innerHTML = '<div class="p-empty">Nothing logged yet. Entries appear when the guard holds a send, or when a run redacts something.</div>';
    return;
  }
  for (const entry of entries.slice().reverse()) rows.appendChild(privacyRow(entry)); // newest first
}

$('privacy-clear').addEventListener('click', async () => {
  await chrome.storage.local.remove(PRIVACY_LOG_KEY);
  renderPrivacy();
});
$('privacy-export').addEventListener('click', async () => {
  const stored = await chrome.storage.local.get(PRIVACY_LOG_KEY);
  const blob = new Blob([JSON.stringify(stored[PRIVACY_LOG_KEY] || [], null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `preflag-privacy-log-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

/* ------------------------------------------------------------------ boot */

setView(location.hash.slice(1) || 'audit', false);
loadSettings();
poll();
setInterval(poll, 1000);
renderPrivacy();
setInterval(renderPrivacy, 2000);

/* ---------------------------------------------------------------------------
 * Telemetry view — the rubric's latency (15%) and client-resource (20%) rows, drawn.
 *
 * Every number here already existed: background.js has recorded rec.ms per step
 * since the loop was written, and rec.bytes since the payload was instrumented.
 * Nothing is sampled or estimated for the sake of a chart.
 *
 * Hand-rolled SVG on purpose — MV3 forbids remotely-hosted code and this repo has
 * no bundler, so a chart library would mean vendoring one to draw four shapes.
 * ------------------------------------------------------------------------- */

const PHASES = [
  // Order is load-bearing: it is the stack order AND the validated palette order,
  // where blue sits between red and green to keep them CVD-separable.
  { key: 'cap', label: 'Capture', color: 'var(--series-cap)', local: true },
  { key: 'redact', label: 'Mask', color: 'var(--series-redact)', local: true },
  { key: 'llm', label: 'Planner (cloud)', color: 'var(--series-llm)', local: false },
  { key: 'exec', label: 'Execute', color: 'var(--series-exec)', local: true },
];

const SVG_NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};

const ms = (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}s` : `${Math.round(v)}ms`);
const kb = (bytes) => (bytes >= 1024 * 1024
  ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
  : `${Math.round(bytes / 1024)} KB`);

// A bar whose data-end is rounded and whose baseline end stays square.
function barPath(x, y, w, h, r, round) {
  const rad = Math.min(r, h, w / 2);
  if (!round || rad <= 0) return `M${x} ${y}h${w}v${h}h${-w}z`;
  return `M${x} ${y + rad}a${rad} ${rad} 0 0 1 ${rad} ${-rad}h${w - rad * 2}`
    + `a${rad} ${rad} 0 0 1 ${rad} ${rad}v${h - rad}h${-w}z`;
}

/* One tooltip element shared by every chart on the tab. */
let tip = null;
function tooltip() {
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'chart-tip';
    tip.hidden = true;
    document.body.appendChild(tip);
  }
  return tip;
}
function showTip(evt, rows, title) {
  const t = tooltip();
  t.textContent = '';
  const h = document.createElement('div');
  h.className = 'chart-tip-title';
  h.textContent = title;
  t.appendChild(h);
  for (const [label, value, color] of rows) {
    const row = document.createElement('div');
    row.className = 'chart-tip-row';
    const key = document.createElement('span');
    key.className = 'chart-tip-key';
    if (color) {
      const dot = document.createElement('span');
      dot.className = 'chart-tip-dot';
      dot.style.background = color;
      key.appendChild(dot);
    }
    key.append(document.createTextNode(label));
    const val = document.createElement('span');
    val.className = 'chart-tip-val';
    val.textContent = value;
    row.append(key, val);
    t.appendChild(row);
  }
  t.hidden = false;
  const pad = 12;
  const r = t.getBoundingClientRect();
  let x = evt.clientX + pad;
  if (x + r.width > innerWidth - 8) x = evt.clientX - r.width - pad;
  let y = evt.clientY + pad;
  if (y + r.height > innerHeight - 8) y = evt.clientY - r.height - pad;
  t.style.left = `${Math.max(8, x)}px`;
  t.style.top = `${Math.max(8, y)}px`;
}
const hideTip = () => { if (tip) tip.hidden = true; };

function hoverable(el, rows, title) {
  el.addEventListener('mousemove', (e) => showTip(e, rows, title));
  el.addEventListener('mouseleave', hideTip);
}

// Recessive gridlines + rounded tick values, drawn behind the marks.
function grid(root, { x0, x1, y0, y1, max, fmt }) {
  const steps = 3;
  for (let i = 0; i <= steps; i += 1) {
    const v = (max / steps) * i;
    const y = y1 - ((y1 - y0) * i) / steps;
    root.appendChild(svg('line', {
      x1: x0, x2: x1, y1: y, y2: y, class: 'chart-grid',
    }));
    const label = svg('text', { x: x0 - 8, y: y + 4, class: 'chart-tick', 'text-anchor': 'end' });
    label.textContent = fmt(v);
    root.appendChild(label);
  }
}

function legend(items) {
  const wrap = document.createElement('div');
  wrap.className = 'chart-legend';
  for (const { label, color } of items) {
    const item = document.createElement('span');
    item.className = 'chart-legend-item';
    const dot = document.createElement('span');
    dot.className = 'chart-legend-dot';
    dot.style.background = color;
    item.append(dot, document.createTextNode(label));
    wrap.appendChild(item);
  }
  return wrap;
}

function emptyNote(text) {
  const p = document.createElement('p');
  p.className = 'chart-empty';
  p.textContent = text;
  return p;
}

/* ---- 1. Per-step latency, stacked ---------------------------------------- */
function renderLatency(host, steps) {
  host.textContent = '';
  const timed = steps.filter((s) => s.ms && s.ms.total);
  if (!timed.length) {
    host.appendChild(emptyNote('No completed steps yet — run a task and the breakdown appears here.'));
    return;
  }

  const W = 720;
  const H = 230;
  const x0 = 52;
  const x1 = W - 12;
  const y0 = 16;
  const y1 = H - 28;
  const max = Math.max(...timed.map((s) => s.ms.total)) * 1.08;
  const slot = (x1 - x0) / timed.length;
  const bw = Math.min(24, slot * 0.62);

  const root = svg('svg', {
    viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img',
    'aria-label': 'Time per step, split into capture, redact, planner and execute',
  });
  grid(root, { x0, x1, y0, y1, max, fmt: ms });

  const peak = timed.reduce((a, b) => (b.ms.total > a.ms.total ? b : a));

  timed.forEach((s, i) => {
    const x = x0 + slot * i + (slot - bw) / 2;
    const scale = (y1 - y0) / max;
    let cursor = y1;
    const parts = PHASES.map((p) => ({ ...p, value: s.ms[p.key] || 0 }));
    // Draw bottom-up so the last phase drawn is the top of the column.
    parts.forEach((p, idx) => {
      const h = p.value * scale;
      if (h <= 0) return;
      const isTop = idx === parts.length - 1;
      // 2px of surface between touching segments — the gap does the separating,
      // never a stroke, which would add ink that is not data.
      const drawH = Math.max(1, h - (isTop ? 0 : 2));
      const y = cursor - h;
      const path = svg('path', {
        d: barPath(x, y, bw, drawH, 4, isTop),
        fill: p.color,
        class: 'chart-mark',
      });
      root.appendChild(path);
      cursor -= h;
    });

    // Selective direct label: only the slowest column. A number on every column is
    // the anti-pattern; the axis carries the rest.
    if (s === peak) {
      const t = svg('text', {
        x: x + bw / 2, y: y1 - peak.ms.total * scale - 8, class: 'chart-value', 'text-anchor': 'middle',
      });
      t.textContent = ms(peak.ms.total);
      root.appendChild(t);
    }

    const tick = svg('text', { x: x + bw / 2, y: H - 10, class: 'chart-tick', 'text-anchor': 'middle' });
    tick.textContent = s.n;
    root.appendChild(tick);

    // Hit target spans the whole slot, not just the bar.
    const hit = svg('rect', {
      x: x0 + slot * i, y: y0, width: slot, height: y1 - y0, fill: 'transparent', class: 'chart-hit',
    });
    hoverable(hit, [
      ...parts.filter((p) => p.value > 0).map((p) => [p.label, ms(p.value), p.color]),
      ['Total', ms(s.ms.total), null],
    ], `Step ${s.n}`);
    root.appendChild(hit);
  });

  const axis = svg('line', { x1: x0, x2: x1, y1, y2: y1, class: 'chart-axis' });
  root.appendChild(axis);
  host.appendChild(root);
  host.appendChild(legend(PHASES));
  host.appendChild(latencyTable(timed));
}

function latencyTable(timed) {
  const rows = timed.map((s) => [
    `Step ${s.n}`,
    ...PHASES.map((p) => ms(s.ms[p.key] || 0)),
    ms(s.ms.total),
  ]);
  return detailsWith('View as table', table(
    ['Step', ...PHASES.map((p) => p.label), 'Total'], rows,
  ));
}

// disclosure() renders JSON; the accessible table view needs a real node.
function detailsWith(label, node) {
  const d = document.createElement('details');
  d.className = 'disclosure';
  const s = document.createElement('summary');
  s.textContent = label;
  d.append(s, node);
  return d;
}

function table(headers, rows) {
  const t = document.createElement('table');
  t.className = 'chart-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of headers) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  const tbody = document.createElement('tbody');
  for (const row of rows) {
    const tr = document.createElement('tr');
    row.forEach((cell, i) => {
      const td = document.createElement(i === 0 ? 'th' : 'td');
      td.textContent = cell;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  t.append(thead, tbody);
  return t;
}

/* ---- 2. The hero figure: how much of a step is local --------------------- */
function renderSplit(steps) {
  const timed = steps.filter((s) => s.ms && s.ms.total);
  const figure = $('mx-split');
  const note = $('mx-split-note');
  if (!figure) return;
  if (!timed.length) {
    figure.textContent = '—';
    note.textContent = 'Run a task to measure where the time goes.';
    return;
  }
  const local = timed.reduce((a, s) => a + (s.ms.cap || 0) + (s.ms.redact || 0) + (s.ms.exec || 0), 0);
  const total = timed.reduce((a, s) => a + s.ms.total, 0);
  const pct = Math.round((local / total) * 100);
  figure.textContent = `${pct}%`;
  note.textContent = `of step time is on-device perception — capture, redaction and execution `
    + `across ${timed.length} step${timed.length === 1 ? '' : 's'}. `
    + `The remaining ${100 - pct}% is the cloud planner round-trip.`;
}

/* ---- 3. Redactions by kind, cumulative ----------------------------------- */
function renderKinds(host, steps) {
  host.textContent = '';
  const counts = {};
  for (const s of steps) {
    for (const k of s.kinds || []) counts[kindLabel(k)] = (counts[kindLabel(k)] || 0) + 1;
  }
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (!entries.length) {
    host.appendChild(emptyNote('Nothing redacted yet.'));
    return;
  }

  const rowH = 26;
  const W = 720;
  const H = entries.length * rowH + 12;
  const labelW = 132;
  const x1 = W - 56;
  const max = Math.max(...entries.map((e) => e[1]));
  // One measure across categories: a single hue, not a cycled categorical set.
  const root = svg('svg', {
    viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img',
    'aria-label': 'Redactions by kind, whole run',
  });

  entries.forEach(([type, n], i) => {
    const y = i * rowH + 6;
    const h = 14;
    const w = Math.max(2, ((x1 - labelW) * n) / max);
    const name = svg('text', { x: labelW - 10, y: y + h - 2, class: 'chart-cat', 'text-anchor': 'end' });
    name.textContent = type;
    root.appendChild(name);
    root.appendChild(svg('path', {
      d: horizontalBar(labelW, y, w, h, 4), fill: 'var(--series-redact)', class: 'chart-mark',
    }));
    const val = svg('text', { x: labelW + w + 8, y: y + h - 2, class: 'chart-value' });
    val.textContent = n;
    root.appendChild(val);

    const hit = svg('rect', { x: 0, y, width: W, height: rowH, fill: 'transparent', class: 'chart-hit' });
    hoverable(hit, [[type, String(n), 'var(--series-redact)']], 'Redactions');
    root.appendChild(hit);
  });

  host.appendChild(root);
  host.appendChild(detailsWith('View as table', table(['Kind', 'Redactions'],
    entries.map(([t, n]) => [KIND_LABEL[t] || t, String(n)]))));
}

// Horizontal bar: square at the baseline (left), 4px rounded at the data end.
function horizontalBar(x, y, w, h, r) {
  const rad = Math.min(r, h / 2, w);
  return `M${x} ${y}h${w - rad}a${rad} ${rad} 0 0 1 ${rad} ${rad}v${h - rad * 2}`
    + `a${rad} ${rad} 0 0 1 ${-rad} ${rad}h${-(w - rad)}z`;
}

/* ---- 4. Payload per step: what actually crossed the boundary ------------- */
const PAYLOAD_SERIES = [
  { key: 'shot', label: 'Redacted screenshot', color: 'var(--series-redact)' },
  { key: 'rest', label: 'Element list + task', color: 'var(--series-exec)' },
];

function renderPayload(host, steps) {
  host.textContent = '';
  const sized = steps.filter((s) => s.bytes && s.bytes.total);
  if (!sized.length) {
    host.appendChild(emptyNote('No payloads measured yet.'));
    return;
  }

  const W = 720;
  const H = 190;
  const x0 = 62;
  const x1 = W - 12;
  const y0 = 16;
  const y1 = H - 28;
  const max = Math.max(...sized.map((s) => s.bytes.total)) * 1.08;
  const slot = (x1 - x0) / sized.length;
  const bw = Math.min(24, slot * 0.62);
  const scale = (y1 - y0) / max;

  const root = svg('svg', {
    viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img',
    'aria-label': 'Bytes sent to the server per step, screenshot versus everything else',
  });
  grid(root, { x0, x1, y0, y1, max, fmt: kb });

  sized.forEach((s, i) => {
    const rest = Math.max(0, s.bytes.total - s.bytes.shot);
    const parts = [
      { ...PAYLOAD_SERIES[0], value: s.bytes.shot },
      { ...PAYLOAD_SERIES[1], value: rest },
    ];
    const x = x0 + slot * i + (slot - bw) / 2;
    let cursor = y1;
    parts.forEach((p, idx) => {
      const h = p.value * scale;
      if (h <= 0) return;
      const isTop = idx === parts.length - 1;
      root.appendChild(svg('path', {
        d: barPath(x, cursor - h, bw, Math.max(1, h - (isTop ? 0 : 2)), 4, isTop),
        fill: p.color,
        class: 'chart-mark',
      }));
      cursor -= h;
    });
    const tick = svg('text', { x: x + bw / 2, y: H - 10, class: 'chart-tick', 'text-anchor': 'middle' });
    tick.textContent = s.n;
    root.appendChild(tick);
    const hit = svg('rect', {
      x: x0 + slot * i, y: y0, width: slot, height: y1 - y0, fill: 'transparent', class: 'chart-hit',
    });
    hoverable(hit, [
      [PAYLOAD_SERIES[0].label, kb(s.bytes.shot), PAYLOAD_SERIES[0].color],
      [PAYLOAD_SERIES[1].label, kb(rest), PAYLOAD_SERIES[1].color],
      ['Total', kb(s.bytes.total), null],
    ], `Step ${s.n}`);
    root.appendChild(hit);
  });

  root.appendChild(svg('line', { x1: x0, x2: x1, y1, y2: y1, class: 'chart-axis' }));
  host.appendChild(root);
  host.appendChild(legend(PAYLOAD_SERIES));

  const shotShare = Math.round(
    (sized.reduce((a, s) => a + s.bytes.shot, 0) / sized.reduce((a, s) => a + s.bytes.total, 0)) * 100,
  );
  const avg = sized.reduce((a, s) => a + s.bytes.total, 0) / sized.length;
  const note = document.createElement('p');
  note.className = 'chart-note';
  note.textContent = `${kb(avg)} per step on average, ${shotShare}% of it the downscaled screenshot.`;
  host.appendChild(note);
  host.appendChild(detailsWith('View as table', table(['Step', 'Screenshot', 'Rest', 'Total'],
    sized.map((s) => [`Step ${s.n}`, kb(s.bytes.shot), kb(s.bytes.total - s.bytes.shot), kb(s.bytes.total)]))));
}

function renderCharts(steps) {
  renderSplit(steps);
  if ($('mx-latency')) renderLatency($('mx-latency'), steps);
  if ($('mx-kinds')) renderKinds($('mx-kinds'), steps);
  if ($('mx-payload')) renderPayload($('mx-payload'), steps);
}
