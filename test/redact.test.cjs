const test = require('node:test');
const assert = require('node:assert/strict');
const { detectPiiInText, tokenizeText, resolveTokens, luhnValid, isSensitiveFieldName } =
  require('../extension/src/redact.js');

test('luhn accepts a valid card, rejects a bad one', () => {
  assert.equal(luhnValid('4242 4242 4242 4242'), true);
  assert.equal(luhnValid('1234 5678 9012 3456'), false);
});

test('detects email, ssn, indian phone', () => {
  const types = detectPiiInText('mail a.b+x@c.co, SSN 123-45-6789, call +919876543210').map((h) => h.type);
  assert.ok(types.includes('EMAIL'));
  assert.ok(types.includes('SSN'));
  assert.ok(types.includes('PHONE'));
});

test('12-digit non-card group is Aadhaar, not card', () => {
  const hits = detectPiiInText('uid 1234 5678 9012');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].type, 'AADHAAR');
});

test('email tokenizes reversibly and stably; card is fully redacted', () => {
  const state = { map: {}, counters: {} };
  const out = tokenizeText('from a@b.com to a@b.com card 4242424242424242', state);
  assert.match(out, /EMAIL_1.*EMAIL_1/);
  assert.match(out, /\[SYNTHETIC_CARD\]/);
  assert.equal(state.map.EMAIL_1, 'a@b.com');
  assert.equal(resolveTokens('reply to EMAIL_1', state.map), 'reply to a@b.com');
});

test('sensitive field name matching', () => {
  assert.equal(isSensitiveFieldName('user_password'), true);
  assert.equal(isSensitiveFieldName('otp-input'), true);
  assert.equal(isSensitiveFieldName('cardNumber'), true);
  assert.equal(isSensitiveFieldName('username'), false);
});

const { nerToHits, mergeHits } = require('../extension/src/redact.js');

test('NER labels map to token types, unmapped ones are dropped', () => {
  const text = 'Rahul Sharma works at Acme Corp in Mumbai';
  const hits = nerToHits([
    { entity_group: 'PERSON', score: 0.95, start: 0, end: 12 },
    { entity_group: 'ORGANIZATION', score: 0.99, start: 22, end: 31 },
    { entity_group: 'LOCATION', score: 0.91, start: 35, end: 41 },
  ], text);
  assert.deepEqual(hits.map((h) => h.type), ['NAME', 'ADDRESS']); // ORG deliberately ignored
});

test('NER hits below the score threshold are dropped', () => {
  assert.equal(nerToHits([{ entity_group: 'PERSON', score: 0.2, start: 0, end: 5 }], 'Rahul').length, 0);
});

test('NER hits without offsets fall back to locating the word', () => {
  const hits = nerToHits([{ entity_group: 'PERSON', score: 0.9, word: 'Sharma' }], 'call Sharma now');
  assert.deepEqual(hits[0], { type: 'NAME', value: '', start: 5, end: 11 });
});

test('regex wins over NER on an overlapping span', () => {
  const text = 'card 4242424242424242 here';
  const regex = detectPiiInText(text);
  const ner = nerToHits([{ entity_group: 'PHONE_NUMBER', score: 0.9, start: 5, end: 21 }], text);
  const merged = mergeHits(regex, ner);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].type, 'CARD');
});

test('non-overlapping regex and NER spans both survive, in order', () => {
  const text = 'Rahul Sharma a@b.com';
  const merged = mergeHits(
    detectPiiInText(text),
    nerToHits([{ entity_group: 'PERSON', score: 0.9, start: 0, end: 12 }], text),
  );
  assert.deepEqual(merged.map((h) => h.type), ['NAME', 'EMAIL']);
});

test('a NER name tokenizes reversibly; a password span is fully redacted', () => {
  const state = { map: {}, counters: {} };
  const text = 'Rahul Sharma / hunter2';
  const hits = mergeHits([], nerToHits([
    { entity_group: 'PERSON', score: 0.9, start: 0, end: 12 },
    { entity_group: 'PASSWORD', score: 0.9, start: 15, end: 22 },
  ], text));
  const out = tokenizeText(text, state, hits);
  assert.equal(out, 'NAME_1 / [SYNTHETIC_PASSWORD]');
  assert.equal(state.map.NAME_1, 'Rahul Sharma');
  assert.equal(resolveTokens('mail NAME_1', state.map), 'mail Rahul Sharma');
  assert.equal(Object.values(state.map).includes('hunter2'), false); // never stored
});

