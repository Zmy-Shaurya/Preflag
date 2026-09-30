/*
 * background.js — service worker. Owns the iterative loop (HANDOFF.md §3):
 *   scan -> capture -> redact image -> POST /step -> execute action -> settle -> repeat
 * until the server returns done, MAX_STEPS is hit, or the user stops.
 *
 * Secrets ride along with every EXECUTE (a navigation reloads the content script,
 * which would drop them); only their KEYS go into the payload.
 */

const MAX_STEPS = 20;
const LOOP_BREAK_AFTER = 10;      // identical repeats tolerated before the run is stopped
const MAX_SHOT_WIDTH = 768;       // downscale before upload to cut tokens + latency
const SHOT_FORMAT = 'jpeg';       // ~6x smaller and much faster to encode than png
const SHOT_MEDIA_TYPE = 'image/jpeg';
const SHOT_QUALITY = 0.72;        // plenty for UI text; drop to shrink further
// The capture is JPEG too, so a low value here is a *first* lossy pass whose damage
// SHOT_QUALITY can never undo — and it costs nothing on the wire, since the re-encode
// above sets the upload size. It was 70, which visibly chewed up small faces before
// pico ever saw them. Keep it near-lossless and let SHOT_QUALITY do the compressing.
const CAPTURE_QUALITY = 95;

/*
 * Detection runs on the ORIGINAL capture, not the 768px upload, so it is free to use
 * pixels the upload throws away.
 *
 * The two constants are coupled, and getting that wrong is what made small faces
 * unreliable. run_cascade walks scales from minsize upward with step = 0.1 * scale, so
 * its cost is dominated by the smallest scale and lands at roughly
 * (width * height) / minsize^2 — measured with src/face-test.html on a 1200x800 frame:
 *
 *     320px/20 =  29ms     960px/20 = 317ms
 *     640px/20 = 123ms    1280px/20 = 496ms
 *
 * So a fixed minsize makes detect width quadratically expensive. But minsize is only
 * meaningful as a FRACTION of the frame: 20px at 640 and 38px at 1280 both mean "find
 * faces down to ~3% of the width", and both cost the same — while at 1280 the cascade
 * judges that same real face on ~2x the linear detail. That is the difference between a
 * profile avatar being marginally detected (fires on some frames, not others) and
 * detected consistently. Same recall threshold, same ~120ms, more reliable.
 *
 * Lower FACE_MIN_FRACTION to reach smaller faces — cost grows as 1/fraction^2, and
 * smaller windows score noisier, so FACE_MIN_QUALITY is the paired knob. Tune both
 * against real pages with src/face-test.html rather than by guessing.
 */
const FACE_DETECT_WIDTH = 1280;
const FACE_MIN_FRACTION = 0.03;   // smallest face to look for, as a fraction of frame width
const FACE_MIN_QUALITY = 50;      // pico cluster score; raise to cut false positives
const FACE_PAD = 0.18;            // grow each face box by this fraction so hair/chin/ears are covered

importScripts('redact.js'); // toSecrets() — the same pure detectors content.js uses

// pico.js is plain JS (no wasm), so it runs in the worker itself. MV3 only allows
// importScripts during initial evaluation, hence top-level; the try/catch keeps a
// missing vendor file from bricking the whole extension.
let PICO_OK = false;
try {
  // eslint-disable-next-line no-undef
  importScripts('../vendor/pico.js');
  PICO_OK = true;
} catch (e) {
  console.warn('[faces] vendor/pico.js missing — run `node scripts/fetch-model.mjs` to enable face redaction.', e);
}

let session = null; // { stop, done, task, history, log }

/* ---------------------------------------------------------------------------
 * Privacy log — on-device only (HANDOFF.md §18).
 *
 * The service worker is the ONLY writer: guard.js (a content script, possibly in
 * several tabs at once) sends PRIVACY_LOG instead of touching storage itself, so a
 * read-modify-write ring buffer can never be clobbered by a second context. Within
 * the worker the writes are chained for the same reason.
 *
 * Nothing here ever leaves the machine. Two deliberately different shapes:
 *   guard  — { type, masked } per finding + the decision the person made. They are
 *            reviewing their own prompt, so which finding it was is the useful part.
 *   agent  — category counts and a timestamp, nothing else. Page redactions happen
 *            by the dozen on arbitrary sites; a durable per-type record of them is a
 *            browsing-history-shaped file this project has no reason to keep.
 * ------------------------------------------------------------------------- */
