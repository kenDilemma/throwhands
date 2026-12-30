// THROWHANDS WP2b — end-to-end reducer simulation (T1–T18).
// Two (and more) players exchange REAL signed events (finalizeEvent with
// fixed test keys) through applyEvent / applyLocal / settle, exercising
// PROTOCOL.md §3 wire format and §5.2–§5.4 reducer behavior.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const RPSNostr = require('../scripts/nostr-game.js');
const B2SNostr = require('./load-nostr.cjs');

const { finalizeEvent, getPublicKey } = B2SNostr;
const { initialState, applyEvent, applyLocal, settle, commitHash } = RPSNostr;

// ---- Fixtures: fixed 32-byte secret keys, one room, one clock ----

const ROOM = '0123456789abcdef';
const ROUNDS = 3;
const SALT_A = 'a'.repeat(32); // host salt
const SALT_B = 'b'.repeat(32); // guest salt

function fixedSk(lastByte) {
  const k = new Uint8Array(32);
  k[31] = lastByte;
  return k;
}
const hostSk = fixedSk(1);
const guestSk = fixedSk(2);
const thirdSk = fixedSk(3);
const fourthSk = fixedSk(4);
const hostPub = getPublicKey(hostSk);
const guestPub = getPublicKey(guestSk);
const thirdPub = getPublicKey(thirdSk);
const fourthPub = getPublicKey(fourthSk);

let clock = 1700000000; // created_at strictly increases across every event

function mkEvent(sk, contentObj, targetPubkey) {
  return finalizeEvent({
    kind: 7777,
    created_at: clock++,
    tags: [['app', 'nostr-rps'], ['room', ROOM], ['p', targetPubkey]],
    content: JSON.stringify(contentObj)
  }, sk);
}

// content builders per PROTOCOL.md §3 (v:1 everywhere, room echo)
const helloContent = (role, rounds) => ({ v: 1, phase: 'hello', room: ROOM, role, rounds });
const commitContent = (hash, rounds) => ({ v: 1, phase: 'commit', room: ROOM, rounds, hash });
const revealContent = (pattern, salt) => ({ v: 1, phase: 'reveal', room: ROOM, pattern, salt });

// hello p-tag is the host pubkey (host p-tags itself, guest p-tags host).
// Optional gen: a rematched generation publishes hello with gen = current gen.
const mkHello = (sk, role, rounds = ROUNDS, gen) =>
  mkEvent(sk, gen === undefined ? helloContent(role, rounds) : { ...helloContent(role, rounds), gen }, hostPub);
const mkCommit = (sk, hash, target, rounds = ROUNDS) => mkEvent(sk, commitContent(hash, rounds), target);
const mkReveal = (sk, pattern, salt, target) => mkEvent(sk, revealContent(pattern, salt), target);
function mkRematch(sk, gen, target) {
  return mkEvent(sk, { v: 1, phase: 'rematch', room: ROOM, gen: gen }, target);
}

const freshHost = (rounds = ROUNDS) =>
  initialState({ roomId: ROOM, myPubkey: hostPub, myRole: 'host', rounds });
const freshGuest = (rounds = ROUNDS) =>
  initialState({ roomId: ROOM, myPubkey: guestPub, myRole: 'guest', rounds, opponentPubkey: hostPub });

// format-valid 64-hex for tests that only need the shape, not a real commit
const hex64 = (c) => c.repeat(64);

function deepFreeze(obj) {
  Object.freeze(obj);
  for (const value of Object.values(obj)) {
    if (value !== null && typeof value === 'object') deepFreeze(value);
  }
  return obj;
}

