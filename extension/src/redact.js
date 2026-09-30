/*
 * redact.js — text-level PII detection + local reversible tokenization.
 * Pure functions, no DOM. Loaded before content.js (shares scope), imported by
 * background.js (toSecrets), and unit-tested via test/redact.test.cjs.
 *
 * Design (see HANDOFF.md §4.2–4.4, §16):
 *  - EMAIL / PHONE / IFSC -> tokenized (EMAIL_1, PHONE_1). Reversible map kept
 *    client-side only so the agent can reference a value across fields without seeing it.
 *  - CARD / SSN / AADHAAR / PAN / GSTIN / BANK and secrets (keys, JWTs, passwords...)
 *    -> replaced with [SYNTHETIC_<TYPE>], no token. The agent never needs the value,
 *    but the *kind* is free to state — the screenshot panel already stamps it — and
 *    telling the planner it is looking at a card beats telling it nothing.
 *    resolveTokens only matches a trailing _<digits>, so [SYNTHETIC_PAN] is
 *    unresolvable by construction: a fully-redacted value can never be typed back.
 *
 * The BUSINESS_PATTERNS block at the bottom is guard-only (guard.js, AI chat sites).
 * It is deliberately NOT in detectPiiInText: on an ordinary web page those rules black
 * out half the screen and blind the agent (HANDOFF.md §16). A prompt the user typed is
 * the one place they are precise.
 */