// --- Patterns ported from Preflight (HANDOFF.md §16) ------------------------
const { MAYBE_PII, toSecrets } = require('../extension/src/redact.js');

const PORTED = [
  ['PRIVATEKEY', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'],
  ['DBURL', 'postgresql://admin:Password123@prod-db.company.com:5432/app'],
  ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl'],
  ['APIKEY', 'key sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8t'],
  ['APIKEY', 'AKIAIOSFODNN7EXAMPLE'],
  ['PASSWORD', 'password: hunter2xyz'],
  ['GSTIN', '27ABCDE1234F1Z5'],
  ['PAN', 'pan abcde1234f'],
  ['IFSC', 'HDFC0CAGSBK'],
  ['BANK', 'A/c No: 123456789012'],
  ['PHONE', 'call 98765 43210'],
];

test('each ported pattern fires alone and gets past the page prefilter', () => {
  for (const [type, sample] of PORTED) {
    assert.ok(MAYBE_PII.test(sample), `${type} sample would be skipped by MAYBE_PII`);
    assert.deepEqual(detectPiiInText(sample).map((h) => h.type), [type], sample);
  }
});

test('ported patterns stay quiet on ordinary page copy', () => {
  for (const text of [
    'Password: Required', // UI copy, not a password
    'postgres://localhost:5432/app', // no credentials in it
    'task-management-software-guide-2024',
    'Enter your account number below',
  ]) assert.deepEqual(detectPiiInText(text), [], text);
});

test('a labelled account number or password hides the value, not the label', () => {
  const pairs = (t) => detectPiiInText(t).map(({ type, value }) => [type, value]);
  assert.deepEqual(pairs('Account Number: 1234 5678 9012'), [['BANK', '1234 5678 9012']]);
  assert.deepEqual(pairs('password = "Summer2024!"'), [['PASSWORD', 'Summer2024!']]);
});

test('multi-word token types resolve too', () => {
  assert.equal(resolveTokens('acct BANK_ACCOUNT_1', { BANK_ACCOUNT_1: '42' }), 'acct 42');
});

test('PII the user typed moves into the secrets vault, reusing existing keys', () => {
  const secrets = { mail: 'a@b.com' };
  assert.equal(
    toSecrets('mail a@b.com, PAN ABCDE1234F, call 98765 43210', secrets),
    'mail SECRET_mail, PAN SECRET_pan_1, call SECRET_phone_1',
  );
  assert.deepEqual(secrets, { mail: 'a@b.com', pan_1: 'ABCDE1234F', phone_1: '98765 43210' });
  assert.equal(toSecrets('open the pricing page', {}), 'open the pricing page');
});

/*
 * The `simple` aggregation the offscreen model runs under returns NO character
 * offsets, and its `word` is the tokenizer's reconstruction: lowercased (the model is
 * uncased) with punctuation spaced out. The old indexOf fallback matched none of that,
 * so every entity was discarded and the model looked broken while scoring 0.99.
 * These pin the fallback.
 */
const { locateWord } = require('../extension/src/redact.js'); // nerToHits is imported above
const noOffsets = (group, word, score = 0.99) => ({ entity_group: group, word, score });

test('a lowercased model word still locates in the original mixed-case text', () => {
  const text = 'Kunal Gupta lives in Bengaluru.';
  const hits = nerToHits([noOffsets('PERSON', 'kunal gupta')], text);
  assert.deepEqual(hits.map((h) => [h.type, text.slice(h.start, h.end)]), [['NAME', 'Kunal Gupta']]);
});

test('a detokenized word with spaced punctuation locates too', () => {
  const text = 'Contact kunal.gupta@example.com today';
  const hits = nerToHits([noOffsets('EMAIL_ADDRESS', 'kunal. gupta @ example. com')], text);
  assert.deepEqual(hits.map((h) => text.slice(h.start, h.end)), ['kunal.gupta@example.com']);
});

test('repeated entities land on successive occurrences, not all on the first', () => {
  const text = 'Priya Sharma met Priya Sharma';
  const hits = nerToHits([noOffsets('PERSON', 'priya sharma'), noOffsets('PERSON', 'priya sharma')], text);
  assert.equal(hits.length, 2);
  assert.notEqual(hits[0].start, hits[1].start);
});

test('explicit offsets are still trusted, and a word that is absent is dropped', () => {
  const text = 'Ravi Kumar';
  assert.deepEqual(
    nerToHits([{ entity_group: 'PERSON', start: 0, end: 4, score: 0.9 }], text),
    [{ type: 'NAME', value: '', start: 0, end: 4 }],
  );
  assert.deepEqual(nerToHits([noOffsets('PERSON', 'nobody here')], text), []);
});

test('locateWord ignores separators but will not match across unrelated text', () => {
  assert.deepEqual(locateWord('call 98765 43210 now', '98765 43210'), { start: 5, end: 16 });
  // Single separators are bridged on purpose (that is how "kunal gupta" finds
  // "Kunal Gupta"); a gap longer than 3 non-alphanumerics is not.
  assert.deepEqual(locateWord('a b c d', 'abcd'), { start: 0, end: 7 });
  assert.equal(locateWord('ab                cd', 'abcd'), null);
});

/* ---------------------------------------------------------------------------
 * Guard-only layer + taxonomy (HANDOFF.md §18).
 * ------------------------------------------------------------------------- */

const {
  inspectPrompt, detectBusinessInText, maskValue, categoryOf, riskOf, categoryCounts,
} = require('../extension/src/redact.js');

test('a fully-redacted value names its kind and stays unresolvable', () => {
  const state = { map: {}, counters: {} };
  const out = tokenizeText('pan ABCDE1234F', state);
  assert.equal(out, 'pan [SYNTHETIC_PAN]');
  // The whole point: resolveTokens needs a trailing _<digits>, so this can never be
  // turned back into a real value the way EMAIL_1 can.
  assert.equal(resolveTokens(out, state.map), out);
  assert.equal(Object.keys(state.map).length, 0);
});

test('masking keeps a value recognisable without leaking it', () => {
  assert.equal(maskValue('rdmzp1555m'), 'rd••••••5m');
  assert.equal(maskValue('a@b.co'), 'a••••o');
  assert.equal(maskValue('abc'), '•••');
  assert.equal(maskValue(''), '•');
  // the middle is really gone, not just styled over
  for (const v of ['rdmzp1555m', '4242424242424242', 'sk-abcdefghij123456']) {
    assert.equal(maskValue(v).includes(v.slice(2, -2)), false);
  }
});

test('business rules fire on a prompt but never enter the agent path', () => {
  const prompt = 'see config.yaml\nfunction load() {\n  const k = 1;\n}';
  assert.deepEqual(detectBusinessInText(prompt).map((h) => h.type).sort(), ['CODE', 'CODE', 'FILENAME']);
  // detectPiiInText is what content.js runs over page text — it must stay quiet here,
  // or an ordinary page with a code sample goes black and the agent loses the page.
  assert.deepEqual(detectPiiInText(prompt), []);
});

test('business rules stay quiet on ordinary prose', () => {
  const prose = 'We select the best class of service, and import goods from abroad.';
  assert.deepEqual(detectBusinessInText(prose), []);
});

test('a specific credential beats the generic line rule that contains it', () => {
  const hits = inspectPrompt('API_KEY=sk-abcdefghij1234567890xy').hits;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].type, 'APIKEY'); // not ENVLINE — the lookbehind makes them tie, PII wins
});