// Minimal honest two-player run through to a settled 'done' state (host/guest).
async function quickDone() {
  const hostHash = await commitHash(ROOM, hostPub, '123', SALT_A);
  const guestHash = await commitHash(ROOM, guestPub, '231', SALT_B);
  let host = applyEvent(freshHost(), mkHello(guestSk, 'guest'));
  let guest = applyEvent(freshGuest(), mkHello(hostSk, 'host'));
  host = applyLocal(host, { type: 'lock', hash: hostHash, pattern: '123', salt: SALT_A });
  guest = applyLocal(guest, { type: 'lock', hash: guestHash, pattern: '231', salt: SALT_B });
  host = applyEvent(host, mkCommit(guestSk, guestHash, hostPub));
  guest = applyEvent(guest, mkCommit(hostSk, hostHash, guestPub));
  host = applyLocal(host, { type: 'reveal' });
  guest = applyLocal(guest, { type: 'reveal' });
  host = applyEvent(host, mkReveal(guestSk, '231', SALT_B, hostPub));
  guest = applyEvent(guest, mkReveal(hostSk, '123', SALT_A, guestPub));
  return { hostDone: await settle(host), guestDone: await settle(guest) };
}

// ---- T1: initialState shapes ----

test('T1 initialState shapes: host lobby/unbound, guest lobby with preset opponent', () => {
  const host = freshHost();
  assert.equal(host.phase, 'lobby');
  assert.equal(host.opponentPubkey, null);

  const guest = freshGuest();
  assert.equal(guest.phase, 'lobby');
  assert.equal(guest.opponentPubkey, hostPub);
});

// ---- T2: hello exchange ----

test('T2 hellos exchanged: both sides reach ready with theirHello set', () => {
  const guest = applyEvent(freshGuest(), mkHello(hostSk, 'host'));
  assert.equal(guest.phase, 'ready');
  assert.equal(guest.theirHello.role, 'host');
  assert.equal(guest.theirHello.rounds, ROUNDS);

  const host = applyEvent(freshHost(), mkHello(guestSk, 'guest'));
  assert.equal(host.phase, 'ready');
  assert.equal(host.opponentPubkey, guestPub);
  assert.equal(host.theirHello.role, 'guest');
  assert.equal(host.theirHello.rounds, ROUNDS);
});

// ---- T3: own echo ----

test('T3 own-echo: event signed by own key returns the same reference', () => {
  const host = freshHost();
  const next = applyEvent(host, mkHello(hostSk, 'guest')); // host's own key
  assert.equal(next, host);
  assert.equal(next.phase, 'lobby');
});

// ---- T4: rounds mismatch ----

test('T4 rounds mismatch: unbound host warns and stays in lobby', () => {
  const host = freshHost(); // rounds 3
  const next = applyEvent(host, mkHello(guestSk, 'guest', 5));
  assert.equal(next.phase, 'lobby');
  assert.equal(next.opponentPubkey, null);
  assert.ok(next.warnings.includes('rounds mismatch'));
});

// ---- T5: role mismatch ----

test('T5 role mismatch: hello carrying the wrong role is ignored', () => {
  // Unbound host receives a role 'host' hello (signed by the third player).
  const host = freshHost();
  assert.equal(applyEvent(host, mkHello(thirdSk, 'host')), host);

  // Guest receives a role 'guest' hello from the host pubkey.
  const guest = freshGuest();
  assert.equal(applyEvent(guest, mkHello(hostSk, 'guest')), guest);
});

// ---- T6: pre-binding commit ----

test('T6 pre-binding commit: unbound host ignores it, seat stays unbound', () => {
  const host = freshHost();
  const next = applyEvent(host, mkCommit(guestSk, hex64('c'), hostPub));
  assert.equal(next, host);
  assert.equal(next.opponentPubkey, null);
  assert.equal(next.phase, 'lobby');
});

// ---- T7: first-bind wins ----

