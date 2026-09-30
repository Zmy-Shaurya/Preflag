const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSpoken, toSecrets } = require('../extension/src/redact.js');

test('spoken email becomes a written one', () => {
  assert.equal(normalizeSpoken('mail rahul dot sharma at gmail dot com'), 'mail rahul.sharma@gmail.com');
  assert.equal(normalizeSpoken('send to r underscore s at iitd dot ac dot in'), 'send to r_s@iitd.ac.in');
  assert.equal(normalizeSpoken('use kunal at the rate yahoo dot co dot in'), 'use kunal@yahoo.co.in');
  assert.equal(normalizeSpoken('priya at gmail.com please'), 'priya@gmail.com please');
});

test('spoken digits become a number', () => {
  assert.equal(normalizeSpoken('call nine eight seven six five four three two one zero'), 'call 9876543210');
  assert.equal(normalizeSpoken('phone 9 8 7 6 5 4 3 2 1 0'), 'phone 9876543210');
  assert.equal(normalizeSpoken('dial plus nine one double nine eight seven six five four three two one'), 'dial +919987654321');
});

test('ordinary commands are left alone', () => {
  for (const s of [
    'open the site at google dot com',
    'look at the repositories tab',
    'book two tickets for three people',
    'meet at noon',
    'double check the form',
    'search flights from Delhi to Mumbai at 5 pm',
  ]) assert.equal(normalizeSpoken(s), s, s);
});

// The point of it: after normalizing, the vault catches what voice would have leaked.
test('normalized speech is caught by toSecrets', () => {
  const secrets = {};
  const out = toSecrets(normalizeSpoken('fill email rahul dot sharma at gmail dot com and phone nine eight seven six five four three two one zero'), secrets);
  assert.equal(out, 'fill email SECRET_email_1 and phone SECRET_phone_1');
  assert.deepEqual(Object.values(secrets).sort(), ['9876543210', 'rahul.sharma@gmail.com']);
  // and without normalizing, both would have gone to the server verbatim
  assert.equal(toSecrets('rahul dot sharma at gmail dot com', {}), 'rahul dot sharma at gmail dot com');
});