const PRIVACY_LOG_KEY = 'privacyLog';
const PRIVACY_LOG_CAP = 500; // ponytail: flat ring buffer, revisit if a run needs paging

let privacyLogChain = Promise.resolve();

function logPrivacy(entry) {
  privacyLogChain = privacyLogChain
    .then(async () => {
      const stored = await chrome.storage.local.get(PRIVACY_LOG_KEY);
      const rows = stored[PRIVACY_LOG_KEY] || [];
      rows.push({ ts: Date.now(), ...entry });
      if (rows.length > PRIVACY_LOG_CAP) rows.splice(0, rows.length - PRIVACY_LOG_CAP);
      await chrome.storage.local.set({ [PRIVACY_LOG_KEY]: rows });
    })
    .catch((err) => console.error('[privacy-log] write failed', err));
  return privacyLogChain;
}

function log(entry) {
  if (!session) return;
  const line = typeof entry === 'string' ? entry : JSON.stringify(entry);
  const time = new Date().toLocaleTimeString([], { hour12: false });
  session.log.push(`${time} [${session.history.length}] ${line}`);
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// Frontal-face detection with pico.js (5.5KB, pure JS). The 234KB cascade is data,
// loaded once on first use. Returns boxes in *captured* pixels (redactImage scales
// them to canvas space). ponytail: runs every step — ~5ms, cheaper than gating it.
let faceCascade = null;
let faceCascadeLoad = null;
function ensureFaceCascade() {
  if (faceCascade || !PICO_OK) return Promise.resolve(faceCascade);
  if (!faceCascadeLoad) {
    faceCascadeLoad = fetch(chrome.runtime.getURL('models/facefinder'))
      .then((r) => r.arrayBuffer())
      .then((buf) => { faceCascade = self.pico.unpack_cascade(new Uint8Array(buf)); return faceCascade; })
      .catch((e) => { faceCascadeLoad = null; console.warn('[faces] cascade load failed', e); return null; });
  }
  return faceCascadeLoad;
}

// Never below 20px: under that the cascade's pixel-comparison features are reading
// mostly JPEG noise, so it returns confident nonsense rather than small faces.
const minSize = (width) => Math.max(20, Math.round(width * FACE_MIN_FRACTION));

let lastFaceStats = null; // logged each step; see detectFaces()

async function detectFaces(bitmap) {
  const classify = await ensureFaceCascade();
  if (!classify) return [];

  const s = Math.min(1, FACE_DETECT_WIDTH / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * s));
  const h = Math.max(1, Math.round(bitmap.height * s));
  const cv = new OffscreenCanvas(w, h);
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bitmap, 0, 0, w, h);
  const rgba = cx.getImageData(0, 0, w, h).data;

  const gray = new Uint8Array(w * h); // pico wants row-major 8-bit luma
  for (let i = 0, j = 0; j < gray.length; i += 4, j += 1) {
    gray[j] = (rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114) | 0;
  }

  const raw = self.pico.run_cascade(
    { pixels: gray, nrows: h, ncols: w, ldim: w },
    classify,
    { shiftfactor: 0.1, minsize: minSize(w), maxsize: h, scalefactor: 1.1 },
  );

  const inv = 1 / s; // detection px -> captured px
  const clusters = self.pico.cluster_detections(raw, 0.2);
  const out = [];
  for (const [r, c, size, q] of clusters) {
    if (q < FACE_MIN_QUALITY) continue;
    const box = size * (1 + 2 * FACE_PAD);
    out.push({
      x: (c - box / 2) * inv, y: (r - box / 2) * inv, w: box * inv, h: box * inv,
    });
  }

  // A miss used to be completely silent — indistinguishable from "there was no face".
  // These three numbers separate the three causes: nothing in the capture at all,
  // found but below FACE_MIN_QUALITY, or found and kept.
  lastFaceStats = {
    capture: `${bitmap.width}x${bitmap.height}`,
    detect: `${w}x${h}`,
    minsize: minSize(w),
    clusters: clusters.length,
    kept: out.length,
    top: clusters.map(([, , , q]) => Math.round(q)).sort((a, b) => b - a).slice(0, 3),
  };
  return out;
}