test('T7 first-bind wins: third player binds, fourth player is warned off', () => {
  const host = freshHost();
  const bound = applyEvent(host, mkHello(thirdSk, 'guest'));
  assert.equal(bound.phase, 'ready');
  assert.equal(bound.opponentPubkey, thirdPub);

  const intruder = applyEvent(bound, mkHello(fourthSk, 'guest'));
  assert.ok(intruder.warnings.includes('another player tried to join'));
  assert.equal(intruder.opponentPubkey, thirdPub);
  assert.equal(intruder.theirHello, bound.theirHello); // still the third's hello
});

// ---- T8: guest ignores wrong pubkey ----

test('T8 guest ignores a hello and a commit signed by a non-link pubkey', () => {
  const guest = freshGuest();
  assert.equal(applyEvent(guest, mkHello(thirdSk, 'guest')), guest);
  assert.equal(applyEvent(guest, mkCommit(thirdSk, hex64('c'), hostPub)), guest);
});

// ---- T9: lock gating ----

test('T9 lock gating: lobby and bad pattern rejected; valid lock sets myCommit', async () => {
  const lobby = freshHost();
  const lockAction = { type: 'lock', hash: hex64('c'), pattern: '123', salt: SALT_A };
  assert.equal(applyLocal(lobby, lockAction), lobby); // lobby: refused

  const ready = applyEvent(lobby, mkHello(guestSk, 'guest'));
  assert.equal(
    applyLocal(ready, { type: 'lock', hash: hex64('c'), pattern: '124', salt: SALT_A }),
    ready
  ); // pattern '124' invalid for rounds 3

  const hash = await commitHash(ROOM, hostPub, '123', SALT_A);
  const locked = applyLocal(ready, { type: 'lock', hash, pattern: '123', salt: SALT_A });
  assert.equal(locked.phase, 'committed'); // theirCommit null
  assert.deepEqual(locked.myCommit, { v: 1, phase: 'commit', room: ROOM, rounds: ROUNDS, hash, gen: 1 });
  assert.equal(locked.myPattern, '123');
  assert.equal(locked.mySalt, SALT_A);
  assert.equal(locked.theirCommit, null);

  // theirCommit present -> lock lands in 'reveal'
  const withTheirs = applyEvent(locked, mkCommit(guestSk, hex64('c'), hostPub));
  assert.equal(withTheirs.theirCommit !== null, true);
  const locked2 = applyLocal(withTheirs, { type: 'lock', hash, pattern: '123', salt: SALT_A });
  assert.equal(locked2.phase, 'reveal');
});

// ---- T10: commit exchange ----

test('T10 commit exchange: opponent commit flips phase to reveal on both sides', async () => {
  const hostHash = await commitHash(ROOM, hostPub, '123', SALT_A);
  const guestHash = await commitHash(ROOM, guestPub, '231', SALT_B);

  const hostCommitted = applyLocal(
    applyEvent(freshHost(), mkHello(guestSk, 'guest')),
    { type: 'lock', hash: hostHash, pattern: '123', salt: SALT_A }
  );
  assert.equal(hostCommitted.phase, 'committed');
  const hostReveal = applyEvent(hostCommitted, mkCommit(guestSk, guestHash, hostPub));
  assert.equal(hostReveal.phase, 'reveal');

  const guestCommitted = applyLocal(
    applyEvent(freshGuest(), mkHello(hostSk, 'host')),
    { type: 'lock', hash: guestHash, pattern: '231', salt: SALT_B }
  );
  assert.equal(guestCommitted.phase, 'committed');
  const guestReveal = applyEvent(guestCommitted, mkCommit(hostSk, hostHash, guestPub));
  assert.equal(guestReveal.phase, 'reveal');
});

// ---- T11: double commit ----