test('inspectPrompt buckets, scores and marks what is replaceable', () => {
  const found = inspectPrompt('mail a@b.com, pan ABCDE1234F, see report.pdf');
  assert.deepEqual(found.counts, { personal: 2, credentials: 0, business: 1 });
  assert.equal(found.risk, 'CRITICAL'); // PAN is in REDACT_FULL
  // Business findings are reported but not swapped: replacing a filename or a
  // function signature destroys the prompt the person is trying to send.
  assert.deepEqual(found.replaceable.map((h) => h.type), ['EMAIL', 'PAN']);
  assert.equal(categoryOf('FILENAME'), 'business');
});

test('risk drops when nothing is irreversibly sensitive', () => {
  assert.equal(inspectPrompt('mail a@b.com').risk, 'MODERATE');
  assert.equal(riskOf([]), 'MODERATE');
});

test('agent rect kinds bucket too, so the privacy log can count them', () => {
  // background.js logs kinds ('face', 'field') through this same map.
  assert.deepEqual(
    categoryCounts([{ type: 'FACE' }, { type: 'FIELD' }, { type: 'EMAIL' }]),
    { personal: 2, credentials: 1, business: 0 },
  );
});

const { setBusinessKeywords, parseKeywords } = require('../extension/src/redact.js');

test('company keywords are off until the user supplies a list', () => {
  assert.deepEqual(detectBusinessInText('Acme Corp roadmap'), []);
  assert.equal(setBusinessKeywords('Acme Corp, project-nimbus, ai'), 2); // 'ai' too short to be safe
  assert.deepEqual(detectBusinessInText('Acme Corp roadmap').map((h) => h.value), ['Acme Corp']);
  assert.equal(setBusinessKeywords(''), 0);
  assert.deepEqual(detectBusinessInText('Acme Corp roadmap'), []); // clearing really clears
});

