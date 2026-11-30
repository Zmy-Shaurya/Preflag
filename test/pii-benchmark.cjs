// PII benchmark for the pattern layer (detectPiiInText): labelled samples -> recall / precision.
// Run:  node test/pii-benchmark.cjs
// Synthetic data only. Each sample lists the PII it really contains; anything else the
// detector reports is a false positive. Samples the detector is known to miss (landline and
// bracketed phones, hyphenated Aadhaar, passport, UPI, Google/GitHub keys) are kept ON PURPOSE
// so the recall figure is not flattered. Names and addresses come from the NER model and are
// not measured here. Not a *.test.cjs file, so `node --test` does not run it.
const path = require('path');
const { detectPiiInText } = require(path.join(__dirname, '..', 'extension', 'src', 'redact.js'));

const S = [
  // --- emails
  ['Contact: rahul.sharma@gmail.com for queries', [['EMAIL', 'rahul.sharma@gmail.com']]],
  ['Send the invoice to accounts@kaveritrust.co.in today', [['EMAIL', 'accounts@kaveritrust.co.in']]],
  ['Reply-To: priya_n+alerts@outlook.com', [['EMAIL', 'priya_n+alerts@outlook.com']]],
  ['Mail: a.k.verma@iitb.ac.in', [['EMAIL', 'a.k.verma@iitb.ac.in']]],
  // --- phones
  ['Mobile: +91 98450 12376', [['PHONE', '+91 98450 12376']]],
  ['Call 9876543210 after 6pm', [['PHONE', '9876543210']]],
  ['Alt no. 87654 32109', [['PHONE', '87654 32109']]],
  ['US office: 415-555-0132', [['PHONE', '415-555-0132']]],
  ['Helpline (022) 2345 6789', [['PHONE', '(022) 2345 6789']]],            // landline with parens
  ['Phone: +1 (415) 555-0199', [['PHONE', '+1 (415) 555-0199']]],
  // --- PAN / Aadhaar / GSTIN / passport
  ['PAN: BXKPM4721Q', [['PAN', 'BXKPM4721Q']]],
  ['my pan is crvps8034l please verify', [['PAN', 'crvps8034l']]],
  ['Aadhaar 3847 2915 6023 linked', [['AADHAAR', '3847 2915 6023']]],
  ['UID 556104389172', [['AADHAAR', '556104389172']]],
  ['Aadhaar: 7294-8816-3405', [['AADHAAR', '7294-8816-3405']]],             // hyphenated
  ['GSTIN 27ABCDE1234F1Z5 registered in Maharashtra', [['GSTIN', '27ABCDE1234F1Z5']]],
  ['GST no: 29AKZPI4821K1Z3', [['GSTIN', '29AKZPI4821K1Z3']]],
  ['Passport No: R4829175', [['PASSPORT', 'R4829175']]],                     // no regex rule
  // --- bank
  ['Account No: 50100234567891 at Indiranagar', [['BANK', '50100234567891']]],
  ['A/c 60200987654321', [['BANK', '60200987654321']]],
  ['IFSC SBIN0001234', [['IFSC', 'SBIN0001234']]],
  ['Branch code HDFC0000240', [['IFSC', 'HDFC0000240']]],
  ['Pay to UPI rahul.s@okhdfcbank', [['UPI', 'rahul.s@okhdfcbank']]],        // UPI id
  // --- cards
  ['Card: 4111 1111 1111 1111 exp 08/29', [['CARD', '4111 1111 1111 1111']]],
  ['Visa 4532015112830366', [['CARD', '4532015112830366']]],
  ['Mastercard 5555-5555-5555-4444', [['CARD', '5555-5555-5555-4444']]],
  ['Amex 3782 822463 10005', [['CARD', '3782 822463 10005']]],
  // --- SSN
  ['SSN 123-45-6789', [['SSN', '123-45-6789']]],
  // --- secrets
  ['OPENAI_KEY sk-proj-4fA9xQ7mZ2pL8vN4bR6tY1wE', [['APIKEY', 'sk-proj-4fA9xQ7mZ2pL8vN4bR6tY1wE']]],
  ['aws id AKIAIOSFODNN7EXAMPLE', [['APIKEY', 'AKIAIOSFODNN7EXAMPLE']]],
  ['maps key AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY', [['APIKEY', 'AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY']]],
  ['token ghp_16C7e42F292c6912E7710c838347Ae178B4a', [['APIKEY', 'ghp_16C7e42F292c6912E7710c838347Ae178B4a']]],
  ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX2hlcmU', [['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX2hlcmU']]],
  ['DATABASE_URL=postgres://admin:S3cret!@db.internal:5432/app', [['DBURL', 'postgres://admin:S3cret!@db.internal:5432/app']]],
  ['password: Hunter@42', [['PASSWORD', 'Hunter@42']]],
  ['temporary pwd = Kt2026x9', [['PASSWORD', 'Kt2026x9']]],
  // --- mixed sentences
  ['Rohan (rohan.mehta@example.com, +91 99001 23456) paid with 4111 1111 1111 1111',
    [['EMAIL', 'rohan.mehta@example.com'], ['PHONE', '+91 99001 23456'], ['CARD', '4111 1111 1111 1111']]],
  ['KYC: PAN AKZPI4821K, Aadhaar 4821 7730 5196, IFSC KTBK0001234',
    [['PAN', 'AKZPI4821K'], ['AADHAAR', '4821 7730 5196'], ['IFSC', 'KTBK0001234']]],

  // --- negatives: look like PII, are not
  ['Order #4839201756 shipped on 12/09/2026', []],
  ['Total: ₹3,48,210.55 (incl. GST 18%)', []],
  ['Flight AI 2024 departs 06:45, gate 12', []],
  ['Tracking ID 1Z999AA10123456784', []],
  ['Version 2.14.3 released on 2026-09-12', []],
  ['Call us toll-free at 1800 180 1234', []],
  ['Invoice INV-2026-000481 dated 30 Sep 2026', []],
  ['Pincode 560038, Karnataka', []],
  ['Password: Required', []],
  ['Enter your email address below', []],
  ['Card ending 1111 will be charged', []],
  ['Serial number 1234 5678 9012 3456 0000', []],
  ['ISBN 978-3-16-148410-0', []],
  ['Population 1,40,00,00,000 (2026 est.)', []],
  ['Build hash 9f86d081884c7d659a2feaa0c55ad015', []],
  ['Use the class name ABCDE in the stylesheet', []],
  ['Room 1204, Tower B, 3rd floor', []],
  ['Coordinates 12.9716, 77.5946', []],
  ['Download report_q3_final.pdf', []],
  ['Meeting at 10:30 with the design team', []],
];

