// THROWHANDS — browser-only Nostr network wrapper (PROTOCOL.md §6).
// Global `Net`, built on the vendored nostr-tools bundle (global `B2SNostr`).
// Browser only: no module.exports. The secret key is never logged or exposed
// beyond being returned from identity().
(function (root) {
  'use strict';

  var RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];
  var SK_KEY = 'nostr-rps-sk';
  var HEX16 = /^[0-9a-f]{16}$/;
  var HEX64 = /^[0-9a-f]{64}$/;
  var ROUNDS_RE = /^(?:[1-9]|1[0-5])$/;
  var POS_INT_RE = /^[1-9][0-9]*$/;

  // Guard: the vendored bundle must be loaded before this module is used.
  function nostr() {
    var n = root.B2SNostr;
    if (!n) throw new Error('Nostr unavailable');
    return n;
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
    return out;
  }

  function hexToBytes(hex) {
    var bytes = new Uint8Array(hex.length / 2);
    for (var i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    return bytes;
  }

  // ---- §6: identity. Ephemeral per tab; sessionStorage keeps it across
  // refreshes. Never logs or exposes the sk beyond returning it. ----

  function identity() {
    var n = nostr();
    var store = null;
    try { store = root.sessionStorage; } catch (e) { store = null; }
    if (!store) throw new Error('Nostr unavailable');
    var stored = store.getItem(SK_KEY);
    if (stored) {
      var sk = hexToBytes(stored);
      return { sk: sk, pubkey: n.getPublicKey(sk) };
    }
    var fresh = n.generateSecretKey();
    store.setItem(SK_KEY, bytesToHex(fresh));
    return { sk: fresh, pubkey: n.getPublicKey(fresh) };
  }

  function pool() {
    var n = nostr();
    return new n.SimplePool();
  }

  // ---- §6: event template. Tags in the fixed §3 order. ----

  function buildTemplate(roomId, contentObj, targetPubkey) {
    return {
      kind: 7777,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['app', 'nostr-rps'], ['room', roomId], ['p', targetPubkey]],
      content: JSON.stringify(contentObj)
    };
  }

  // ---- §6: publish. Signs the template, pushes to ALL relays, resolves with
  // the signed event on the FIRST relay that accepts. Rejects only when every
  // relay fails or 4000 ms elapse; the timer is cleared once settled (no leak).
  // pool.publish(relays, event) returns one promise per relay (confirmed in
  // the vendored bundle); rejections may be strings, so they are counted. ----

  function publish(poolArg, relays, template, sk) {
    var n = nostr();
    var event = n.finalizeEvent(template, sk);
    var attempts = poolArg.publish(relays, event);
    return new Promise(function (resolve, reject) {
      var settled = false;
      var failures = 0;
      var total = attempts.length;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('publish timed out after 4000 ms'));
      }, 4000);
      function onOneRelayOk() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(event);
      }
      function onOneRelayFail() {
        if (settled) return;
        failures += 1;
        if (failures >= total) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('all relays rejected the event'));
        }
      }
      for (var i = 0; i < total; i++) {
        Promise.resolve(attempts[i]).then(onOneRelayOk, onOneRelayFail);
      }
    });
  }

  // ---- §6 + §4: subscribe. Filter per §3; the wrapper dedupes by id,
  // requires verifyEvent and the freshness window, then calls onEvent.
  // onStatus(connectedRelayCount) every 2000 ms from pool.listConnectionStatus().
  // pool.subscribe(relays, filter, handlers) is the bundle's signature (the
  // same single filter is applied to every deduplicated relay); it returns an
  // object with close().
  // authorPubkey (optional, guest only): opens a SECOND subscription filtered
  // by authors — the host's self-p-tagged hello can never match a #p filter,
  // so the guest must also listen for the invite host's events directly. ----

  function subscribe(poolArg, relays, myPubkey, since, onEvent, onStatus, authorPubkey) {
    var n = nostr();
    var filter = { kinds: [7777], '#p': [myPubkey], since: since };
    var seen = new Set();
    var deliver = function (ev) {
      if (!ev || seen.has(ev.id)) return;
      if (!n.verifyEvent(ev)) return;
      var now = Math.floor(Date.now() / 1000);
      if (ev.created_at < since - 240) return;
      if (ev.created_at > now + 300) return;
      seen.add(ev.id);
      onEvent(ev);
    };
    var subs = [poolArg.subscribe(relays, filter, { onevent: deliver })];
    if (authorPubkey) {
      subs.push(poolArg.subscribe(relays, { kinds: [7777], authors: [authorPubkey], since: since }, { onevent: deliver }));
    }
    var statusTimer = setInterval(function () {
      var count = 0;
      poolArg.listConnectionStatus().forEach(function (connected) {
        if (connected) count += 1;
      });
      onStatus(count);
    }, 2000);
    return {
      close: function () {
        clearInterval(statusTimer);
        for (var i = 0; i < subs.length; i++) subs[i].close();
      }
    };
  }

  // ---- §6: invite hash. '#r=…&pk=…&n=…&t=…', plus '&relays=…' (each relay
  // percent-encoded) only when the relay list differs from the defaults. ----

  function inviteHash(cfg) {
    var relays = cfg.relays || RELAYS;
    var out = '#r=' + cfg.roomId + '&pk=' + cfg.pubkey + '&n=' + cfg.rounds + '&t=' + cfg.created;
    if (relays.join(',') !== RELAYS.join(',')) {
      var encoded = [];
      for (var i = 0; i < relays.length; i++) encoded.push(encodeURIComponent(relays[i]));
      out += '&relays=' + encoded.join(',');
    }
    return out;
  }

  // ---- §6: strict invite parser. r 16-hex, pk 64-hex, n int 1-15, t positive
  // int; optional relays (percent-encoded or plain) must all be wss:// after
  // decoding; anything invalid → null; absent relays → the §3 defaults. ----

  function parseInvite(hash) {
    if (typeof hash !== 'string') return null;
    var s = hash.charAt(0) === '#' ? hash.slice(1) : hash;
    if (!s) return null;
    var pairs = s.split('&');
    var roomId = null, pubkey = null, roundsStr = null, createdStr = null, relaysStr = null;
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf('=');
      if (eq < 1) return null;
      var key = pairs[i].slice(0, eq);
      var value = pairs[i].slice(eq + 1);
      if (key === 'r') roomId = value;
      else if (key === 'pk') pubkey = value;
      else if (key === 'n') roundsStr = value;
      else if (key === 't') createdStr = value;
      else if (key === 'relays') relaysStr = value;
      // Unknown params are ignored; only the listed checks can invalidate.
    }
    if (roomId === null || pubkey === null || roundsStr === null || createdStr === null) return null;
    if (!HEX16.test(roomId) || !HEX64.test(pubkey)) return null;
    if (!ROUNDS_RE.test(roundsStr) || !POS_INT_RE.test(createdStr)) return null;
    var relays;
    if (relaysStr === null) {
      relays = RELAYS.slice();
    } else {
      var entries = relaysStr.split(',');
      relays = [];
      for (var j = 0; j < entries.length; j++) {
        var decoded;
        try { decoded = decodeURIComponent(entries[j]); } catch (e) { return null; }
        if (decoded.indexOf('wss://') !== 0) return null;
        relays.push(decoded);
      }
    }
    return {
      roomId: roomId,
      pubkey: pubkey,
      rounds: parseInt(roundsStr, 10),
      created: parseInt(createdStr, 10),
      relays: relays
    };
  }

  root.Net = {
    RELAYS: RELAYS,
    identity: identity,
    pool: pool,
    buildTemplate: buildTemplate,
    publish: publish,
    subscribe: subscribe,
    inviteHash: inviteHash,
    parseInvite: parseInvite
  };
})(typeof self !== 'undefined' ? self : this);