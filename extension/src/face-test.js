/*
 * face-test.js — parameter sweep for the pico.js face detector (see face-test.html).
 *
 * Mirrors detectFaces() in background.js exactly (same grayscale conversion, same
 * cascade, same clustering) but runs it across a grid instead of one fixed setting,
 * because "small faces are missed sometimes" is a threshold question and the only
 * honest way to answer it is to measure on the real pages being demoed.
 *
 * Keep SHIPPING in sync with background.js when you change the constants there.
 */
// Mirrors background.js. minsize is derived from the detect width, not fixed, so a
// wider sweep row does not silently also become a slower and more sensitive one —
// each row asks the same question ("faces down to N% of the frame") at more detail.
const SHIPPING = { width: 1280, minFraction: 0.03, minQuality: 50, pad: 0.18 };
const minSizeFor = (w) => Math.max(20, Math.round(w * SHIPPING.minFraction));
const WIDTHS = [320, 640, 960, 1280, 1920];
const QUALITIES = [10, 20, 30, 40, 50, 60];

const $ = (id) => document.getElementById(id);
let bitmap = null;
let runs = new Map(); // `${w}` -> { dets, ms } at the lowest quality, filtered per cell

function grayscale(bm, w, h) {
  const cv = new OffscreenCanvas(w, h);
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bm, 0, 0, w, h);
  const rgba = cx.getImageData(0, 0, w, h).data;
  const gray = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < gray.length; i += 4, j += 1) {
    gray[j] = (rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114) | 0;
  }
  return gray;
}

// One detection pass at a given width. Returns every cluster with its score, so the
// quality axis is just a filter afterwards — no need to re-run the cascade per cell.
function detectAt(classify, width) {
  const s = Math.min(1, width / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * s));
  const h = Math.max(1, Math.round(bitmap.height * s));
  const t0 = performance.now();
  const raw = pico.run_cascade(
    { pixels: grayscale(bitmap, w, h), nrows: h, ncols: w, ldim: w },
    classify,
    { shiftfactor: 0.1, minsize: minSizeFor(w), maxsize: h, scalefactor: 1.1 },
  );
  const inv = 1 / s;
  const dets = pico.cluster_detections(raw, 0.2).map(([r, c, size, q]) => {
    const box = size * (1 + 2 * SHIPPING.pad);
    return { q, x: (c - box / 2) * inv, y: (r - box / 2) * inv, w: box * inv, h: box * inv };
  });
  return { dets, ms: Math.round(performance.now() - t0) };
}

function draw(dets) {
  const cv = $('cv');
  cv.width = bitmap.width;
  cv.height = bitmap.height;
  const cx = cv.getContext('2d');
  cx.drawImage(bitmap, 0, 0);
  for (const d of dets) {
    cx.strokeStyle = '#a23b2e';
    cx.lineWidth = Math.max(2, bitmap.width / 400);
    cx.strokeRect(d.x, d.y, d.w, d.h);
    cx.fillStyle = '#a23b2e';
    cx.font = `600 ${Math.max(11, bitmap.width / 70)}px system-ui, sans-serif`;
    cx.fillText(`q${d.q.toFixed(0)} ${Math.round(d.w)}px`, d.x, Math.max(12, d.y - 4));
  }
}

async function sweep() {
  // Relative fallback so this page also runs from a plain static server during tuning.
  const url = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
    ? chrome.runtime.getURL('models/facefinder') : '../models/facefinder';
  const res = await fetch(url);
  const classify = pico.unpack_cascade(new Uint8Array(await res.arrayBuffer()));

  runs = new Map();
  for (const width of WIDTHS) {
    if (width > bitmap.width * 1.2) continue; // upscaling invents no detail
    runs.set(width, detectAt(classify, width));
  }

  const rows = [`<table><tr><th>detect width</th><th>ms</th>${
    QUALITIES.map((q) => `<th>q&ge;${q}</th>`).join('')}</tr>`];
  for (const [width, run] of runs) {
    const cells = QUALITIES.map((q) => {
      const n = run.dets.filter((d) => d.q >= q).length;
      const live = width === SHIPPING.width && q === SHIPPING.minQuality ? ' live' : '';
      return `<td class="hit${n ? '' : ' zero'}${live}" data-w="${width}" data-q="${q}">${n}</td>`;
    }).join('');
    rows.push(`<tr><th>${width}px${width === SHIPPING.width ? ' *' : ''}`
      + `<br><span style="font-weight:400;color:#78736c">minsize ${minSizeFor(width)}px</span></th>`
      + `<td>${run.ms}</td>${cells}</tr>`);
  }
  rows.push('</table>');
  $('grid').innerHTML = rows.join('');

  $('grid').querySelectorAll('td.hit').forEach((td) => {
    td.addEventListener('click', () => {
      $('grid').querySelectorAll('td.sel').forEach((o) => o.classList.remove('sel'));
      td.classList.add('sel');
      const w = +td.dataset.w;
      const q = +td.dataset.q;
      const dets = runs.get(w).dets.filter((d) => d.q >= q);
      $('note').innerHTML = `<b>${w}px, quality &ge; ${q}</b> — ${dets.length} box(es), `
        + `${runs.get(w).ms}ms. Smallest: ${dets.length
          ? `${Math.round(Math.min(...dets.map((d) => d.w)))}px `
            + `(${((Math.min(...dets.map((d) => d.w)) / bitmap.width) * 100).toFixed(1)}% of width)`
          : '—'}`;
      draw(dets);
    });
  });

  const live = $('grid').querySelector('td.live');
  if (live) live.click();
}

async function load(blobOrFile) {
  bitmap = await createImageBitmap(blobOrFile);
  $('note').textContent = `image ${bitmap.width}x${bitmap.height} — sweeping…`;
  await sweep();
}

// The frame the extension actually ran detection on last step. Tuning against an OS
// screenshot instead is how "it works in the tuner but not on the page" happens: that
// image has a different resolution and none of the capture's JPEG damage.
$('lastShot').addEventListener('click', async () => {
  $('note').textContent = 'asking the service worker for the last capture…';
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ type: 'LAST_SHOT' });
  } catch (e) {
    $('note').textContent = `could not reach the service worker: ${e.message}`;
    return;
  }
  if (!res || !res.dataUrl) {
    $('note').textContent = 'no capture stored — start a run so at least one step happens, '
      + 'then click again (the service worker drops it when it naps).';
    return;
  }
  load(await (await fetch(res.dataUrl)).blob());
});

$('file').addEventListener('change', (e) => e.target.files[0] && load(e.target.files[0]));
document.addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
  if (item) load(item.getAsFile());
});