// A filled panel with the redaction kind stamped in it, so a viewer (and the
// inspector page) can see *what* was covered — EMAIL, CARD, FIELD, FACE — not
// just an anonymous black box.
// `s` is the canvas size relative to the 768px upload, so the stamped label keeps the
// same proportion on the high-resolution inspector preview.
function drawRedaction(ctx, x, y, w, h, kind, s = 1) {
  ctx.save();
  ctx.fillStyle = 'rgb(18,18,18)';
  ctx.fillRect(x, y, w, h);
  const label = String(kind || 'redacted').toUpperCase();
  if (w > label.length * 7.5 * s + 8 * s && h > 11 * s) {
    ctx.fillStyle = '#fff';
    ctx.font = `600 ${Math.max(9 * s, Math.min(13 * s, Math.floor(h * 0.5)))}px -apple-system, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + w / 2, y + h / 2);
  }
  ctx.restore();
}

// The inspector's copy: same capture, same rects, same faces, rendered at up to this
// width. It stays in the worker — only the MAX_SHOT_WIDTH render is ever uploaded.
const PREVIEW_WIDTH = 1600;
const PREVIEW_QUALITY = 0.9;

/*
 * One render of the capture at `maxWidth`: optionally the untouched frame, then the
 * same frame with every redaction drawn in. The upload and the inspector preview both
 * come from here, so they cannot disagree about where a box went.
 */
async function renderShot(bitmap, cssRects, faces, dpr, maxWidth, quality, withRaw) {
  const scale = Math.min(1, maxWidth / bitmap.width);
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const encode = async () => toBase64(await (await canvas.convertToBlob({ type: SHOT_MEDIA_TYPE, quality })).arrayBuffer());

  const raw = withRaw ? await encode() : null;
  const k = dpr * scale; // CSS px -> captured px -> this canvas
  const s = canvas.width / Math.min(MAX_SHOT_WIDTH, bitmap.width);
  for (const r of cssRects) drawRedaction(ctx, r.x * k, r.y * k, r.w * k, r.h * k, r.kind, s);
  for (const f of faces) drawRedaction(ctx, f.x * scale, f.y * scale, f.w * scale, f.h * scale, 'face', s);
  return { raw, red: await encode(), w: canvas.width, h: canvas.height };
}

async function redactImage(dataUrl, cssRects, dpr) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const faces = await detectFaces(bitmap);
  const upload = await renderShot(bitmap, cssRects, faces, dpr, MAX_SHOT_WIDTH, SHOT_QUALITY, false);
  const kinds = [...cssRects.map((r) => String(r.kind || 'redacted')), ...faces.map(() => 'face')];
  // The preview is rendered off the critical path (see loopSteps), so it never adds to
  // the step's measured redaction latency.
  const preview = () => renderShot(bitmap, cssRects, faces, dpr, PREVIEW_WIDTH, PREVIEW_QUALITY, true)
    .finally(() => bitmap.close());
  return { b64: upload.red, kinds, uploadSize: `${upload.w}×${upload.h}`, preview };
}

// The NER model lives in an offscreen document: one instance for every tab, and
// unlike the service worker it is not killed mid-task.
let offscreenPromise = null;
async function ensureOffscreen() {
  if (!offscreenPromise) {
    offscreenPromise = (async () => {
      const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (!open.length) {
        await chrome.offscreen.createDocument({
          url: 'src/offscreen.html',
          reasons: ['WORKERS'],
          justification: 'Runs the local PII detection model off the page and off the worker.',
        });
      }
    })().catch((e) => {
      offscreenPromise = null; // retry next step rather than caching the failure
      throw e;
    });
  }
  return offscreenPromise;
}

// The content script auto-injects only on pages loaded *after* the extension.
// For tabs already open, inject it now. PING first so we never double-inject.
async function attachContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    return;
  } catch (_) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/redact.js', 'src/content.js'],
    });
  }
}

/*
 * "The page changed under us", not a real failure. A click that navigates puts the old
 * document into the back/forward cache (or tears it down), and a message aimed at it
 * fails with one of these. The fix is to wait for the new document and talk to that.
 */
const PAGE_GONE = /back\/forward cache|message channel (is )?closed|Receiving end does not exist|message port closed|Frame with ID 0 was removed/i;

// Resolves once the tab has finished loading (the manifest's document_idle content
// script is in by then), or after `timeout` — a page that never settles still gets a try.
async function waitForTabLoad(tabId, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('the tab was closed');
    if (tab.status === 'complete') return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function scanAndCapture(tabId) {
  for (let attempt = 1; ; attempt++) {
    try {
      // Scan and capture are independent — overlap them.
      return await Promise.all([
        chrome.tabs.sendMessage(tabId, { type: 'SCAN' }),
        chrome.tabs.captureVisibleTab({ format: SHOT_FORMAT, quality: CAPTURE_QUALITY }),
      ]);
    } catch (e) {
      if (!PAGE_GONE.test(e.message) || attempt >= 3) throw e;
      log(`page changed mid-step — waiting for it to load, then re-attaching (try ${attempt + 1}/3)`);
      await waitForTabLoad(tabId);
      await attachContentScript(tabId);
    }
  }
}

async function runLoop({ task, context, secrets, serverUrl, tabId }) {
  const cfg = await chrome.storage.local.get(['apiKey', 'model']);
  // PII the user typed into the task or instructions moves into the local secrets
  // vault: the planner sees SECRET_email_1 and the real value is typed in locally.
  secrets = { ...secrets };
  task = toSecrets(task, secrets);
  context = toSecrets(context, secrets);
  session = {
    stop: false, done: false, finished: false, task, phase: 'scan',
    history: [], log: [], steps: [], redactions: 0, faces: 0, fields: 0, leaks: 0,
    startedAt: Date.now(), finishedAt: null, summary: null,
  };
  const secretKeys = Object.keys(secrets);

  try {
    try {
      await attachContentScript(tabId);
    } catch (e) {
      session.phase = 'error';
      log(`can't attach to this tab: ${e.message}. Open a normal http(s) page (not chrome://, the Web Store, or a PDF), reload it, then Start.`);
      return;
    }

    await loopSteps({
      task, context, serverUrl, tabId, secrets, secretKeys,
      apiKey: cfg.apiKey || '', model: cfg.model || '',
    });

    if (!session.done && session.history.length >= MAX_STEPS) {
      session.phase = 'stopped';
      log('stopped: MAX_STEPS reached');
    }
  } catch (e) {
    session.phase = 'error';
    log(`fatal: ${e.message}`);
  } finally {
    session.finished = true;
    session.finishedAt = Date.now();
    if (session.done) session.phase = 'done';
  }
}