test('T11 double-commit: exactly one "conflicting commit" warning, first hash wins', () => {
  const hash1 = hex64('c');
  const hash2 = hex64('d');
  const hash3 = hex64('e');

  let guest = applyEvent(freshGuest(), mkHello(hostSk, 'host'));
  guest = applyEvent(guest, mkCommit(hostSk, hash1, guestPub));
  assert.equal(guest.theirCommit.hash, hash1);

  const conflict2 = applyEvent(guest, mkCommit(hostSk, hash2, guestPub));
  assert.equal(conflict2.warnings.filter((w) => w === 'conflicting commit').length, 1);
  assert.equal(conflict2.theirCommit.hash, hash1);

  const conflict3 = applyEvent(conflict2, mkCommit(hostSk, hash3, guestPub));
  assert.equal(conflict3.warnings.filter((w) => w === 'conflicting commit').length, 1);
  assert.equal(conflict3.theirCommit.hash, hash1);
});

// ---- T12: reveal before commit (relay reordering) ----

test('T12 reveal before commit: held as pendingReveal, attached when commit lands', () => {
  const guest = applyEvent(freshGuest(), mkHello(hostSk, 'host'));
  const withReveal = applyEvent(guest, mkReveal(hostSk, '123', SALT_A, guestPub));
  assert.equal(withReveal.theirReveal, null);
  assert.notEqual(withReveal.pendingReveal, null);
  assert.equal(withReveal.pendingReveal.pattern, '123');

  const afterCommit = applyEvent(withReveal, mkCommit(hostSk, hex64('c'), guestPub));
  assert.equal(afterCommit.theirReveal, withReveal.pendingReveal); // same content carried over
  assert.equal(afterCommit.pendingReveal, null);
});

// ---- T13: reveal gating ----

test('T13 reveal gating: only allowed in phase reveal', async () => {
  const hostHash = await commitHash(ROOM, hostPub, '123', SALT_A);
  const committed = applyLocal(
    applyEvent(freshHost(), mkHello(guestSk, 'guest')),
    { type: 'lock', hash: hostHash, pattern: '123', salt: SALT_A }
  );
  assert.equal(committed.phase, 'committed');
  assert.equal(applyLocal(committed, { type: 'reveal' }), committed);
  assert.equal(committed.myReveal, null);

  const revealPhase = applyEvent(committed, mkCommit(guestSk, hex64('c'), hostPub));
  assert.equal(revealPhase.phase, 'reveal');
  const revealed = applyLocal(revealPhase, { type: 'reveal' });
  assert.deepEqual(revealed.myReveal, {
    v: 1, phase: 'reveal', room: ROOM, pattern: '123', salt: SALT_A, gen: 1
  });
});

// ---- T14: full happy path ----

test('T14 full happy path: hello -> lock -> commit -> reveal -> settle -> done', async () => {
  const hostHash = await commitHash(ROOM, hostPub, '123', SALT_A);
  const guestHash = await commitHash(ROOM, guestPub, '231', SALT_B);

  let host = freshHost();
  let guest = freshGuest();
  host = applyEvent(host, mkHello(guestSk, 'guest'));
  guest = applyEvent(guest, mkHello(hostSk, 'host'));
  host = applyLocal(host, { type: 'lock', hash: hostHash, pattern: '123', salt: SALT_A });
  guest = applyLocal(guest, { type: 'lock', hash: guestHash, pattern: '231', salt: SALT_B });
  host = applyEvent(host, mkCommit(guestSk, guestHash, hostPub));
  guest = applyEvent(guest, mkCommit(hostSk, hostHash, guestPub));
  host = applyLocal(host, { type: 'reveal' });
  guest = applyLocal(guest, { type: 'reveal' });
  host = applyEvent(host, mkReveal(guestSk, '231', SALT_B, hostPub));
  guest = applyEvent(guest, mkReveal(hostSk, '123', SALT_A, guestPub));

  const hostDone = await settle(host);
  const guestDone = await settle(guest);

  assert.equal(hostDone.phase, 'done');
  assert.equal(hostDone.result.winner, 'right');
  assert.equal(hostDone.result.hostPubkey, hostPub);
  assert.equal(hostDone.result.guestPubkey, guestPub);
  assert.equal(guestDone.phase, 'done');
  assert.equal(guestDone.result.winner, 'right');
  assert.equal(guestDone.result.hostPubkey, hostPub);
  assert.equal(guestDone.result.guestPubkey, guestPub);

  assert.equal(hostDone.result.rounds.length, 3);
  assert.equal(hostDone.result.leftWins, 0);
  assert.equal(hostDone.result.rightWins, 3);
  const hostPattern = '123'; // left is always the host
  const guestPattern = '231';
  for (let i = 0; i < 3; i++) {
    assert.equal(hostDone.result.rounds[i].left, hostPattern[i]);
    assert.equal(hostDone.result.rounds[i].right, guestPattern[i]);
  }
  assert.equal(guestDone.result.rounds.length, 3);
  assert.equal(guestDone.result.leftWins, 0);
  assert.equal(guestDone.result.rightWins, 3);
});

