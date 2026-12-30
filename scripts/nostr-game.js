// THROWHANDS — Nostr two-player core module (PROTOCOL.md §5).
// WP1 scope: core members (constants, randomness, pattern/result logic,
// commit hash + reveal validation). WP2a adds the §5.1–§5.4 state machine:
// parseGameEvent, initialState, applyEvent, applyLocal, settle.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.RPSNostr = factory(); }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var THROWS = { 1: 'rock', 2: 'paper', 3: 'scissors' };
  var EMOJI = { 1: '✊', 2: '✋', 3: '✌️' };
  var HEX64 = /^[0-9a-f]{64}$/;
  var HEX32 = /^[0-9a-f]{32}$/;
  var KEY_TO_THROW = { '1': 1, '2': 2, '3': 3, 'r': 1, 'R': 1, 'p': 2, 'P': 2, 's': 3, 'S': 3 };

  function toHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }

  function randomHex(nBytes) {
    var bytes = new Uint8Array(nBytes);
    globalThis.crypto.getRandomValues(bytes);
    return toHex(bytes);
  }

  function newRoomId() { return randomHex(8); }

  function newSalt() { return randomHex(16); }

  function hasOnlyThrowChars(s) {
    if (typeof s !== 'string') return false;
    for (var i = 0; i < s.length; i++) {
      if (s[i] !== '1' && s[i] !== '2' && s[i] !== '3') return false;
    }
    return true;
  }

  function isValidPattern(p, rounds) {
    if (typeof p !== 'string') return false;
    if (!Number.isInteger(rounds)) return false;
    if (rounds < 1 || rounds > 15) return false;
    if (p.length !== rounds) return false;
    return hasOnlyThrowChars(p);
  }

  function roundResult(a, b) {
    if (!Number.isInteger(a) || a < 1 || a > 3) {
      throw new TypeError('roundResult: throw a must be an integer 1-3');
    }
    if (!Number.isInteger(b) || b < 1 || b > 3) {
      throw new TypeError('roundResult: throw b must be an integer 1-3');
    }
    var d = (a - b + 3) % 3;
    return d === 1 ? 'left' : d === 2 ? 'right' : 'tie';
  }

  function matchResult(pa, pb) {
    if (pa.length === 0 || !hasOnlyThrowChars(pa) || !hasOnlyThrowChars(pb) || pa.length !== pb.length) {
      throw new Error('invalid patterns');
    }
    var rounds = [];
    var leftWins = 0, rightWins = 0, ties = 0;
    for (var i = 0; i < pa.length; i++) {
      var winner = roundResult(Number(pa[i]), Number(pb[i]));
      rounds.push({ left: pa[i], right: pb[i], winner: winner });
      if (winner === 'left') leftWins++;
      else if (winner === 'right') rightWins++;
      else ties++;
    }
    var matchWinner = leftWins > rightWins ? 'left' : rightWins > leftWins ? 'right' : 'draw';
    return { rounds: rounds, leftWins: leftWins, rightWins: rightWins, ties: ties, winner: matchWinner };
  }

  async function commitHash(room, pubkey, pattern, salt) {
    var data = new TextEncoder().encode(`${room}:${pubkey}:${pattern}:${salt}`);
    var digest = await globalThis.crypto.subtle.digest('SHA-256', data);
    return toHex(new Uint8Array(digest));
  }

  async function validateReveal(room, pubkey, commit, reveal) {
    if (!commit || !HEX64.test(commit.hash)) return { ok: false, reason: 'no-commit' };
    if (!isValidPattern(reveal.pattern, commit.rounds)) return { ok: false, reason: 'bad-pattern' };
    if (!HEX32.test(reveal.salt)) return { ok: false, reason: 'bad-salt' };
    var hash = await commitHash(room, pubkey, reveal.pattern, reveal.salt);
    if (hash !== commit.hash) return { ok: false, reason: 'hash-mismatch' };
    return { ok: true, pattern: reveal.pattern };
  }

  // ---- §5 table / §5.2 step 2: event parsing. Never throws. ----

  function parseGameEvent(event, roomId) {
    if (!event || event.kind !== 7777) return null;
    var tags = event.tags;
    if (!Array.isArray(tags)) return null;
    var hasApp = false, hasRoom = false;
    for (var i = 0; i < tags.length; i++) {
      var tag = tags[i];
      if (!Array.isArray(tag) || tag.length < 2) continue;
      if (tag[0] === 'app' && tag[1] === 'nostr-rps') hasApp = true;
      else if (tag[0] === 'room' && tag[1] === roomId) hasRoom = true;
    }
    if (!hasApp || !hasRoom) return null;
    var content;
    try {
      content = JSON.parse(event.content);
    } catch (e) {
      return null;
    }
    if (!content || typeof content !== 'object') return null;
    if (content.v !== 1) return null;
    if (content.room !== roomId) return null;
    if (content.phase !== 'hello' && content.phase !== 'commit' && content.phase !== 'reveal' && content.phase !== 'rematch') return null;
    if (content.phase === 'rematch' && (!Number.isInteger(content.gen) || content.gen < 2)) return null;
    return content;
  }

  // ---- §5.1: initial state shape ----

  function initialState(cfg) {
    return {
      roomId: cfg.roomId,
      myPubkey: cfg.myPubkey,
      myRole: cfg.myRole,
      rounds: cfg.rounds,
      gen: 1,
      opponentPubkey: cfg.opponentPubkey || null,
      phase: 'lobby',
      myRematch: false,
      theirRematch: null,
      theirHello: null,
      theirCommit: null,
      theirReveal: null,
      pendingReveal: null,
      myCommit: null,
      myReveal: null,
      myPattern: null,
      mySalt: null,
      result: null,
      voidReason: null,
      warnings: []
    };
  }

  // ---- §5.3: resetForRematch — a fresh match at the new generation in the
  // SAME room, keeping the opponent's signal so the UI can show who asked.
  function resetForRematch(state, gen) {
    var fresh = initialState({ roomId: state.roomId, myPubkey: state.myPubkey, myRole: state.myRole, rounds: state.rounds, opponentPubkey: state.opponentPubkey });
    fresh.gen = gen;
    return fresh;
  }

  // ---- §5.2: applyEvent, rules 1–7 in order. Pure: same reference when
  // nothing changes, otherwise a shallow clone with a copied warnings array.
  // Never mutates the input. ----

  function applyEvent(state, event) {
    // Rule 1: parse; malformed events are ignored.
    var content = parseGameEvent(event, state.roomId);
    if (content === null) return state;
    // Rule 2: rematch — only from done, bound opponent, explicit next gen.
    if (content.phase === 'rematch') {
      if (state.phase !== 'done') return state;
      if (state.myRole === 'guest') {
        if (event.pubkey !== state.opponentPubkey) return state;
      } else if (state.opponentPubkey !== event.pubkey) {
        return state;
      }
      if (content.gen !== state.gen + 1) return state;
      var rematched = { ...state, theirRematch: content };
      if (state.myRematch) return resetForRematch(rematched, content.gen);
      return rematched;
    }
    // Rule 3: terminal phases are final for game events.
    if (state.phase === 'done' || state.phase === 'void') return state;
    // Rule 4: generation gate — old-generation stragglers are ignored.
    var gen = typeof content.gen === 'number' ? content.gen : 1;
    if (gen !== state.gen) return state;
    // Rule 5: own echoes are ignored.
    if (event.pubkey === state.myPubkey) return state;
    // Rule 6: seat binding.
    if (state.myRole === 'guest') {
      if (event.pubkey !== state.opponentPubkey) return state;
    } else if (state.opponentPubkey) {
      // Bound host: only the opponent's pubkey is accepted.
      if (event.pubkey !== state.opponentPubkey) {
        if (content.phase === 'hello') {
          return { ...state, warnings: [...state.warnings, 'another player tried to join'] };
        }
        return state;
      }
    } else {
      // Unbound host: only a guest hello may reach rule 7 (which enforces
      // rounds and emits the 'rounds mismatch' warning before binding);
      // commit/reveal before binding are ignored.
      if (content.phase !== 'hello' || content.role !== 'guest') {
        return state;
      }
    }
    // Rule 7: hello.
    if (content.phase === 'hello') {
      var opposite = state.myRole === 'host' ? 'guest' : 'host';
      if (content.role !== opposite) return state;
      if (content.rounds !== state.rounds) {
        return { ...state, warnings: [...state.warnings, 'rounds mismatch'] };
      }
      if (state.theirHello) return state;
      var next = { ...state, theirHello: content, opponentPubkey: event.pubkey, warnings: [...state.warnings] };
      if (state.phase === 'lobby') next.phase = 'ready';
      return next;
    }
    // Rule 8: commit.
    if (content.phase === 'commit') {
      if (content.rounds !== state.rounds || !HEX64.test(content.hash)) return state;
      if (state.theirCommit) {
        // First commit received wins locally; warn once on a different hash.
        if (state.theirCommit.hash !== content.hash &&
            state.warnings.indexOf('conflicting commit') === -1) {
          return { ...state, warnings: [...state.warnings, 'conflicting commit'] };
        }
        return state;
      }
      var nextCommit = { ...state, theirCommit: content, warnings: [...state.warnings] };
      if (state.myCommit) nextCommit.phase = 'reveal';
      if (state.pendingReveal) {
        nextCommit.theirReveal = state.pendingReveal;
        nextCommit.pendingReveal = null;
      }
      return nextCommit;
    }
    // Rule 9: reveal.
    if (typeof content.pattern !== 'string' || !HEX32.test(content.salt)) return state;
    if (state.theirReveal) return state;
    if (state.theirCommit) {
      return { ...state, theirReveal: content, warnings: [...state.warnings] };
    }
    // Relay reordering tolerance: hold it until the commit arrives.
    return { ...state, pendingReveal: content, warnings: [...state.warnings] };
  }

  // ---- §5.3: applyLocal. Same purity rule as applyEvent. ----

  function applyLocal(state, action) {
    if (!action || typeof action !== 'object') return state;
    if (action.type === 'lock') {
      if (state.phase !== 'ready') return state;
      if (!isValidPattern(action.pattern, state.rounds)) return state;
      if (!HEX64.test(action.hash)) return state;
      if (!HEX32.test(action.salt)) return state;
      return {
        ...state,
        myCommit: { v: 1, phase: 'commit', room: state.roomId, rounds: state.rounds, hash: action.hash, gen: state.gen },
        myPattern: action.pattern,
        mySalt: action.salt,
        phase: state.theirCommit ? 'reveal' : 'committed',
        warnings: [...state.warnings]
      };
    }
    if (action.type === 'reveal') {
      if (state.phase !== 'reveal' || state.myReveal) return state;
      return {
        ...state,
        myReveal: { v: 1, phase: 'reveal', room: state.roomId, pattern: state.myPattern, salt: state.mySalt, gen: state.gen },
        warnings: [...state.warnings]
      };
    }
    if (action.type === 'rematch') {
      if (state.phase !== 'done' || state.myRematch) return state;
      var rematchState = { ...state, myRematch: true, warnings: [...state.warnings] };
      if (rematchState.theirRematch) return resetForRematch(rematchState, rematchState.theirRematch.gen);
      return rematchState;
    }
    if (action.type === 'timeout') {
      if (state.phase === 'done' || state.phase === 'void') return state;
      return { ...state, phase: 'void', voidReason: 'timeout', warnings: [...state.warnings] };
    }
    return state;
  }

  // ---- §5.4: settle. Async + pure; left is always the host. ----

  async function settle(state) {
    if (state.phase !== 'reveal' || !state.myReveal || !state.theirReveal) return state;
    var v = await validateReveal(state.roomId, state.opponentPubkey, state.theirCommit, state.theirReveal);
    if (!v.ok) {
      return { ...state, phase: 'void', voidReason: 'bad-reveal', warnings: [...state.warnings] };
    }
    var isHost = state.myRole === 'host';
    var hostPattern = isHost ? state.myPattern : state.theirReveal.pattern;
    var guestPattern = isHost ? state.theirReveal.pattern : state.myPattern;
    var hostPubkey = isHost ? state.myPubkey : state.opponentPubkey;
    var guestPubkey = isHost ? state.opponentPubkey : state.myPubkey;
    return {
      ...state,
      result: { ...matchResult(hostPattern, guestPattern), hostPubkey: hostPubkey, guestPubkey: guestPubkey },
      phase: 'done',
      warnings: [...state.warnings]
    };
  }

  var api = {
    THROWS: THROWS,
    EMOJI: EMOJI,
    HEX64: HEX64,
    HEX32: HEX32,
    KEY_TO_THROW: KEY_TO_THROW,
    randomHex: randomHex,
    newRoomId: newRoomId,
    newSalt: newSalt,
    isValidPattern: isValidPattern,
    roundResult: roundResult,
    matchResult: matchResult,
    commitHash: commitHash,
    validateReveal: validateReveal,
    parseGameEvent: parseGameEvent,
    initialState: initialState,
    applyEvent: applyEvent,
    applyLocal: applyLocal,
    settle: settle
  };
  return api;
});