// Ordered by precedence — first match at a position wins (see detectPiiInText).
// Tighter patterns are favoured over greedy digit-grabbing to protect redaction
// precision (a false positive is scored against us, HANDOFF.md §1).
const PII_PATTERNS = [
  // Secrets + Indian IDs ported from Preflight's Layer 1 (HANDOFF.md §16) — only its
  // precise rules; its code / file-name / .env / keyword rules are tuned for chat
  // prompts and would black out ordinary pages. Secrets first: they are the longest
  // spans and would otherwise be split (a DB URL's password@host looks like an email).
  { type: 'PRIVATEKEY', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/g },
  { type: 'DBURL', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/[^\s:@/]+:[^\s@/]+@[^\s"'<>]+/gi },
  { type: 'JWT', re: /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g },
  { type: 'APIKEY', re: /\bsk-[\w-]{20,}/g }, // OpenAI (incl. sk-proj-), Anthropic (sk-ant-)
  { type: 'APIKEY', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g }, // AWS access key id
  // The value only, so the "Password:" label stays readable; needs a digit/symbol so
  // UI copy like "Password: Required" is not mistaken for one.
  { type: 'PASSWORD', re: /(?<=\b(?:password|passwd|pwd)\s*[:=]\s*['"]?)(?=[^\s'";,]*[\d!@#$%^&])[^\s'";,]{6,}/gi },
  { type: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { type: 'SSN', re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { type: 'GSTIN', re: /\b(?:0[1-9]|[12]\d|3[0-8])[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/gi },
  { type: 'PAN', re: /\b[A-Z]{5}\d{4}[A-Z]\b/gi },
  { type: 'IFSC', re: /\b[A-Z]{4}0[A-Z0-9]{6}\b/g },
  // Account numbers have no fixed shape: only digits right after an "account no:" /
  // "a/c" label. Before CARD/AADHAAR/PHONE so a labelled number wins an equal-span tie.
  { type: 'BANK', re: /(?<=\b(?:a\/?c|account)(?:\s+(?:number|no\.?))?\s*[:#=-]?\s*)\d[\d -]{7,24}\d\b/gi },
  { type: 'PHONE', re: /\+\d[\d -]{7,14}\d/g }, // international, must start with +
  // 13–19 digit run; Luhn-checked below — stays CARD only if it passes, else dropped
  { type: 'CARD', re: /\b\d(?:[ -]?\d){12,18}\b/g },
  { type: 'AADHAAR', re: /\b\d{4}\s\d{4}\s\d{4}\b/g },
  { type: 'AADHAAR', re: /\b\d{12}\b/g },
  { type: 'PHONE', re: /\b[6-9]\d{4}[\s-]?\d{5}\b/g }, // India mobile, also 98765 43210
  { type: 'PHONE', re: /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g }, // US-style separated
];

// Cheap gate run before detectPiiInText on every page text node (content.js), so a
// scan skips ~99% of them. Every pattern above must get through it — a pattern whose
// sample fails here silently never runs on the page (test/redact.test.cjs checks).
const MAYBE_PII = /@|\d{3}|sk-|AKIA|ASIA|eyJ|PRIVATE KEY|[A-Z]{4}0|passw|pwd/i;

// Fully hidden - the agent never needs the value, only that the field exists (§4.3).
// IFSC is tokenized instead: it is a branch code, and a bank form may need it back.
const REDACT_FULL = new Set([
  'CARD', 'SSN', 'AADHAAR', 'PAN', 'GSTIN',
  'PASSWORD', 'PASSPORT', 'LICENSE', 'BANK', 'ITIN', 'IBAN', 'IMEI',
  'APIKEY', 'JWT', 'DBURL', 'PRIVATEKEY',
  'ENVLINE', 'GENERICKEY', // guard-only, but a value the user must not paste either
]);

/* ---------------------------------------------------------------------------
 * Taxonomy: one source of truth for what a type is called and which bucket it
 * belongs to. The guard dialog's three cards, the privacy log and the screenshot
 * panel labels all read this — before it existed each of them had its own idea of
 * what "PAN" should be called on screen.
 * ------------------------------------------------------------------------- */

const PII_LABELS = {
  EMAIL: 'Email Address', PHONE: 'Phone Number', NAME: 'Name', ADDRESS: 'Address', AGE: 'Age',
  PAN: 'PAN Number', AADHAAR: 'Aadhaar Number', SSN: 'Social Security Number',
  PASSPORT: 'Passport Number', LICENSE: "Driver's License", ITIN: 'ITIN', IMEI: 'IMEI',
  CARD: 'Card Number', BANK: 'Bank Account', IFSC: 'IFSC Code', GSTIN: 'GSTIN', IBAN: 'IBAN',
  PASSWORD: 'Password', APIKEY: 'API Key', JWT: 'Auth Token', DBURL: 'Database URL',
  PRIVATEKEY: 'Private Key', ENVLINE: 'Environment Value', GENERICKEY: 'Credential',
  FILENAME: 'Internal File', CODE: 'Source Code', KEYWORD: 'Internal Keyword',
  // Not text hits — the two rect kinds background.js emits, named here so the
  // privacy log and the inspector describe them the same way as everything else.
  FACE: 'Face', FIELD: 'Sensitive Field',
};

// Three buckets, matching the guard dialog's three cards. Financial identifiers sit
// under `personal` because they identify a person, not a company — `business` is
// company property (code, internal filenames), which is flagged but never swapped.
const PII_CATEGORY = {
  EMAIL: 'personal', PHONE: 'personal', NAME: 'personal', ADDRESS: 'personal', AGE: 'personal',
  PAN: 'personal', AADHAAR: 'personal', SSN: 'personal', PASSPORT: 'personal',
  LICENSE: 'personal', ITIN: 'personal', IMEI: 'personal', CARD: 'personal',
  BANK: 'personal', IFSC: 'personal', GSTIN: 'personal', IBAN: 'personal',
  PASSWORD: 'credentials', APIKEY: 'credentials', JWT: 'credentials', DBURL: 'credentials',
  PRIVATEKEY: 'credentials', ENVLINE: 'credentials', GENERICKEY: 'credentials',
  FILENAME: 'business', CODE: 'business', KEYWORD: 'business',
  FACE: 'personal', FIELD: 'credentials',
};

const CATEGORY_LABELS = {
  personal: 'Personal Information',
  credentials: 'Credentials & Secrets',
  business: 'Business Data',
};

const typeLabel = (type) => PII_LABELS[type] || String(type);
const categoryOf = (type) => PII_CATEGORY[type] || 'personal';

// Counts per bucket, every bucket present so the dialog can show a 0 card.
function categoryCounts(hits) {
  const out = { personal: 0, credentials: 0, business: 0 };
  for (const h of hits || []) out[categoryOf(h.type)] += 1;
  return out;
}

/*
 * Severity, derived from REDACT_FULL rather than a second hand-maintained table:
 * that set already means "the value is never safe to hand over", which is exactly
 * what makes a finding critical. Two levels on purpose — a five-rung severity
 * ladder would be invented precision.
 */
function riskOf(hits) {
  return (hits || []).some((h) => REDACT_FULL.has(h.type)) ? 'CRITICAL' : 'MODERATE';
}

/*
 * maskValue('ABCDE1234F') -> 'AB••••••4F'. Shown in the dialog and stored in the
 * privacy log instead of the real value.
 *
 * The guard runs on AI chat sites; the agent's content script matches <all_urls>,
 * so both can be live in the same tab. captureVisibleTab records *pixels* — a shadow
 * root hides the dialog from querySelectorAll, not from a screenshot. Printing the
 * real value would put it in the frame that goes to Gemini, which is the one thing
 * this project exists to prevent.
 */
function maskValue(value) {
  const s = String(value == null ? '' : value);
  if (s.length <= 4) return '•'.repeat(s.length || 1);
  const keep = s.length <= 8 ? 1 : 2;
  return s.slice(0, keep) + '•'.repeat(Math.max(4, s.length - keep * 2)) + s.slice(-keep);
}

function luhnValid(value) {
  const d = String(value).replace(/\D/g, '');
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = +d[i];
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

// Returns [{type, value, start, end}] sorted by start, non-overlapping (first match wins).
function detectPiiInText(text) {
  if (!text || typeof text !== 'string') return [];
  const hits = [];
  for (const { type, re } of PII_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (type === 'CARD' && !luhnValid(m[0])) continue; // long digit run, not a card
      hits.push({ type, value: m[0], start: m.index, end: m.index + m[0].length });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let cursor = -1;
  for (const h of hits) {
    if (h.start >= cursor) {
      out.push(h);
      cursor = h.end;
    }
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Guard-only layer (HANDOFF.md §16 revisited, §18).
 *
 * Preflight's business rules, ported at last — but kept OUT of detectPiiInText.
 * §16 rejected them because on an ordinary web page `.json`, a `const x =` or a
 * filename fire constantly: the screenshot goes black and the agent loses the page
 * it is meant to be reading. That objection is about the agent's page scan, not
 * about a prompt the user typed into a chat box, which is what these were written
 * for. So the guard calls detectPiiInText + this; the agent calls detectPiiInText
 * alone and its rubric-scored precision is untouched.
 *
 * ENVLINE / GENERICKEY match the *value* only, via lookbehind, the same shape the
 * PASSWORD and BANK rules already use. That keeps the label readable and makes them
 * start at the same offset as a more specific hit (an `sk-` key inside API_KEY=...),
 * so mergeHits' regex-wins-on-tie rule resolves it to APIKEY rather than letting the
 * greedier line-level match swallow it.
 */
const BUSINESS_PATTERNS = [
  { type: 'ENVLINE', re: /(?<=^[ \t]*(?:export\s+)?[A-Z][A-Z0-9_]{2,}\s*=\s*)['"]?[^\s'"]{4,}/gm },
  { type: 'GENERICKEY', re: /(?<=\b(?:api[_-]?key|apikey|secret|token|client[_-]?secret|access[_-]?key)\s*[:=]\s*['"]?)[\w\-./+=]{8,}/gi },
  { type: 'FILENAME', re: /\b[\w-]+\.(?:jsx?|tsx?|py|java|rb|go|rs|php|cs|cpp|sql|sh|env|pem|pfx|key|conf|ini|ya?ml|json|csv|xlsx?|docx?|pptx?|pdf)\b/gi },
  // A construct, not a keyword: "class" or "select" in prose must not trip this.
  { type: 'CODE', re: /^[ \t]*(?:(?:async\s+)?function\s+\w+\s*\(|class\s+\w+[\s{(:]|def\s+\w+\s*\(|(?:import|from)\s+['"\w.{]|(?:const|let|var)\s+\w+\s*=|SELECT\s[\s\S]{1,120}?\sFROM\s\w)/gim },
];

/*
 * Company keywords — Preflight's last unported business rule. It has no default list
 * on purpose: an invented one ("acme", "internal") would either never fire or fire on
 * ordinary words. The user supplies it in the inspector, guard.js caches it here.
 *
 * Compiled once on change rather than per keystroke, because the guard's check has to
 * stay SYNCHRONOUS — preventDefault must run inside the event, before the site's own
 * handler (§17). A detector that awaited a storage read is exactly the design that
 * forced Preflight to block first and decide afterwards.
 */
let keywordRe = null;

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 'Acme Corp, project-nimbus' -> ['Acme Corp', 'project-nimbus']
function parseKeywords(text) {
  return String(text || '')
    .split(/[,\n]/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3); // 2-char "words" match inside ordinary text
}

/*
 * A word boundary only exists next to a word character, so a shared \b(?:…)\b wrapper
 * silently never matches a keyword like "c++" or "(internal)". Anchor each one by its
 * own first/last character instead.
 */
const bounded = (w) => (/^\w/.test(w) ? '\\b' : '') + escapeRe(w) + (/\w$/.test(w) ? '\\b' : '');

// Returns how many keywords are live, so the settings page can say so.
function setBusinessKeywords(words) {
  const list = Array.isArray(words) ? parseKeywords(words.join('\n')) : parseKeywords(words);
  keywordRe = list.length ? new RegExp(list.map(bounded).join('|'), 'gi') : null;
  return list.length;
}

// Same {type,value,start,end} shape as detectPiiInText, same first-match-wins pass.
function detectBusinessInText(text) {
  if (!text || typeof text !== 'string') return [];
  const hits = [];
  const rules = keywordRe
    ? [...BUSINESS_PATTERNS, { type: 'KEYWORD', re: keywordRe }]
    : BUSINESS_PATTERNS;
  for (const { type, re } of rules) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) hits.push({ type, value: m[0], start: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let cursor = -1;
  for (const h of hits) {
    if (h.start >= cursor) {
      out.push(h);
      cursor = h.end;
    }
  }
  return out;
}

/*
 * What the guard runs. Business findings are reported but NOT replaceable: swapping
 * a function signature for [SYNTHETIC_CODE] destroys the prompt the user is trying
 * to send, which is a worse outcome than the warning they just read. `replaceable`
 * is what "Replace with Safe Data" acts on — tokenizeText already takes a hits
 * argument, so this costs nothing.
 */
function inspectPrompt(text) {
  const hits = mergeHits(detectPiiInText(text), detectBusinessInText(text));
  return {
    hits,
    replaceable: hits.filter((h) => categoryOf(h.type) !== 'business'),
    counts: categoryCounts(hits),
    risk: riskOf(hits),
  };
}

/*
 * tokenizeText(text, state) -> redacted string.
 * state = { map: {TOKEN: realValue}, counters: {TYPE: n} } and is mutated in place.
 * Same real value reuses the same token, so EMAIL_1 stays stable across a task.
 */
function tokenizeText(text, state, hits = detectPiiInText(text)) {
  if (!hits.length) return text;
  state.map = state.map || {};
  state.counters = state.counters || {};
  const valueToToken = {};
  for (const [tok, val] of Object.entries(state.map)) valueToToken[val] = tok;

  let out = '';
  let last = 0;
  for (const h of hits) {
    if (!h.value) h.value = text.slice(h.start, h.end);
    out += text.slice(last, h.start);
    // h.token records what this hit actually became. The guard dialog shows it rather
    // than re-deriving the rule — it got that wrong once, promising [SYNTHETIC_PHONE]
    // for a type that is tokenized to PHONE_1.
    if (REDACT_FULL.has(h.type)) {
      h.token = `[SYNTHETIC_${h.type}]`;
    } else if (valueToToken[h.value]) {
      h.token = valueToToken[h.value];
    } else {
      state.counters[h.type] = (state.counters[h.type] || 0) + 1;
      h.token = `${h.type}_${state.counters[h.type]}`;
      state.map[h.token] = h.value;
      valueToToken[h.value] = h.token;
    }
    out += h.token;
    last = h.end;
  }
  out += text.slice(last);
  return out;
}

// resolveTokens('fill EMAIL_1', map) -> 'fill a@b.com'. Used to turn a server
// action value back into the real value locally, just before typing.
function resolveTokens(value, map) {
  if (!value || !map) return value;
  return String(value).replace(/\b[A-Z]+(?:_[A-Z]+)*_\d+\b/g, (t) => (t in map ? map[t] : t));
}

/*
 * toSecrets(text, secrets) -> text with each PII value swapped for SECRET_<key>.
 * For text the *user* wrote (task, standing instructions): unlike page PII, the
 * user wants the agent to use these values, so they go into the local secrets
 * vault instead of being hidden. `secrets` is mutated; an equal value reuses its key.
 */
function toSecrets(text, secrets) {
  if (!text) return text;
  let out = '';
  let last = 0;
  for (const h of detectPiiInText(text)) {
    let key = Object.keys(secrets).find((k) => secrets[k] === h.value);
    if (!key) {
      let n = 1;
      while (`${h.type.toLowerCase()}_${n}` in secrets) n += 1;
      key = `${h.type.toLowerCase()}_${n}`;
      secrets[key] = h.value;
    }
    out += `${text.slice(last, h.start)}SECRET_${key}`;
    last = h.end;
  }
  return out + text.slice(last);
}

/*
 * normalizeSpoken('mail rahul dot sharma at gmail dot com') -> 'mail rahul.sharma@gmail.com'
 *
 * Voice input (popup mic) writes PII the way it is said, and every detector above is
 * shaped for the way it is written: "rahul dot sharma at gmail dot com" is not an EMAIL,
 * "nine eight seven six five four three two one zero" is not a PHONE, so toSecrets would
 * wave both through to the server. This puts the written form back, and runs on the
 * spoken text only (never on what the person typed).
 *
 * Deliberately narrow — three shapes, each needing enough structure that ordinary speech
 * doesn't trip it: an email needs "<word> at <label> dot <label>"; a digit run needs 4+
 * spoken digits in a row; "plus" only becomes "+" directly before a digit.
 */
const SPOKEN_DIGIT = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const SPOKEN_SEP = { dot: '.', underscore: '_', dash: '-', hyphen: '-' };
// Words that commonly sit before a location "at google dot com" in a command, so
// "open the site at google dot com" stays a URL instead of becoming site@google.com.
// ponytail: a stop list, not grammar; add words here if a demo phrase gets mangled.
const NOT_A_MAILBOX = new Set([
  'site', 'website', 'page', 'look', 'looking', 'open', 'go', 'visit', 'me', 'us', 'it', 'them', 'him', 'her',
  'meet', 'be', 'is', 'are', 'am', 'was', 'were', 'here', 'there', 'available', 'found', 'located', 'stay',
  'check', 'see', 'work', 'home', 'login', 'sign', 'signin', 'account', 'profile', 'store', 'shop',
]);

function normalizeSpoken(text) {
  if (!text) return text;
  let s = String(text);

  // "double nine" / "triple five" — only when the next word really is a digit.
  s = s.replace(/\b(double|triple)\s+([a-z]+|\d)\b/gi, (m, k, d) => {
    const v = SPOKEN_DIGIT[d.toLowerCase()] ?? (/^\d$/.test(d) ? d : null);
    return v == null ? m : v.repeat(k.toLowerCase() === 'double' ? 2 : 3);
  });

  // A run of 4+ spoken digits (words or 1-4 digit groups) is a number read aloud.
  const tok = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|\\d{1,4})';
  s = s.replace(new RegExp(`\\b${tok}(?:[\\s,-]+${tok}){3,}\\b`, 'gi'), (run) => run
    .split(/[\s,-]+/)
    .map((t) => SPOKEN_DIGIT[t.toLowerCase()] ?? t)
    .join(''));

  s = s.replace(/\bplus\s+(?=\d)/gi, '+');

  // Email: local part may chain "dot/underscore/dash"; "at the rate (of)" is the usual
  // Indian-English reading of @. The domain needs at least one dot and a letter TLD.
  s = s.replace(
    /\b([a-z0-9]+(?:\s+(?:dot|underscore|dash|hyphen)\s+[a-z0-9]+)*)\s+(?:at the rate(?: of)?|at)\s+([a-z0-9-]+(?:(?:\s+dot\s+|\.)[a-z0-9-]+)*(?:\s+dot\s+|\.)[a-z]{2,})\b/gi,
    (m, local, domain) => {
      const chained = /\s(?:dot|underscore|dash|hyphen)\s/i.test(local);
      if (!chained && NOT_A_MAILBOX.has(local.toLowerCase())) return m;
      return local.replace(/\s+(dot|underscore|dash|hyphen)\s+/gi, (x, w) => SPOKEN_SEP[w.toLowerCase()])
        + '@' + domain.replace(/\s+dot\s+/gi, '.');
    },
  );
  return s;
}

const SENSITIVE_FIELD_RE =
  /pass(word|wd|phrase)?|otp|one[-_ ]?time|\bcvv\b|\bcvc\b|card[-_ ]?(number|num)?|ccnum|\bssn\b|aadhaar|aadhar|passport|\bpin\b|security[-_ ]?code|secret/i;

function isSensitiveFieldName(hay) {
  return !!hay && SENSITIVE_FIELD_RE.test(String(hay));
}

/* ---------------------------------------------------------------------------
 * Local NER (bert-small-pii-detection, run in the offscreen document).
 * Regex catches structured PII; the model catches the contextual classes that
 * no pattern can - names, street addresses, cities.
 * ------------------------------------------------------------------------- */

/*
 * Deliberately a subset of the model's 24 labels. ORGANIZATION / DATE_TIME /
 * URL / TITLE / NRP / IP_ADDRESS / MAC_ADDRESS / COORDINATE fire constantly on
 * ordinary page furniture. Redacting those would tank the precision score AND
 * black out so much of the screenshot that the agent goes blind. Add one back
 * only if you measure that it helps.
 */
const NER_LABEL_MAP = {
  PERSON: 'NAME',
  LOCATION: 'ADDRESS',
  EMAIL_ADDRESS: 'EMAIL',
  PHONE_NUMBER: 'PHONE',
  AGE: 'AGE',
  CREDIT_CARD: 'CARD',
  US_SSN: 'SSN',
  PASSWORD: 'PASSWORD',
  US_PASSPORT: 'PASSPORT',
  US_DRIVER_LICENSE: 'LICENSE',
  US_BANK_NUMBER: 'BANK',
  US_ITIN: 'ITIN',
  IBAN_CODE: 'IBAN',
  IMEI: 'IMEI',
};

const NER_MIN_SCORE = 0.6; // small model, noisy below this

// Model entities -> the same {type,start,end} hit shape detectPiiInText returns.
/*
 * Find a detokenized word back in the original text.
 *
 * The `simple` aggregation returns no character offsets, and its `word` is the
 * tokenizer's reconstruction, not a substring: the model is uncased, so it comes back
 * lowercased, and punctuation gets spaced out ("kunal. gupta @ example. com" for
 * "kunal.gupta@example.com"). A plain indexOf missed every one of those, so nerToHits
 * silently returned nothing even when the model was 0.99 confident — the model looked
 * broken when it was only mislocated.
 *
 * Match on the alphanumerics alone, in order, tolerating case and short runs of
 * separators. `from` keeps repeated entities (two people in one sentence) landing on
 * successive occurrences instead of all on the first.
 */
function locateWord(text, word, from = 0) {
  const chars = String(word).replace(/##/g, '').match(/[A-Za-z0-9]/g);
  if (!chars || !chars.length) return null;
  const re = new RegExp(chars.join('[^A-Za-z0-9]{0,3}'), 'i');
  const m = re.exec(text.slice(from));
  return m ? { start: from + m.index, end: from + m.index + m[0].length } : null;
}

function nerToHits(entities, text, minScore = NER_MIN_SCORE) {
  const out = [];
  let cursor = 0; // only moves forward, so entities stay in document order
  for (const e of entities || []) {
    const label = String(e.entity_group ?? e.entity ?? '').replace(/^[BI]-/, '');
    const type = NER_LABEL_MAP[label];
    if (!type) continue;
    if (typeof e.score === 'number' && e.score < minScore) continue;

    let { start, end } = e;
    if (typeof start !== 'number' || typeof end !== 'number') {
      const at = locateWord(text, e.word || '', cursor) || locateWord(text, e.word || '', 0);
      if (!at) continue;
      ({ start, end } = at);
    }
    if (end > start) {
      out.push({ type, value: '', start, end });
      cursor = Math.max(cursor, end);
    }
  }
  return out;
}

// Union of regex + NER spans. On overlap regex wins: it is Luhn/format checked,
// so it is the more precise signal for the classes it covers.
function mergeHits(regexHits, nerHits) {
  const all = [
    ...regexHits.map((h) => ({ ...h, pri: 0 })),
    ...nerHits.map((h) => ({ ...h, pri: 1 })),
  ].sort((a, b) => a.start - b.start || a.pri - b.pri || (b.end - b.start) - (a.end - a.start));

  const out = [];
  let cursor = -1;
  for (const h of all) {
    if (h.start >= cursor) {
      out.push(h);
      cursor = h.end;
    }
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    detectPiiInText,
    tokenizeText,
    resolveTokens,
    toSecrets,
    normalizeSpoken,
    MAYBE_PII,
    luhnValid,
    isSensitiveFieldName,
    nerToHits,
    locateWord,
    mergeHits,
    NER_LABEL_MAP,
    REDACT_FULL,
    detectBusinessInText,
    setBusinessKeywords,
    parseKeywords,
    inspectPrompt,
    categoryCounts,
    categoryOf,
    typeLabel,
    riskOf,
    maskValue,
    CATEGORY_LABELS,
    PII_CATEGORY,
  };
}