// ---- T15: cheat ----

test('T15 cheat: reveal that does not match the commit voids the match', async () => {
  // Host side: guest committed pattern '231' but reveals '111'.
  const hostHash = await commitHash(ROOM, hostPub, '123', SALT_A);
  const guestHash = await commitHash(ROOM, guestPub, '231', SALT_B);

  let host = applyEvent(freshHost(), mkHello(guestSk, 'guest'));
  host = applyLocal(host, { type: 'lock', hash: hostHash, pattern: '123', salt: SALT_A });
  host = applyEvent(host, mkCommit(guestSk, guestHash, hostPub));
  host = applyLocal(host, { type: 'reveal' });
  host = applyEvent(host, mkReveal(guestSk, '111', SALT_B, hostPub)); // cheat
  const hostVoid = await settle(host);
  assert.equal(hostVoid.phase, 'void');
  assert.equal(hostVoid.voidReason, 'bad-reveal');

  // Mirror: the guest's own state also voids on the same bad reveal content.
  // (The reducer never lets a player ingest its own reveal event — rule 3
  // own-echo — so the bad reveal is delivered on the opponent's key here.)
  let guest = applyEvent(freshGuest(), mkHello(hostSk, 'host'));
  guest = applyLocal(guest, { type: 'lock', hash: guestHash, pattern: '231', salt: SALT_B });
  guest = applyEvent(guest, mkCommit(hostSk, hostHash, guestPub));
  guest = applyLocal(guest, { type: 'reveal' });
  guest = applyEvent(guest, mkReveal(hostSk, '111', SALT_B, guestPub));
  const guestVoid = await settle(guest);
  assert.equal(guestVoid.phase, 'void');
  assert.equal(guestVoid.voidReason, 'bad-reveal');
});

// ---- T16: timeout ----

test('T16 timeout: voids a live match, ignored once done', async () => {
  const ready = applyEvent(freshHost(), mkHello(guestSk, 'guest'));
  const voided = applyLocal(ready, { type: 'timeout' });
  assert.equal(voided.phase, 'void');
  assert.equal(voided.voidReason, 'timeout');

  const { hostDone } = await quickDone();
  assert.equal(hostDone.phase, 'done');
  assert.equal(applyLocal(hostDone, { type: 'timeout' }), hostDone);
});

// ---- T17: purity ----

test('T17 purity: a deep-frozen state is never mutated by applyEvent/applyLocal', () => {
  const ready = deepFreeze(applyEvent(freshHost(), mkHello(guestSk, 'guest')));

  // A relevant event (guest commit) and a relevant action (lock): both must
  // return new objects; the frozen input must survive untouched (the module
  // is strict mode, so any mutation attempt would throw).
  const withCommit = applyEvent(ready, mkCommit(guestSk, hex64('c'), hostPub));
  const locked = applyLocal(ready, { type: 'lock', hash: hex64('c'), pattern: '123', salt: SALT_A });

  assert.equal(ready.phase, 'ready'); // unchanged
  assert.equal(ready.theirCommit, null);
  assert.equal(ready.myCommit, null);
  assert.equal(ready.warnings.length, 0);
  assert.notEqual(withCommit, ready);
  assert.notEqual(locked, ready);
  assert.equal(withCommit.theirCommit.hash, hex64('c'));
  assert.deepEqual(locked.myCommit, { v: 1, phase: 'commit', room: ROOM, rounds: ROUNDS, hash: hex64('c'), gen: 1 });
});

