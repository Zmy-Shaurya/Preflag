/*
 * ner-test.js — diagnostic for the local NER layer (see ner-test.html).
 *
 * Sends the same { type: 'NER' } message scan() sends, so a failure here is a real
 * failure of the production path, not of a test double. The point of the page is the
 * *dropped* entities: a normal run silently discards anything nerToHits() can't map,
 * so "the model doesn't work" and "we threw its answer away" look identical from
 * outside. Here they don't.
 */
const PROBES = [
  'Kunal Gupta lives in Bengaluru and is 27 years old.',
  'Contact me at kunal.gupta@example.com or 98765 43210.',
  'My card is 4111 1111 1111 1111 and SSN 123-45-6789.',
  'Shipping address: 221B Baker Street, London NW1 6XE.',
  'Passport N1234567, driver licence D9876543.',
  'Account holder Priya Sharma, IBAN DE89 3704 0044 0532 0130 00.',
  'Flights from Delhi to Mumbai on Tuesday.',
  'Sign in to your account to view your order history.',
];

const $ = (id) => document.getElementById(id);
$('input').value = PROBES.join('\n');

// Why a raw entity did or didn't become a hit. Mirrors nerToHits()'s two gates —
// kept deliberately separate from it so this page reports on the real code path
// rather than agreeing with itself.
function verdict(ent) {
  const label = String(ent.entity_group ?? ent.entity ?? '').replace(/^[BI]-/, '');
  const mapped = NER_LABEL_MAP[label];
  if (!mapped) return { ok: false, label, why: 'label not in NER_LABEL_MAP — dropped on purpose' };
  if (typeof ent.score === 'number' && ent.score < NER_MIN_SCORE) {
    return { ok: false, label, why: `score < NER_MIN_SCORE (${NER_MIN_SCORE})` };
  }
  return { ok: true, label, mapped, why: '' };
}

async function run() {
  const texts = $('input').value.split('\n').map((t) => t.trim()).filter(Boolean);
  $('run').disabled = true;
  $('out').innerHTML = '';
  $('stats').textContent = 'loading the model (29MB on first run — this can take a few seconds)…';

  const t0 = performance.now();
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: 'NER', texts });
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  const ms = Math.round(performance.now() - t0);

  if (!res || !res.ok) {
    $('stats').textContent = `FAILED after ${ms}ms — ${(res && res.error) || 'no response'}`;
    $('run').disabled = false;
    return;
  }

  const chars = texts.reduce((n, t) => n + t.length, 0);
  let kept = 0;
  let dropped = 0;

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    const ents = res.entities[i] || [];
    const row = document.createElement('div');
    row.className = 'row';

    const src = document.createElement('div');
    src.className = 'src';
    src.textContent = text;
    row.appendChild(src);

    // What the page/agent would actually send, regex + model merged.
    const out = document.createElement('div');
    out.className = 'out';
    const hits = mergeHits(detectPiiInText(text), nerToHits(ents, text));
    out.textContent = `→ ${tokenizeText(text, { map: {}, counters: {} }, hits)}`;
    row.appendChild(out);

    if (!ents.length) {
      const n = document.createElement('div');
      n.className = 'ent none';
      n.textContent = 'model returned nothing for this line';
      row.appendChild(n);
    }
    for (const e of ents) {
      const v = verdict(e);
      if (v.ok) kept += 1; else dropped += 1;
      const span = (typeof e.start === 'number' && typeof e.end === 'number')
        ? text.slice(e.start, e.end) : (e.word || '?');
      const line = document.createElement('div');
      line.className = `ent ${v.ok ? 'kept' : 'drop'}`;
      const score = typeof e.score === 'number' ? e.score.toFixed(2) : '–';
      line.textContent = v.ok
        ? `  kept  ${v.label} → ${v.mapped}  ${score}  "${span}"`
        : `  drop  ${v.label}  ${score}  "${span}"  — ${v.why}`;
      row.appendChild(line);
    }
    $('out').appendChild(row);
  }

  $('stats').textContent =
    `${texts.length} lines · ${chars} chars · ${ms}ms round trip`
    + `${res.loadMs ? ` (model load ${res.loadMs}ms, first call only)` : ''}`
    + ` · ${kept} entities kept, ${dropped} dropped`;
  $('run').disabled = false;
}

$('run').addEventListener('click', run);