test('a keyword matches as a whole word, and survives regex punctuation', () => {
  setBusinessKeywords('c++ (beta), Acme Corp');
  // A shared \b(?:...)\b wrapper silently never matches 'c++' — the boundary has to be
  // anchored per keyword, by its own first and last character.
  assert.deepEqual(
    detectBusinessInText('our c++ (beta) build at Acme Corp').map((h) => h.value),
    ['c++ (beta)', 'Acme Corp'],
  );
  assert.deepEqual(detectBusinessInText('acmecorporation'), []); // not a substring match
  setBusinessKeywords('');
});

test('a keyword is Business Data: counted, flagged, never auto-replaced', () => {
  setBusinessKeywords('Acme Corp');
  const found = inspectPrompt('Acme Corp roadmap, mail a@b.com');
  assert.deepEqual(found.counts, { personal: 1, credentials: 0, business: 1 });
  assert.deepEqual(found.replaceable.map((h) => h.type), ['EMAIL']);
  // ...and the agent's page scan still never sees it.
  assert.deepEqual(detectPiiInText('Acme Corp roadmap'), []);
  setBusinessKeywords('');
});

test('keyword parsing splits on commas and newlines, trims, drops the too-short', () => {
  assert.deepEqual(parseKeywords('Acme Corp,\n  project-x ,ai,\n\n'), ['Acme Corp', 'project-x']);
  assert.deepEqual(parseKeywords(''), []);
  assert.deepEqual(parseKeywords(null), []);
});

test('tokenizeText records what each hit actually became', () => {
  // The guard dialog previews this rather than re-deriving the rule. It got that
  // wrong once, promising [SYNTHETIC_PHONE] for a type that tokenizes to PHONE_1.
  const hits = detectPiiInText('pan ABCDE1234F, phone 7011623111, mail a@b.com, again a@b.com');
  tokenizeText('pan ABCDE1234F, phone 7011623111, mail a@b.com, again a@b.com', { map: {}, counters: {} }, hits);
  assert.deepEqual(hits.map((h) => h.token),
    ['[SYNTHETIC_PAN]', 'PHONE_1', 'EMAIL_1', 'EMAIL_1']); // same value reuses its token
});

test('a business hit gets no token, which is how the dialog knows not to promise one', () => {
  setBusinessKeywords('Acme Corp');
  const found = inspectPrompt('Acme Corp, mail a@b.com');
  tokenizeText('Acme Corp, mail a@b.com', { map: {}, counters: {} }, found.replaceable);
  const byType = Object.fromEntries(found.hits.map((h) => [h.type, h.token]));
  assert.equal(byType.EMAIL, 'EMAIL_1');
  assert.equal(byType.KEYWORD, undefined);
  setBusinessKeywords('');
});