// ---- T18: terminal states ----

test('T18 terminal: events ignored on done, lock ignored on void', async () => {
  const { hostDone } = await quickDone();
  assert.equal(hostDone.phase, 'done');
  assert.equal(applyEvent(hostDone, mkHello(guestSk, 'guest')), hostDone);
  assert.equal(applyEvent(hostDone, mkCommit(guestSk, hex64('c'), hostPub)), hostDone);
  assert.equal(applyEvent(hostDone, mkReveal(guestSk, '231', SALT_B, hostPub)), hostDone);

  const voided = applyLocal(applyEvent(freshHost(), mkHello(guestSk, 'guest')), { type: 'timeout' });
  assert.equal(voided.phase, 'void');
  assert.equal(applyLocal(voided, { type: 'lock', hash: hex64('c'), pattern: '123', salt: SALT_A }), voided);
});

// ---- T19: full rematch happy path ----

test('T19 rematch happy path: both signals reset the same room to a fresh gen-2 match', async () => {
  const { hostDone, guestDone } = await quickDone();

  // Both press "Run it back": each holds myRematch and waits for the other.
  let host = applyLocal(hostDone, { type: 'rematch' });
  let guest = applyLocal(guestDone, { type: 'rematch' });
  assert.equal(host.phase, 'done');
  assert.equal(host.myRematch, true);
  assert.equal(host.theirRematch, null);
  assert.equal(guest.phase, 'done');
  assert.equal(guest.myRematch, true);
  assert.equal(guest.theirRematch, null);

  // The guest's rematch event reaches the waiting host: reset to gen 2.
  host = applyEvent(host, mkRematch(guestSk, 2, hostPub));
  assert.equal(host.phase, 'lobby');
  assert.equal(host.gen, 2);
  assert.equal(host.theirRematch, null); // stale signal cleared on reset
  assert.equal(host.opponentPubkey, guestPub); // preserved across the reset
  assert.equal(host.theirHello, null);
  assert.equal(host.myCommit, null);

  // The host's rematch event reaches the waiting guest: reset to gen 2 too.
  guest = applyEvent(guest, mkRematch(hostSk, 2, guestPub));
  assert.equal(guest.phase, 'lobby');
  assert.equal(guest.gen, 2);
  assert.equal(guest.theirRematch, null); // stale signal cleared on reset
  assert.equal(guest.opponentPubkey, hostPub);
  assert.equal(guest.theirHello, null);
  assert.equal(guest.myCommit, null);

  // Fresh gen-2 hellos bind both sides again -> ready, commits still null.
  host = applyEvent(host, mkHello(guestSk, 'guest', ROUNDS, 2));
  guest = applyEvent(guest, mkHello(hostSk, 'host', ROUNDS, 2));
  assert.equal(host.phase, 'ready');
  assert.equal(guest.phase, 'ready');
  assert.equal(host.myCommit, null);
  assert.equal(host.theirCommit, null);
  assert.equal(guest.myCommit, null);
  assert.equal(guest.theirCommit, null);
});

// ---- T20: single press waits ----

test('T20 single press waits: done stays done until the opponent signals', async () => {
  const { hostDone } = await quickDone();
  const host = applyLocal(hostDone, { type: 'rematch' });
  assert.equal(host.phase, 'done');
  assert.equal(host.myRematch, true);
  assert.equal(host.theirRematch, null);
  assert.equal(host.gen, 1);
});

