// THROWHANDS WP1 — core unit tests + crypto vectors.
// Covers every vector in PROTOCOL.md §10 items 1-8.
// Expected hashes/ids are computed INDEPENDENTLY with node:crypto,
// never with the module under test.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const RPSNostr = require('../scripts/nostr-game.js');
const B2SNostr = require('./load-nostr.cjs');

const {
  isValidPattern, roundResult, matchResult,
  randomHex, newRoomId, newSalt, commitHash, validateReveal
} = RPSNostr;

// §10.1 — isValidPattern
test('§10.1 isValidPattern vectors', () => {
  assert.equal(isValidPattern('1231223', 7), true);
  assert.equal(isValidPattern('124', 3), false);
  assert.equal(isValidPattern('123', 2), false);
  assert.equal(isValidPattern('', 1), false);
  assert.equal(isValidPattern(123, 3), false); // not a string
  assert.equal(isValidPattern('123', 0), false);
  assert.equal(isValidPattern('123', 16), false);
});

// §10.2 — roundResult: all 9 combos + TypeError
test('§10.2 roundResult all 9 combos', () => {
  assert.equal(roundResult(1, 1), 'tie');
  assert.equal(roundResult(1, 2), 'right');
  assert.equal(roundResult(1, 3), 'left');
  assert.equal(roundResult(2, 1), 'left');
  assert.equal(roundResult(2, 2), 'tie');
  assert.equal(roundResult(2, 3), 'right');
  assert.equal(roundResult(3, 1), 'right');
  assert.equal(roundResult(3, 2), 'left');
  assert.equal(roundResult(3, 3), 'tie');
});

test('§10.2 roundResult throws TypeError for non-1-3 ints', () => {
  assert.throws(() => roundResult(0, 1), TypeError);
  assert.throws(() => roundResult(1, 4), TypeError);
  assert.throws(() => roundResult(1.5, 2), TypeError);
  assert.throws(() => roundResult('1', 2), TypeError);
});

// §10.3 — matchResult
test('§10.3 matchResult vectors', () => {
  const r1 = matchResult('123', '231');
  assert.equal(r1.winner, 'right');
  assert.equal(r1.rightWins, 3);
  assert.equal(r1.leftWins, 0);
  assert.equal(r1.ties, 0);
  assert.equal(r1.rounds.length, 3);
  assert.deepEqual(r1.rounds, [
    { left: '1', right: '2', winner: 'right' },
    { left: '2', right: '3', winner: 'right' },
    { left: '3', right: '1', winner: 'right' }
  ]);

  const r2 = matchResult('111', '333');
  assert.equal(r2.winner, 'left');
  assert.equal(r2.leftWins, 3);
  assert.equal(r2.rightWins, 0);
  assert.equal(r2.rounds.length, 3);

  const r3 = matchResult('1212', '1212');
  assert.equal(r3.ties, 4);
  assert.equal(r3.winner, 'draw');
  assert.equal(r3.leftWins, 0);
  assert.equal(r3.rightWins, 0);

  const invalid = (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message, 'invalid patterns');
    return true;
  };
  assert.throws(() => matchResult('12', '231'), invalid); // unequal lengths
  assert.throws(() => matchResult('14', '23'), invalid);  // bad char '4'
  assert.throws(() => matchResult('', ''), invalid);      // empty patterns (review hardening)
});

// §10.4 — commitHash vs independent node:crypto sha256
test('§10.4 commitHash equals independent sha256', async () => {
  const room = '0123456789abcdef';
  const pubkey = 'f'.repeat(64);
  const salt = '00112233445566778899aabbccddeeff';
  const expected = createHash('sha256')
    .update(`${room}:${pubkey}:123:${salt}`, 'utf8')
    .digest('hex');
  const got = await commitHash(room, pubkey, '123', salt);
  assert.equal(got, expected);
  assert.match(got, /^[0-9a-f]{64}$/);
});

