/* scripts/nostr-app.js — WP4b: controller for the online Nostr RPS game.
   Load order (all defer): vendor/nostr-tools.bundle.js (B2SNostr),
   scripts/nostr-game.js (RPSNostr), scripts/nostr-net.js (Net), then this.
   WP4c replaces the runResult body with the round-by-round animation. */
(function () {
  'use strict';

  // ------------------------------------------------------------------
  // 1. element cache + module state
  // ------------------------------------------------------------------

  function $(id) { return document.getElementById(id); }

  var el = {
    statusLine: $('status-line'),
    screenHome: $('screen-home'),
    screenGame: $('screen-game'),
    roundsSelect: $('rounds-select'),
    createBtn: $('create-btn'),
    inviteBox: $('invite-box'),
    inviteUrl: $('invite-url'),
    copyTip: $('copy-tip'),
    guestHint: $('guest-hint'),
    hostLabel: $('host-label'),
    guestLabel: $('guest-label'),
    patternChips: $('pattern-chips'),
    patternCount: $('pattern-count'),
    clearBtn: $('clear-btn'),
    lockBtn: $('lock-btn'),
    arena: $('arena'),
    handLeft: $('hand-left'),
    handRight: $('hand-right'),
    roundLabel: $('round-label'),
    score: $('score'),
    resultBanner: $('result-banner'),
    resultText: $('result-text'),
    voidReason: $('void-reason'),
    againBtn: $('again-btn'),
    retryBtn: $('retry-btn'),
    chatPanel: $('chat-panel'),
    chatLog: $('chat-log'),
    chatEmpty: $('chat-empty'),
    chatForm: $('chat-form'),
    chatText: $('chat-text'),
    chatToggle: $('chat-toggle'),
    chatClose: $('chat-close'),
    chatUnread: $('chat-unread')
  };

  var me = null;            // { sk, pubkey } — ephemeral Nostr identity
  var invite = null;        // parsed invite (null on the home screen)
  var role = null;          // 'host' | 'guest'
  var state = null;         // RPSNostr game state
  var pool = null;
  var sub = null;
  var connectedCount = 0;
  var myPattern = '';
  var lastPhase = null;
  var phaseChangedAt = Date.now();
  var lastPending = null;   // { contentObj, target } of the last failed publish
  var lastHello = null;     // { contentObj, target } — republished when a relay connects
  var lastHelloAt = 0;      // when our current-gen hello last went out
  var chat = [];            // plaintext room chat: {self, name, text, ts?, failed?}
  var chatOpen = false;
  var locking = false;
  var settling = false;
  var resultShown = false;
  var lastCopyMessage = '';
  var copyTimers = new WeakMap();

  var throwBtns = Array.prototype.slice.call(document.querySelectorAll('.throw-btn'));

  var PHASE_TEXT = {
    ready: 'Both players here — enter your throws, then lock in',
    committed: 'Locked in — waiting for your opponent…',
    reveal: 'Both locked — revealing…',
    done: 'Match complete',
    void: 'Match void'
  };

  // ------------------------------------------------------------------
  // 2. helpers
  // ------------------------------------------------------------------

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function setStatus(text) { el.statusLine.textContent = text; }

  // ------------------------------------------------------------------
  // 3. publish a phase event (with retry bookkeeping)
  // ------------------------------------------------------------------

  function publishPhase(contentObj, target) {
    var template = Net.buildTemplate(state.roomId, contentObj, target);
    Net.publish(pool, Net.RELAYS, template, me.sk).then(function () {
      lastPending = null;
      el.retryBtn.hidden = true;
    }).catch(function () {
      lastPending = { contentObj: contentObj, target: target };
      el.retryBtn.hidden = false;
      setStatus('Could not reach relays — press Retry send');
    });
  }

  // ------------------------------------------------------------------
  // 4. refresh — the single render function, called after every change
  // ------------------------------------------------------------------

  function refresh() {
    if (!state) return;

    // (a) phase-change bookkeeping (drives the 120 s timeout)
    if (state.phase !== lastPhase) {
      lastPhase = state.phase;
      phaseChangedAt = Date.now();
      if (state.phase === 'lobby') {
        // Fresh match (rematch reset): clear the old result chrome.
        resultShown = false;
        el.resultBanner.hidden = true;
        el.againBtn.hidden = true;
      }
    }

    // (b) status line
    var phaseText;
    if (state.phase === 'lobby') {
      phaseText = role === 'host'
        ? 'Waiting for a friend to open your link…'
        : 'Waiting for the host…';
    } else if (state.phase === 'done' && state.myRematch && !state.theirRematch) {
      phaseText = 'Waiting for your opponent to run it back…';
    } else if (state.phase === 'done' && state.theirRematch && !state.myRematch) {
      phaseText = 'Your opponent wants a rematch — Run it back!';
    } else {
      phaseText = PHASE_TEXT[state.phase];
    }
    var text = connectedCount + '/3 relays · ' + phaseText;
    if (state.warnings.length) text += ' ⚠ ' + state.warnings[state.warnings.length - 1];
    setStatus(text);

    // (c) player labels — roles only; the npub was clutter (user request)
    el.hostLabel.textContent = 'Host' + (role === 'host' ? ' (you)' : '');
    el.guestLabel.textContent = 'Guest' + (role === 'guest' ? ' (you)' : '');

    // (d) + (e) pattern help and count
    el.patternCount.textContent = myPattern.length + ' of ' + state.rounds + ' throws';

    // (f) pattern chips (non-neon chip images)
    el.patternChips.innerHTML = '';
    for (var i = 0; i < myPattern.length; i++) {
      var c = myPattern[i];
      var img = document.createElement('img');
      img.src = 'images/' + RPSNostr.THROWS[c] + '-emoji.png';
      img.alt = RPSNostr.THROWS[c];
      el.patternChips.appendChild(img);
    }

    // (g) input availability
    var locked = !!state.myCommit;
    el.lockBtn.disabled = locked || !(state.phase === 'ready' && myPattern.length === state.rounds);
    for (var j = 0; j < throwBtns.length; j++) throwBtns[j].disabled = locked;
    el.clearBtn.disabled = locked;

    // (h) auto-reveal: once the phase reaches 'reveal', reveal locally + publish
    if (state.phase === 'reveal' && !state.myReveal) {
      state = RPSNostr.applyLocal(state, { type: 'reveal' });
      publishPhase(
        { v: 1, phase: 'reveal', room: state.roomId, pattern: state.myPattern, salt: state.mySalt, gen: state.gen },
        state.opponentPubkey
      );
      // keep rendering with the updated state
    }

    // (i) arena visibility
    el.arena.hidden = !(state.phase === 'reveal' || state.phase === 'done' || state.phase === 'void');
    el.screenGame.classList.toggle('showtime',
      state.phase === 'reveal' || state.phase === 'done' || state.phase === 'void');
    el.chatToggle.hidden = false;

    // (j) done → run the result sequence exactly once
    if (state.phase === 'done') {
      if (!resultShown) {
        resultShown = true;
        runResult(state);
      }
    } else if (state.phase === 'void') {
      // (k) void → show the void banner
      el.resultText.textContent = 'Match void';
      el.voidReason.textContent = state.voidReason === 'timeout'
        ? 'A player stopped responding — match timed out.'
        : 'A reveal did not match its commit — match void.';
      el.resultBanner.hidden = false;
      el.againBtn.hidden = false;
      el.againBtn.textContent = role === 'host' ? 'Play again' : 'Back to start';
    }
    // (l) other phases: leave the banner untouched — startGame hid it, and we
    // must not re-hide it once shown.
  }

  // ------------------------------------------------------------------
  // 5. settle once both reveals are in
  // ------------------------------------------------------------------

  function maybeSettle() {
    if (state && state.phase === 'reveal' && state.myReveal && state.theirReveal && !settling) {
      settling = true;
      RPSNostr.settle(state).then(function (s) {
        state = s;
        settling = false;
        refresh();
      });
    }
  }

  // ------------------------------------------------------------------
  // 6. relay hooks
  // ------------------------------------------------------------------

  function onEvent(ev) {
    var content = null;
    try { content = JSON.parse(ev.content); } catch (e2) {}
    if (content && content.phase === 'chat') { chatIncoming(ev, content); return; }
    var prevGen = state ? state.gen : 0;
    state = RPSNostr.applyEvent(state, ev);
    // A rematch reset that arrived via the PEER's signal must still publish
    // our hello for the new gen — the click-path reset does this already,
    // but without this line the first presser stays stuck in the lobby.
    if (state && state.gen !== prevGen) publishHello();
    refresh();
    maybeSettle();
  }

  function chatIncoming(ev, content) {
    if (ev.pubkey === me.pubkey) return; // our own echo — the local log already has it
    var room = state ? state.roomId : (invite ? invite.roomId : null);
    if (!room || content.room !== room || typeof content.msg !== 'string') return;
    chat.push({
      self: false,
      name: role === 'host' ? 'Guest' : 'Host',
      text: content.msg.slice(0, 280),
      ts: ev.created_at
    });
    renderChat();
    if (!chatOpen) el.chatUnread.hidden = false;
  }

  function sendChat(text) {
    text = String(text).slice(0, 280);
    if (!text || !state) return;
    var target = state.opponentPubkey || (role === 'host' ? me.pubkey : invite.pubkey);
    var msg = { self: true, name: 'You', text: text, ts: Math.floor(Date.now() / 1000) };
    chat.push(msg);
    renderChat();
    var template = Net.buildTemplate(state.roomId, { v: 1, phase: 'chat', room: state.roomId, msg: text }, target);
    Net.publish(pool, Net.RELAYS, template, me.sk).catch(function () {
      msg.failed = true;
      renderChat();
    });
  }

  function renderChat() {
    el.chatLog.innerHTML = '';
    chat.forEach(function (m, i) {
      var row = document.createElement('div');
      row.className = 'chat-msg' + (m.failed ? ' failed' : '');
      var who = document.createElement('span');
      who.className = 'who';
      who.textContent = m.name;
      var body = document.createElement('span');
      body.textContent = m.text;
      row.appendChild(who);
      row.appendChild(body);
      if (m.failed) {
        row.title = 'Send failed — click to retry';
        row.dataset.idx = String(i);
      }
      el.chatLog.appendChild(row);
    });
    el.chatEmpty.hidden = chat.length > 0;
    el.chatLog.scrollTop = el.chatLog.scrollHeight;
  }

  function setChat(open) {
    chatOpen = open;
    el.chatPanel.hidden = !open;
    el.chatToggle.setAttribute('aria-expanded', String(open));
    el.chatToggle.setAttribute('aria-label', open ? 'Close chat' : 'Open chat');
    if (open) {
      el.chatUnread.hidden = true;
      el.chatText.focus();
      renderChat();
    }
  }

  function onStatus(n) {
    var grew = n > connectedCount;
    connectedCount = n;
    refresh();
    // A relay just connected: if our hello went out to zero relays (publish
    // raced the connections), say it again so the opponent can bind us.
    if (grew && lastHello && state && state.phase === 'lobby' && !state.theirHello) {
      publishPhase(lastHello.contentObj, lastHello.target);
    }
  }

  // ------------------------------------------------------------------
  // 6b. hello publisher — used at start AND after a rematch reset.
  // ------------------------------------------------------------------

  function publishHello() {
    var content = { v: 1, phase: 'hello', room: state.roomId, role: role, rounds: state.rounds, gen: state.gen };
    var target = state.opponentPubkey || me.pubkey;
    lastHello = { contentObj: content, target: target };
    lastHelloAt = Date.now();
    publishPhase(content, target);
  }

  // ------------------------------------------------------------------
  // 7. start a game from an invite
  // ------------------------------------------------------------------

  function startGame(roleArg, inv) {
    if (sub) sub.close();
    role = roleArg;
    invite = inv;
    state = RPSNostr.initialState({
      roomId: inv.roomId,
      myPubkey: me.pubkey,
      myRole: role,
      rounds: inv.rounds,
      opponentPubkey: role === 'guest' ? inv.pubkey : null
    });
    myPattern = '';
    lastPhase = null;
    phaseChangedAt = Date.now();
    resultShown = false;
    lastPending = null;
    el.resultBanner.hidden = true;
    el.againBtn.hidden = true;
    el.retryBtn.hidden = true;
    el.roundLabel.textContent = '';
    el.score.textContent = '';
    el.screenHome.hidden = true;
    el.screenGame.hidden = false;

    if (role === 'host') {
      el.inviteBox.hidden = false;
      el.inviteUrl.value = location.origin + location.pathname + Net.inviteHash({
        roomId: inv.roomId,
        pubkey: me.pubkey,
        rounds: inv.rounds,
        created: inv.created,
        relays: inv.relays
      });
      el.guestHint.textContent = 'Send this link to your friend';
    } else {
      el.inviteBox.hidden = true;
      el.guestHint.textContent = 'Waiting for the host…';
    }

    pool = Net.pool();
    sub = Net.subscribe(pool, Net.RELAYS, me.pubkey, inv.created - 60, onEvent, onStatus,
      role === 'guest' ? inv.pubkey : undefined);

    publishHello();
    refresh();
  }

  // ------------------------------------------------------------------
  // 8. boot (scripts are deferred, so the DOM is ready here)
  // ------------------------------------------------------------------

  try {
    me = Net.identity();
  } catch (e) {
    setStatus('Nostr unavailable');
    return;
  }

  invite = Net.parseInvite(location.hash);
  if (invite && invite.pubkey === me.pubkey) {
    startGame('host', invite);
  } else if (invite) {
    startGame('guest', invite);
  } else {
    el.chatToggle.hidden = true;
    el.screenHome.hidden = false;
    el.screenGame.hidden = true;
    setStatus('Create a game or open an invite link');
  }

  // ------------------------------------------------------------------
  // 9. create-game button
  // ------------------------------------------------------------------

  el.createBtn.addEventListener('click', function () {
    var rounds = parseInt(el.roundsSelect.value, 10);
    var roomId = RPSNostr.newRoomId();
    var created = Math.floor(Date.now() / 1000);
    location.hash = Net.inviteHash({
      roomId: roomId,
      pubkey: me.pubkey,
      rounds: rounds,
      created: created,
      relays: Net.RELAYS
    });
    startGame('host', Net.parseInvite(location.hash));
  });

  // ------------------------------------------------------------------
  // 10. pattern entry (buttons, clear, keyboard)
  // ------------------------------------------------------------------

  function addThrow(d) {
    if (state && !state.myCommit && myPattern.length < state.rounds) {
      myPattern += d;
      refresh();
    }
  }

  throwBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      addThrow(btn.dataset.throw);
    });
  });

  el.clearBtn.addEventListener('click', function () {
    myPattern = '';
    refresh();
  });
  $('instructions-toggle').addEventListener('click', function () {
    var content = $('instructions-content');
    content.classList.toggle('show');
    this.querySelector('.down-arrow').classList.toggle('open');
  });

  document.body.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (history.length > 1) history.back();
      else location.href = 'index.html';
      return;
    }
    if (e.target.closest && e.target.closest('input,select,textarea')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Backspace') {
      e.preventDefault();
      myPattern = myPattern.slice(0, -1);
      refresh();
    } else if (RPSNostr.KEY_TO_THROW[e.key]) {
      addThrow(String(RPSNostr.KEY_TO_THROW[e.key]));
    } else if (e.key === 'Enter' && !el.lockBtn.disabled) {
      el.lockBtn.click();
    }
  });

  // ------------------------------------------------------------------
  // 11. lock in (commit–reveal)
  // ------------------------------------------------------------------

  el.lockBtn.addEventListener('click', async function () {
    if (locking || !state || state.phase !== 'ready') return;
    locking = true;
    el.lockBtn.disabled = true;
    try {
      var salt = RPSNostr.newSalt();
      var hash = await RPSNostr.commitHash(state.roomId, me.pubkey, myPattern, salt);
      state = RPSNostr.applyLocal(state, { type: 'lock', hash: hash, pattern: myPattern, salt: salt });
      refresh();
      publishPhase(
        { v: 1, phase: 'commit', room: state.roomId, rounds: state.rounds, hash: hash, gen: state.gen },
        state.opponentPubkey
      );
    } finally {
      locking = false;
    }
  });

  // ------------------------------------------------------------------
  // 12. inactivity timeout (2 min without a phase change)
  // ------------------------------------------------------------------

  setInterval(function () {
    if (state && state.phase !== 'done' && state.phase !== 'void' &&
        Date.now() - phaseChangedAt > 120000) {
      state = RPSNostr.applyLocal(state, { type: 'timeout' });
      refresh();
    }
    // Lobby hello retry: heals a rematch-reset race where our hello reached
    // a peer that had not reset yet (their gen gate rejected it).
    if (state && state.phase === 'lobby' && !state.theirHello &&
        lastHello && Date.now() - lastHelloAt > 3000) {
      lastHelloAt = Date.now();
      publishPhase(lastHello.contentObj, lastHello.target);
    }
  }, 1000);

  // ------------------------------------------------------------------
  // 13. retry the last failed publish
  // ------------------------------------------------------------------

  el.retryBtn.addEventListener('click', function () {
    if (lastPending) publishPhase(lastPending.contentObj, lastPending.target);
  });

  // ------------------------------------------------------------------
  // 14. play again (host: new room) / back to start (guest)
  // ------------------------------------------------------------------

  el.againBtn.addEventListener('click', function () {
    // Done: run it back — same room, same link, both players must press.
    if (state && state.phase === 'done' && !state.myRematch) {
      var nextGen = state.gen + 1;
      var template = Net.buildTemplate(state.roomId, { v: 1, phase: 'rematch', room: state.roomId, gen: nextGen }, state.opponentPubkey);
      Net.publish(pool, Net.RELAYS, template, me.sk).catch(function () {
        setStatus('Could not send the rematch signal — try again');
      });
      var prevGen = state.gen;
      state = RPSNostr.applyLocal(state, { type: 'rematch' });
      myPattern = '';
      if (state.gen !== prevGen) {
        resultShown = false;
        publishHello();
      }
      refresh();
      return;
    }
    // Void: a rematch is not possible from a voided match — host spins a
    // fresh room, guest returns home for a new link.
    if (role === 'host') {
      var roomId = RPSNostr.newRoomId();
      var created = Math.floor(Date.now() / 1000);
      location.hash = Net.inviteHash({
        roomId: roomId,
        pubkey: me.pubkey,
        rounds: invite.rounds,
        created: created,
        relays: Net.RELAYS
      });
      startGame('host', Net.parseInvite(location.hash));
    } else {
      location.hash = '';
      location.reload();
    }
  });

  // Navigation: chevron = history back (index.html fallback); Escape does the same.
  $('nav-back').addEventListener('click', function () {
    if (history.length > 1) history.back();
    else location.href = 'index.html';
  });

  // Chat: toggle, close, send (Enter or the send button), retry failed sends.
  el.chatToggle.addEventListener('click', function () { setChat(!chatOpen); });
  el.chatClose.addEventListener('click', function () { setChat(false); });
  el.chatForm.addEventListener('submit', function (e) {
    e.preventDefault();
    sendChat(el.chatText.value);
    el.chatText.value = '';
  });
  el.chatLog.addEventListener('click', function (e) {
    var row = e.target.closest && e.target.closest('.chat-msg.failed');
    if (!row) return;
    var idx = Number(row.dataset.idx);
    if (!(idx >= 0) || !chat[idx]) return;
    var text = chat[idx].text;
    chat.splice(idx, 1);
    sendChat(text);
  });

  // ------------------------------------------------------------------
  // 15. runResult — round-by-round result sequence (timer-based; works with or without motion)
  // ------------------------------------------------------------------

  async function runResult(s) {
    var mySide = role === 'host' ? 'left' : 'right';
    var rounds = s.result.rounds;
    var n = rounds.length;
    var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var leftImg = el.handLeft.querySelector('img');
    var rightImg = el.handRight.querySelector('img');
    var you = 0;
    var them = 0;

    // Blank squares grow in — the choices stay hidden until each reveal.
    var handsEl = el.handLeft.parentElement;
    el.handLeft.classList.add('hidden');
    el.handRight.classList.add('hidden');
    handsEl.classList.add('grow');
    el.roundLabel.textContent = 'Fists up…';
    el.score.innerHTML = 'You <span class="score-num" id="score-you">0</span> – <span class="score-num" id="score-them">0</span> Opponent';
    var youNum = document.getElementById('score-you');
    var themNum = document.getElementById('score-them');
    await sleep(reduced ? 250 : 700);
    handsEl.classList.remove('grow');

    function pulseScore(numEl) {
      numEl.classList.remove('pulse');
      void numEl.offsetWidth;
      numEl.classList.add('pulse');
    }
    function popCue(handEl, word, kind) {
      var cue = handEl.querySelector('.cue-word');
      cue.textContent = word;
      cue.className = 'cue-word ' + kind;
      void cue.offsetWidth;
      cue.classList.add('pop');
      setTimeout(function () { cue.classList.remove('pop'); }, 800);
    }

    for (var i = 0; i < n; i++) {
      var r = rounds[i];
      leftImg.classList.remove('won', 'flash', 'bump', 'damage', 'reveal-pop');
      rightImg.classList.remove('won', 'flash', 'bump', 'damage', 'reveal-pop');
      youNum.classList.remove('pulse');
      themNum.classList.remove('pulse');
      el.roundLabel.textContent = 'Round ' + (i + 1) + ' of ' + n;
      // Hidden beat — blank squares, choices secret.
      await sleep(reduced ? 150 : 450);
      // Turn over: the throws appear at the last second.
      leftImg.src = 'images/' + RPSNostr.THROWS[r.left] + '-emoji-neon.png';
      rightImg.src = 'images/' + RPSNostr.THROWS[r.right] + '-emoji-neon.png';
      el.handLeft.classList.remove('hidden');
      el.handRight.classList.remove('hidden');
      leftImg.classList.add('reveal-pop');
      rightImg.classList.add('reveal-pop');
      await sleep(reduced ? 120 : 260);
      leftImg.classList.remove('reveal-pop');
      rightImg.classList.remove('reveal-pop');
      if (r.winner !== 'tie') {
        var wImg = r.winner === 'left' ? leftImg : rightImg;
        var lImg = r.winner === 'left' ? rightImg : leftImg;
        var wHand = wImg.parentElement;
        var lHand = lImg.parentElement;
        // Fist bump: both hands rotate and slide inward, meeting in the middle.
        wImg.classList.add('bump');
        lImg.classList.add('bump');
        // Contact lands ~200 ms in: winner glows + flashes, loser takes damage,
        // the arena jolts, the words pop, and the score ticks — all at once.
        setTimeout(function () {
          wImg.classList.add('won');
          wImg.classList.add('flash');
          lImg.classList.add('damage');
          el.arena.classList.add('shake');
          setTimeout(function () { el.arena.classList.remove('shake'); }, 350);
          popCue(wHand, 'WINNER', 'winner');
          popCue(lHand, 'LOSER', 'loser');
          if (r.winner === mySide) { you++; youNum.textContent = you; pulseScore(youNum); }
          else { them++; themNum.textContent = them; pulseScore(themNum); }
        }, 200);
        await sleep(reduced ? 250 : 850);
        wImg.classList.remove('won', 'flash', 'bump');
        lImg.classList.remove('damage', 'bump');
      } else {
        // Tie: shown, then quietly away — nothing moves.
        await sleep(reduced ? 200 : 500);
      }
      // Back to blank squares for the next turn.
      el.handLeft.classList.add('hidden');
      el.handRight.classList.add('hidden');
    }
    // Match over: the last round's words go home too.
    leftImg.parentElement.querySelector('.cue-word').classList.remove('pop');
    rightImg.parentElement.querySelector('.cue-word').classList.remove('pop');

    el.roundLabel.textContent = 'Final';
    var w = s.result.winner;
    var text = w === 'draw' ? 'Draw 🤝' : (w === mySide ? 'You win! 🎉' : 'You lose 😅');
    el.resultText.textContent = text;
    el.voidReason.textContent = '';
    el.resultBanner.hidden = false;
    el.againBtn.hidden = false;
    el.againBtn.textContent = 'Run it back';
  }

  // ------------------------------------------------------------------
  // 16. copy buttons (COMMANDPATH — exactly one registration path)
  // ------------------------------------------------------------------

  function legacyCopy(text) {
    var prev = document.activeElement;
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.readOnly = true;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } finally {
      document.body.removeChild(ta);
      if (prev && typeof prev.focus === 'function') prev.focus();
    }
    if (!ok) throw new Error('execCommand("copy") returned false');
  }

  function report(button, ok) {
    var prevTimer = copyTimers.get(button);
    if (prevTimer) clearTimeout(prevTimer);
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    var message = ok ? 'Copied' : 'Copy failed';
    if (message === lastCopyMessage) message += '\u00A0';
    lastCopyMessage = message;
    var tip = button.nextElementSibling;
    if (!tip) return;
    tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    requestAnimationFrame(function () { tip.textContent = message; });
    var timer = setTimeout(function () {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      tip.textContent = '';
    }, 2000);
    copyTimers.set(button, timer);
  }

  async function copy(button, target, command) {
    var text = target.matches('input,textarea') ? target.value : target.innerText.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      report(button, true);
    } catch (e) {
      try {
        legacyCopy(text);
        report(button, true);
      } catch (e2) {
        report(button, false);
      }
    }
  }

  if ('CommandEvent' in window) {
    document.addEventListener('command', function (e) {
      if (e.command && e.command.indexOf('--copy') === 0) {
        copy(e.source, e.target, e.command);
      }
    }, true);
  } else {
    document.addEventListener('click', function (e) {
      if (e.defaultPrevented) return;
      var b = e.target.closest && e.target.closest('button[command^="--copy"]');
      if (!b) return;
      var t = document.getElementById(b.getAttribute('commandfor'));
      if (t) copy(b, t, b.getAttribute('command'));
    });
  }
})();