// ---- T21: opponent signal triggers reset while waiting ----

test('T21 opponent rematch event while waiting triggers the reset', async () => {
  const { hostDone } = await quickDone();
  const waiting = applyLocal(hostDone, { type: 'rematch' }); // T20 state: pressed, gen 1
  const reset = applyEvent(waiting, mkRematch(guestSk, 2, hostPub));
  assert.equal(reset.phase, 'lobby');
  assert.equal(reset.gen, 2);
  assert.equal(reset.theirRematch, null); // stale signal cleared on reset
  assert.equal(reset.myRematch, false); // fresh state, the press is already honored
  assert.equal(reset.opponentPubkey, guestPub);
});

// ---- T22: generation gate ----

test('T22 generation gate: an old-gen commit is ignored, a gen-2 hello binds', async () => {
  const { hostDone } = await quickDone();
  let host = applyLocal(hostDone, { type: 'rematch' });
  host = applyEvent(host, mkRematch(guestSk, 2, hostPub)); // fresh gen-2 lobby
  assert.equal(host.gen, 2);
  assert.equal(host.phase, 'lobby');

  // Old-generation straggler: a commit without gen defaults to 1 -> ignored.
  assert.equal(applyEvent(host, mkCommit(guestSk, hex64('c'), hostPub)), host);

  // A gen-2 hello from the bound opponent is accepted.
  const ready = applyEvent(host, mkHello(guestSk, 'guest', ROUNDS, 2));
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.theirHello.gen, 2);
});

// ---- T23: rematch validity ----

test('T23 rematch validity: wrong gen, wrong phase, and unbound host all ignore it', async () => {
  const { hostDone } = await quickDone();

  // (a) gen 3 while the room is at gen 1: not the next generation.
  assert.equal(applyEvent(hostDone, mkRematch(guestSk, 3, hostPub)), hostDone);

  // (b) rematch before done: ignored.
  const ready = applyEvent(freshHost(), mkHello(guestSk, 'guest'));
  assert.equal(ready.phase, 'ready');
  assert.equal(applyEvent(ready, mkRematch(guestSk, 2, hostPub)), ready);

  // (c) A done host with no opponent bound ignores a third player's rematch.
  // (Normal play always binds before done, so the unbound-done state is
  // constructed directly to exercise the binding branch.)
  const unboundDone = { ...hostDone, opponentPubkey: null };
  assert.equal(applyEvent(unboundDone, mkRematch(thirdSk, 2, hostPub)), unboundDone);
});

// ---- T24: rematch purity ----

test('T24 rematch purity: deep-frozen done state survives the local press and the opponent event', async () => {
  const { hostDone } = await quickDone();
  const frozen = deepFreeze(hostDone);

  const pressed = deepFreeze(applyLocal(frozen, { type: 'rematch' }));
  assert.equal(frozen.phase, 'done');
  assert.equal(frozen.myRematch, false);
  assert.equal(frozen.theirRematch, null);
  assert.equal(pressed.myRematch, true);

  const reset = applyEvent(pressed, mkRematch(guestSk, 2, hostPub));
  assert.equal(frozen.phase, 'done'); // inputs unchanged
  assert.equal(frozen.myRematch, false);
  assert.equal(pressed.myRematch, true);
  assert.equal(reset.phase, 'lobby');
  assert.equal(reset.gen, 2);
});

// ---- T25: double press ----

test('T25 double rematch press: the second press returns the same reference', async () => {
  const { hostDone } = await quickDone();
  const pressed = applyLocal(hostDone, { type: 'rematch' });
  assert.equal(pressed.phase, 'done');
  assert.equal(pressed.myRematch, true);
  assert.equal(pressed.theirRematch, null);

  const again = applyLocal(pressed, { type: 'rematch' });
  assert.equal(again, pressed); // myRematch already held, no theirRematch -> no reset, no error
  assert.equal(again.phase, 'done');
});