async function loopSteps({ task, context, serverUrl, tabId, secrets, secretKeys, apiKey, model }) {
  for (let step = 0; step < MAX_STEPS && !session.stop; step++) {
    const t0 = performance.now();
    const ms = {};

    session.phase = 'scan';
    log('scanning page…');

    let scan;
    let shot;
    try {
      [scan, shot] = await scanAndCapture(tabId);
    } catch (e) {
      log(`capture failed: ${e.message} (page not ready, or window not focused?)`);
      return;
    }
    session.lastShot = shot; // the exact frame detectFaces() saw, for src/face-test.html
    ms.cap = performance.now() - t0;
    session.phase = 'protect';

    // Loop breaker: the planner sometimes repeats one action (usually a scroll)
    // that changes nothing. Count trailing identical actions — nudge it from the
    // third repeat, and only bail after more than LOOP_BREAK_AFTER of them, so a
    // planner that is slowly working its way through a stubborn widget gets room.
    // Note the streak only counts byte-identical actions: one that alternates
    // between two wrong targets never trips this and will spend the whole budget.
    const last = session.history.length
      ? JSON.stringify(session.history[session.history.length - 1].action) : null;
    let streak = 0;
    for (let i = session.history.length - 1; i >= 0 && last
      && JSON.stringify(session.history[i].action) === last; i--) streak += 1;
    if (streak > LOOP_BREAK_AFTER) {
      session.phase = 'stopped';
      log('stopped: planner repeated one action with no progress — the target is not where it thinks');
      break;
    }
    const loopHint = streak >= 2
      ? ' The previous action(s) had NO visible effect — do not repeat the same action or target; '
        + 'try a different element or approach (e.g. click a nav link directly instead of scrolling).'
      : '';

    let mark = performance.now();
    const { b64: screenshotB64, kinds, uploadSize, preview } = await redactImage(shot, scan.redactRects, scan.dpr);
    ms.redact = performance.now() - mark;
    log(kinds.length
      ? `protecting ${kinds.length} sensitive region${kinds.length === 1 ? '' : 's'} locally…`
      : 'no sensitive regions detected on this view');

    if (lastFaceStats) {
      const f = lastFaceStats;
      log(`faces: ${f.kept} kept of ${f.clusters} candidate(s) at q>=${FACE_MIN_QUALITY}`
        + ` — capture ${f.capture} → detect ${f.detect}, minsize ${f.minsize}px`
        + `, top scores ${f.top.length ? f.top.join('/') : 'none'}`);
    }

    const faceN = kinds.filter((x) => x === 'face').length;
    session.redactions += kinds.length;
    session.faces += faceN;
    session.fields += kinds.filter((x) => x === 'field').length;
    // Category + timestamp, no type, no URL — see the PRIVACY_LOG_KEY note above.
    if (kinds.length) {
      logPrivacy({
        source: 'agent',
        step: step + 1,
        categories: categoryCounts(kinds.map((k) => ({ type: String(k).toUpperCase() }))),
      });
    }
    const rec = {
      n: step + 1,
      url: scan.url,
      title: scan.title,
      thumb: screenshotB64,   // the exact upload
      rawThumb: null,         // high-res local frame, filled by preview() below
      hiThumb: null,          // high-res render of the same redaction, local only
      uploadSize,
      kinds,
      elements: scan.elements,
      sent: {
        task,
        context: context + loopHint,
        url: scan.url,
        title: scan.title,
        elements: scan.elements,
        secret_keys: secretKeys,
        screenshot_media_type: SHOT_MEDIA_TYPE,
        screenshot_b64: '<redacted image shown above>',
      },
      decision: null, // filled once the planner replies
      exec: null,     // filled once the action runs
    };
    session.steps.push(rec); // read live by the inspector via the INSPECT message
    // Not awaited: the inspector's sharp copy renders while the planner thinks.
    preview()
      .then((p) => { rec.rawThumb = p.raw; rec.hiThumb = p.red; rec.previewSize = `${p.w}×${p.h}`; })
      .catch((e) => log(`inspector preview failed: ${e.message}`));

    const payload = {
      task,
      context: context + loopHint,
      url: scan.url,
      title: scan.title,
      elements: scan.elements,
      screenshot_b64: screenshotB64,
      screenshot_media_type: SHOT_MEDIA_TYPE,
      history: session.history,
      secret_keys: secretKeys,
    };
    if (apiKey) payload.api_key = apiKey;
    if (model) payload.model = model;

    /*
     * What actually crossed the boundary, in bytes. Serialize once and reuse it as
     * the request body — measuring is free, and the screenshot/rest split is the
     * only honest client-cost number we can chart: on a typical step the JPEG is
     * ~95% of the payload, which is what makes the downscale worth defending.
     */
    const body = JSON.stringify(payload);
    rec.bytes = { total: body.length, shot: screenshotB64.length };
    // Measured, not claimed: how many vault values appear verbatim in the bytes about
    // to leave. The UI shows this number instead of promising "0 values sent".
    // Values under 4 chars are skipped — "yes" or "12" would match by coincidence.
    rec.leaks = Object.values(secrets)
      .filter((v) => typeof v === 'string' && v.length >= 4 && body.includes(JSON.stringify(v).slice(1, -1)))
      .length;
    session.leaks += rec.leaks;

    session.phase = 'ai';
    mark = performance.now();
    let decision;
    try {
      const res = await fetch(`${serverUrl}/step`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 200);
        log(`server ${res.status}: ${body}`);
        rec.decision = { error: `HTTP ${res.status}`, body };
        session.phase = 'error';
        break;
      }
      decision = await res.json();
    } catch (e) {
      log(`server unreachable: ${e.message}`);
      rec.decision = { error: `unreachable: ${e.message}` };
      session.phase = 'error';
      break;
    }
    rec.decision = decision;

    if (scan.ner && scan.ner !== session.lastNer) {
      session.lastNer = scan.ner;
      log(`local NER: ${scan.ner} — ${scan.nerTexts} strings`);
    }
    ms.llm = performance.now() - mark;
    log(`${decision.reasoning || ''} ${JSON.stringify(decision.action || {})}`.trim());

    if (decision.done || !decision.action) {
      session.done = true;
      session.phase = 'done';
      session.summary = decision.summary || '';
      log(`DONE: ${decision.summary || ''}`);
      break;
    }

    session.phase = 'exec';
    mark = performance.now();
    let exec;
    try {
      exec = await chrome.tabs.sendMessage(tabId, { type: 'EXECUTE', action: decision.action, secrets });
    } catch (e) {
      // The document that received the action is gone before it could answer: the
      // action navigated. Report that (it is what the planner needs to know) and let
      // the new page load before the next scan, instead of calling it a failure.
      if (PAGE_GONE.test(e.message)) {
        exec = { ok: true, navigated: true };
        log('action navigated to a new page');
        await waitForTabLoad(tabId).catch(() => {});
      } else {
        exec = { ok: false, error: e.message };
      }
    }
    ms.exec = performance.now() - mark;
    rec.ms = {
      cap: ms.cap, redact: ms.redact, llm: ms.llm, exec: ms.exec, total: performance.now() - t0,
    };

    session.history.push({ action: decision.action, result: exec, reasoning: decision.reasoning });
    rec.exec = exec;
    if (exec.error === 'held_by_prompt_guard') {
      session.phase = 'stopped';
      log('stopped: the prompt guard is holding a send with personal data — review it on the page');
      break;
    }
    if (!exec.ok) log(`exec failed: ${exec.error}`);
    log(`${Math.round(performance.now() - t0)}ms total — cap ${Math.round(ms.cap)} · redact `
      + `${Math.round(ms.redact)} · llm ${Math.round(ms.llm)} · exec ${Math.round(ms.exec)} `
      + `· img ${Math.round(screenshotB64.length / 1366)}KB · ${scan.elements.length} els`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target === 'offscreen') return false; // not ours — the offscreen doc answers
  if (msg.type === 'PRIVACY_LOG') {
    // guard.js masks before it sends; the worker never sees a real value either.
    logPrivacy(msg.entry || {}).then(() => sendResponse({ ok: true }));
    return true;
  }
  // Model work runs in the offscreen document: NER for the page scan, ASR (+ a warm-up)
  // for the popup's voice fallback. The worker only makes sure the document exists.
  if (msg.type === 'NER' || msg.type === 'ASR' || msg.type === 'ASR_WARM') {
    (async () => {
      try {
        await ensureOffscreen();
        const res = await chrome.runtime.sendMessage({ ...msg, target: 'offscreen' });
        sendResponse(res || { ok: false, error: 'offscreen did not respond' });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  if (msg.type === 'START') {
    runLoop(msg).finally(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'STOP') {
    if (session) { session.stop = true; session.phase = 'stopped'; }
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'STATUS') {
    if (!session) {
      sendResponse({
        running: false, done: false, phase: 'idle', steps: 0, log: [], redactions: 0, faces: 0, task: '',
      });
      return false;
    }
    // Small by design (the popup polls this every 300ms): the latest step's shape,
    // never its screenshots or element list.
    const rec = session.steps[session.steps.length - 1];
    const last = session.history[session.history.length - 1];
    sendResponse({
      running: !session.finished,
      done: session.done,
      phase: session.finished ? (session.done ? 'done' : 'idle') : (session.phase || 'scan'),
      steps: session.history.length,
      log: session.log,
      redactions: session.redactions,
      faces: session.faces,
      fields: session.fields,
      leaks: session.leaks,
      retries: session.history.filter((h) => h.result && !h.result.ok).length,
      task: session.task,
      summary: session.summary,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt,
      ner: session.lastNer || null,
      current: rec ? {
        n: rec.n, elements: (rec.elements || []).length, kinds: rec.kinds, ms: rec.ms || null,
      } : null,
      last: last ? { action: last.action, result: last.result, reasoning: last.reasoning } : null,
    });
    return false;
  }
  if (msg.type === 'INSPECT') {
    // Per-step record for the inspector, read live from `session`. Thumbnails are
    // stripped here — 15 base64 screenshots overflow a sendMessage response and
    // Chrome drops it silently; they're fetched one at a time via INSPECT_THUMB.
    sendResponse(session
      ? {
        running: !session.finished, done: session.done, task: session.task, log: session.log,
        redactions: session.redactions, faces: session.faces, fields: session.fields, leaks: session.leaks,
        startedAt: session.startedAt, finishedAt: session.finishedAt, summary: session.summary,
        phase: session.phase, ner: session.lastNer || null,
        steps: session.steps.map(({ thumb, rawThumb, hiThumb, ...s }) => s),
      }
      : {
        running: false, task: '', log: [], redactions: 0, faces: 0, steps: [],
      });
    return false;
  }
  if (msg.type === 'LAST_SHOT') {
    // Full-resolution, pre-downscale: what pico actually ran on, which is NOT the
    // 768px rawThumb the inspector shows and NOT an OS screenshot.
    sendResponse({ dataUrl: (session && session.lastShot) || null });
    return false;
  }
  if (msg.type === 'INSPECT_THUMB') {
    // One image per response: two 1600px JPEGs in one message can pass the size at
    // which Chrome silently drops it (the reason thumbnails are fetched apart at all).
    const s = session && session.steps[msg.n - 1];
    const key = { upload: 'thumb', raw: 'rawThumb', hi: 'hiThumb' }[msg.which] || 'thumb';
    sendResponse({ data: s ? s[key] : null, pending: !!s && !s.hiThumb });
    return false;
  }
  return false;
});