let tp = 0, fp = 0, fn = 0;
const miss = [], wrong = [];
for (const [text, gold] of S) {
  const hits = detectPiiInText(text).map((h) => ({ type: h.type, val: text.slice(h.start, h.end) }));
  const used = new Set();
  for (const [t, v] of gold) {
    const i = hits.findIndex((h, k) => !used.has(k) && (h.val.includes(v) || v.includes(h.val)) && h.val.length >= v.length * 0.8);
    if (i >= 0) { used.add(i); tp++; } else { fn++; miss.push(`${t}: ${v}`); }
  }
  hits.forEach((h, k) => { if (!used.has(k)) { fp++; wrong.push(`${h.type}: "${h.val}" in "${text}"`); } });
}
const total = tp + fn;
console.log(`samples ${S.length} · labelled PII ${total} · negatives ${S.filter((s) => !s[1].length).length}`);
console.log(`TP ${tp}  FN ${fn}  FP ${fp}`);
console.log(`recall ${(100 * tp / total).toFixed(1)}%  precision ${(100 * tp / (tp + fp)).toFixed(1)}%`);
console.log('missed:', miss);
console.log('false positives:', wrong);

// speed: scan a realistic ~40 KB page of mixed text
const page = S.map((s) => s[0]).join('. ').repeat(20);
const t0 = process.hrtime.bigint();
for (let r = 0; r < 50; r++) detectPiiInText(page);
const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 50;
console.log(`scan ${(page.length / 1024).toFixed(0)} KB in ${ms.toFixed(1)} ms`);