// §10.5 — validateReveal: happy path + all four failure reasons, in order
test('§10.5 validateReveal vectors', async () => {
  const room = '0123456789abcdef';
  const pubkey = 'f'.repeat(64);
  const salt = '00112233445566778899aabbccddeeff';
  const hash = createHash('sha256')
    .update(`${room}:${pubkey}:123:${salt}`, 'utf8')
    .digest('hex');
  const commit = { v: 1, phase: 'commit', room, rounds: 3, hash };

  // happy path
  assert.deepEqual(
    await validateReveal(room, pubkey, commit, { pattern: '123', salt }),
    { ok: true, pattern: '123' }
  );
  // tampered pattern -> hash-mismatch
  assert.deepEqual(
    await validateReveal(room, pubkey, commit, { pattern: '321', salt }),
    { ok: false, reason: 'hash-mismatch' }
  );
  // bad salt
  assert.deepEqual(
    await validateReveal(room, pubkey, commit, { pattern: '123', salt: 'zz'.repeat(16) }),
    { ok: false, reason: 'bad-salt' }
  );
  // bad pattern (rounds 3)
  assert.deepEqual(
    await validateReveal(room, pubkey, commit, { pattern: '124', salt }),
    { ok: false, reason: 'bad-pattern' }
  );
  // no commit
  assert.deepEqual(
    await validateReveal(room, pubkey, {}, { pattern: '123', salt }),
    { ok: false, reason: 'no-commit' }
  );
  // order: no-commit checked before anything else
  assert.deepEqual(
    await validateReveal(room, pubkey, {}, { pattern: '124', salt: 'zz' }),
    { ok: false, reason: 'no-commit' }
  );
  // order: bad-pattern checked before bad-salt
  assert.deepEqual(
    await validateReveal(room, pubkey, commit, { pattern: '124', salt: 'zz'.repeat(16) }),
    { ok: false, reason: 'bad-pattern' }
  );
});

// §10.6 — NIP-19 npub vector + decode round-trip
test('§10.6 npubEncode vector and round-trip', () => {
  const pubkey = '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d';
  const npub = B2SNostr.nip19.npubEncode(pubkey);
  assert.equal(npub, 'npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6');
  const decoded = B2SNostr.nip19.decode(npub);
  assert.equal(decoded.type, 'npub');
  assert.equal(decoded.data, pubkey);
});

// §10.7 — event id computed independently with node:crypto; verifyEvent
test('§10.7 finalizeEvent id independence and verifyEvent', () => {
  const sk = new Uint8Array(32); // all 0 except last byte = 1
  sk[31] = 1;
  const ev = B2SNostr.finalizeEvent({
    kind: 7777,
    created_at: 1700000000,
    tags: [['app', 'nostr-rps'], ['room', '0123456789abcdef']],
    content: '{"v":1}'
  }, sk);

  const expectedId = createHash('sha256')
    .update(JSON.stringify([0, ev.pubkey, 1700000000, 7777, ev.tags, ev.content]))
    .digest('hex');
  assert.equal(ev.id, expectedId);
  assert.equal(B2SNostr.verifyEvent(ev), true);

  // Independent copy via JSON round-trip (like a relay-delivered event).
  // The vendored bundle caches a per-object verdict under a symbol key that
  // finalizeEvent stamps; a shallow copy would inherit that cache.
  const tampered = JSON.parse(JSON.stringify(ev));
  tampered.content = '{"v":2}';
  assert.equal(B2SNostr.verifyEvent(tampered), false);
});

// §10.8 — randomHex / newRoomId / newSalt formats
test('§10.8 randomHex, newRoomId, newSalt formats', () => {
  const h = randomHex(8);
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.notEqual(h, randomHex(8)); // two calls differ
  assert.match(newRoomId(), /^[0-9a-f]{16}$/);
  assert.equal(newRoomId().length, 16);
  assert.match(newSalt(), /^[0-9a-f]{32}$/);
  assert.equal(newSalt().length, 32);
});
