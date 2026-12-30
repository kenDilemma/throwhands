# THROWHANDS — Nostr two-player mode: protocol & module contract (v1)

Frozen design contract. Builders implement exactly this; deviations are bugs.
Wire format follows NIP-01 (https://github.com/nostr-protocol/nips/blob/master/01.md):
standard NIP-01 events, BIP-340 Schnorr signatures, ids = sha256 of the canonical
serialization `[0, pubkey, created_at, kind, tags, content]`.

## 0. Relationship to the original game

The original game (single player vs computer, `index.html` + `RPS.css` +
`scripts/RPS.js` + `images/`) is **preserved untouched** except one addition:
a link/button to the new two-player page. The Nostr mode is a separate page
reusing the same stylesheet, neon hand images, and color variables. Nothing in
`RPS.js` changes.

### Keyboard mapping (user requirement, §8 details)

| Key | Single-player (existing, unchanged) | Two-player pattern entry |
|---|---|---|
| `R` / `r` | Play rock | Append ✊ throw |
| `P` / `p` | Play paper | Append ✋ throw |
| `S` / `s` | Play scissors | Append ✌️ throw |
| `1` | — | Append ✊ throw |
| `2` | — | Append ✋ throw |
| `3` | — | Append ✌️ throw |
| `Backspace` | Reset-score confirmation | Delete last throw |
| `A` / `a` | Toggle auto play | — (not in two-player) |
| `Enter` | — | Lock in (enabled when pattern complete + opponent present) |

All keys ignored while focus is inside an `input`, `select`, or `textarea`.
On-screen neon hand buttons append throws too (mobile primary input; numeric
keypad gives 1/2/3 one-handed).

## 1. Game concept

Two friends decide something (who pays dinner, who does dishes) with fair
remote rock–paper–scissors. Each types a secret pattern of throws
(`1`/`R` = rock ✊, `2`/`P` = paper ✋, `3`/`S` = scissors ✌️), e.g. `1231223`
= 7 rounds. Both **commit** (publish only a salted hash), and only when BOTH
commits are seen does each side **reveal** pattern + salt. Both clients verify
the reveal against the commit hash, then play the identical animation and show
the identical result. No trusted server: public Nostr relays carry events.

Fairness: neither side can choose its pattern after seeing the opponent's —
the pattern is bound by the hash before any reveal is published, and reveals
are gated on having both commits. A player who aborts or reveals garbage
voids the match (friends threat model — §7).

## 2. Identity, rooms, invite links

- Each browser tab generates an **ephemeral keypair** (no nsec ever entered;
  NIP-07/NIP-46 signers are a future upgrade, not v1). Secret key in
  `sessionStorage` under `nostr-rps-sk` as 64-hex: refresh keeps identity,
  new tab gets a fresh one. (Don't duplicate tabs — that copies the key;
  open a new tab or another browser instead.)
- **roomId**: 16 lowercase hex chars, `randomHex(8)`, created by the host.
- **rounds N**: integer 1–15, chosen by the host (default 3).
- Invite URL: `online.html` + hash fragment
  `#r=<roomId>&pk=<hostPubkey64hex>&n=<N>&t=<createdUnixSeconds>`
  (optional `&relays=<comma-separated wss:// URLs>` when not the defaults).
- Role on load: no hash → home (host-to-be). Hash and `pk === myPubkey` →
  resume as **host**. Hash and `pk !== myPubkey` → **guest**. Host sets
  `location.hash` to the invite params on create.
- The link is a bearer secret: the first valid guest hello binds the seat.

## 3. Wire events

All game events: **kind 7777** (NIP-01 regular range 1000–9999 — relays store
them, so reconnect/late-join still works).

Tags (all three required, in this order):
```
[["app","nostr-rps"], ["room",roomId], ["p",targetPubkey]]
```
- `p` target: **hello** → host pubkey (host p-tags itself; guest p-tags host).
  **commit / reveal** → the opponent's pubkey.
- Subscription filters: `{kinds:[7777], "#p":[myPubkey], since: t-60}` for both
  roles (where `t` = room creation time; `p` is a relay-indexed single-letter
  tag per NIP-01 — no special relay support needed), PLUS — guest only —
  `{kinds:[7777], authors:[hostPubkey], since: t-60}`. The extra subscription
  exists because the host's hello p-tags the host itself and can therefore
  never match a `#p` filter; the invite carries the host pubkey, so the author
  filter is targeted and safe. `app`/`room` checked client-side.
  Own echoes ignored by the reducer (own pubkey).

`content` is a JSON string, `"v":1` everywhere, `room` echoes the roomId:

```json
{"v":1,"phase":"hello","room":"<roomId>","role":"host|guest","rounds":N,"gen":G}
{"v":1,"phase":"commit","room":"<roomId>","rounds":N,"hash":"<64 lowercase hex>","gen":G}
{"v":1,"phase":"reveal","room":"<roomId>","pattern":"1231223","salt":"<32 lowercase hex>","gen":G}
{"v":1,"phase":"rematch","room":"<roomId>","gen":G+1}
{"v":1,"phase":"chat","room":"<roomId>","msg":"<text, ≤280 chars>"}
```

**Commit hash** = `sha256( UTF8( room + ":" + pubkey + ":" + pattern + ":" + salt ) )`
lowercase hex; `pubkey` = committer's 64-hex pubkey; `salt = randomHex(16)`.
WebCrypto `crypto.subtle.digest('SHA-256', …)`. Pattern characters are digits
`123` only (R/P/S map to digits before hashing).

**Publish rule (fairness):** a client MUST NOT publish its reveal until its
state holds BOTH commits. The reducer enforces this (§5, `reveal` action).

**Rematch ("run it back") — same room, match generations:** every match in a
room carries a generation `gen` (integer ≥ 1, starts at 1). On hello /
commit / reveal, `gen` is OPTIONAL and defaults to 1, and a receiver MUST
ignore the event when its (defaulted) gen ≠ the receiver's current state gen.
When a match ends (`done`), either player may publish `rematch` with
**explicit** `gen = their current gen + 1`; it is only valid from phase done.
A rematch RESETS the same room to a fresh match at that generation — same
roomId, same link, fresh commits/salts. The reset fires only when BOTH
players have signaled: each client holds `myRematch` (its own button press)
and `theirRematch` (the opponent's event); when both are held, the state
resets. The gen gate is what makes same-room rematches safe: any
old-generation straggler replayed by a relay is silently ignored. Because
hello can race a peer that has not reset yet, the app republishes hello
every ~3 s while `phase === 'lobby' && !theirHello` (reducer ignores
duplicates; net layer dedupes by id).

**Chat events (plaintext side channel, v1):** `phase:"chat"` rides the same
kind 7777 channel and is **public and unencrypted** — relays and anyone with
the roomId can read it; the UI labels it so. Targeting: a player whose
opponent is bound p-tags the opponent; the HOST may chat pre-binding and
p-tags ITSELF so the message lands in the guest's `authors:[hostPubkey]`
subscription (§3 filters). The app routes `phase:"chat"` events to the chat
log BEFORE the reducer — `parseGameEvent` rejects the phase, so chat can
never mutate game state. Validated client-side: room must match, `msg` must
be a string (capped at 280 chars), events signed by own pubkey are ignored
(the local log already holds them). The reducer stays chat-agnostic.

Default relays: `wss://relay.damus.io`, `wss://nos.lol`, `wss://relay.primal.net`.
Publish to all; succeed on first relay OK; subscribe on all; dedupe by id.

## 4. Validation layers

**Net layer** (`scripts/nostr-net.js`, before the reducer sees an event):
1. `B2SNostr.verifyEvent(event)` must be true.
2. Dedupe by `event.id` (Set).
3. Freshness: `created_at >= since - 240` and `created_at <= now + 300`.

**Reducer** (`scripts/nostr-game.js`, pure/sync): structure, room, roles,
rounds, first-write-wins. Signature checking is NOT the reducer's job.

## 5. `scripts/nostr-game.js` — exact module contract

UMD-lite wrapper so the same file works as a browser global and a Node
CommonJS module (Node 20+, `globalThis.crypto` exists in both):

```js
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.RPSNostr = factory(); }
})(typeof self !== 'undefined' ? self : this, function () { /* … */ return api; });
```

Global name is `RPSNostr` (the original `RPS.js` owns `RPS`-adjacent names).

Exports (`api`):

| Member | Signature / behavior |
|---|---|
| `THROWS` | `{1:'rock',2:'paper',3:'scissors'}` |
| `EMOJI` | `{1:'✊',2:'✋',3:'✌️'}` |
| `HEX64` | `/^[0-9a-f]{64}$/` |
| `HEX32` | `/^[0-9a-f]{32}$/` |
| `KEY_TO_THROW` | `{'1':1,'2':2,'3':3,'r':1,'R':1,'p':2,'P':2,'s':3,'S':3}` |
| `randomHex(nBytes)` | lowercase hex, `globalThis.crypto.getRandomValues` |
| `newRoomId()` | `randomHex(8)` |
| `newSalt()` | `randomHex(16)` |
| `isValidPattern(p, rounds)` | true iff `typeof p === 'string'`, `Number.isInteger(rounds)`, `1 <= rounds <= 15`, `p.length === rounds`, every char in `'123'` |
| `roundResult(a, b)` | ints 1–3 (throw `TypeError` otherwise). `d = (a - b + 3) % 3`; `1 → 'left'`, `2 → 'right'`, `0 → 'tie'`. (Left throws `a`.) |
| `matchResult(pa, pb)` | both valid equal-length patterns (else throw `Error('invalid patterns')`). Returns `{rounds:[{left:'1',right:'2',winner:'left'|'right'|'tie'},…], leftWins, rightWins, ties, winner:'left'|'right'|'draw'}` — majority of round wins; `'draw'` when equal. |
| `commitHash(room, pubkey, pattern, salt)` | `Promise<64-hex>` per §3 formula |
| `validateReveal(room, pubkey, commit, reveal)` | async, checks **in this order**: `commit && HEX64.test(commit.hash)` else `{ok:false,reason:'no-commit'}`; `isValidPattern(reveal.pattern, commit.rounds)` else `'bad-pattern'`; `HEX32.test(reveal.salt)` else `'bad-salt'`; hash equality else `'hash-mismatch'`; success `{ok:true,pattern:reveal.pattern}` |
| `parseGameEvent(event, roomId)` | `null` unless: `kind===7777`; tags include `['app','nostr-rps']` and `['room',roomId]`; `content` parses as JSON with `v===1`, `content.room===roomId`, `phase` one of `hello|commit|reveal|rematch`. Returns parsed content, else `null`. Never throws. |
| `initialState(cfg)` | §5.1 |
| `applyEvent(state, event)` | sync, pure; §5.2 |
| `applyLocal(state, action)` | sync, pure; §5.3 |
| `settle(state)` | async, pure; §5.4 |

### 5.1 State shape

`initialState({roomId, myPubkey, myRole, rounds, opponentPubkey})` returns:

```js
{ roomId, myPubkey, myRole,            // 'host' | 'guest'
  rounds,
  gen: 1,                              // match generation (see §3 rematch)
  opponentPubkey: opponentPubkey || null,   // guest: preset from link; host: null
  phase: 'lobby',                      // lobby|ready|committed|reveal|done|void
  myRematch: false,                    // my Run-it-back press (only meaningful when done)
  theirRematch: null,                  // the opponent's rematch content (gen = next)
  theirHello: null, theirCommit: null, theirReveal: null, pendingReveal: null,
  myCommit: null, myReveal: null, myPattern: null, mySalt: null,
  result: null, voidReason: null, warnings: [] }
```

`theirHello/theirCommit/theirReveal/pendingReveal/myCommit/myReveal` hold
parsed content objects. Purity: same object when nothing changes, otherwise a
shallow clone with `warnings: [...state.warnings]`; never mutate input (tests
deep-freeze inputs).

### 5.2 `applyEvent(state, event)` rules — apply in order

1. `content = parseGameEvent(event, state.roomId)`; `null` → return state.
2. **rematch**: if `content.phase === 'rematch'`: only valid when
   `state.phase === 'done'`, the event is from the bound opponent (rule 4
   binding applies), and `content.gen === state.gen + 1` — else return state.
   Set `theirRematch = content`; if `state.myRematch` is already true,
   perform the reset (see `resetForRematch` in §5.3) and return the fresh
   state. Otherwise return the updated state (UI shows the opponent wants a
   rematch).
3. `state.phase` is `'done'` or `'void'` → return state. (Game phases never
   touch a finished match; only rematch could have reached here via rule 2.)
4. **Generation gate**: `gen = content.gen || 1`; `gen !== state.gen` →
   return state (old-generation stragglers after a rematch are ignored).
5. `event.pubkey === state.myPubkey` → return state (own echo).
6. Binding:
   - guest role: `event.pubkey !== state.opponentPubkey` → return state.
   - host with `opponentPubkey` set: other pubkey → return state (if it is a
     hello, first append warning `'another player tried to join'`).
   - host with `opponentPubkey === null`: only a hello with
     `content.role === 'guest'` and `content.rounds === state.rounds` may bind;
     commit/reveal before binding → return state.
7. **hello**: `content.role` must be the opposite of `state.myRole`, else
   return state. `content.rounds !== state.rounds` → append warning
   `'rounds mismatch'`, return state. `theirHello` already set → return state.
   Else set `theirHello = content`, `opponentPubkey = event.pubkey`, and if
   phase is `'lobby'` → `'ready'`.
8. **commit**: `content.rounds === state.rounds` and `HEX64.test(content.hash)`
   else return state. If `theirCommit` already set: different hash → append
   warning `'conflicting commit'` (only once), return state either way.
   Else set `theirCommit = content`; if `myCommit` → phase `'reveal'`;
   if `pendingReveal` → move it to `theirReveal`, clear `pendingReveal`.
9. **reveal**: `typeof content.pattern === 'string'` and
   `HEX32.test(content.salt)` else return state. `theirReveal` already set →
   return state. If `theirCommit` → `theirReveal = content`,
   else `pendingReveal = content` (relay reordering tolerance).

Note the reordered gate: the gen check (rule 4) applies to hello/commit/reveal
only — rematch was fully handled in rule 2, and chat never reaches the
reducer.

### 5.3 `applyLocal(state, action)`

- `{type:'lock', hash, pattern, salt}`: only when `phase === 'ready'`;
  requires `isValidPattern(pattern, state.rounds)`, `HEX64.test(hash)`,
  `HEX32.test(salt)`, else return state. Sets
  `myCommit = {v:1,phase:'commit',room:roomId,rounds,hash,gen:state.gen}`,
  `myPattern`, `mySalt`; phase → `theirCommit ? 'reveal' : 'committed'`.
- `{type:'reveal'}`: only when `phase === 'reveal' && !myReveal`. Sets
  `myReveal = {v:1,phase:'reveal',room:roomId,pattern:myPattern,salt:mySalt,gen:state.gen}`.
- `{type:'rematch'}`: only when `phase === 'done' && !myRematch`; sets
  `myRematch = true`. If `theirRematch` is already held, perform
  `resetForRematch(state, theirRematch.gen)`.
- `{type:'timeout'}`: unless phase is `done|void`, set phase `'void'`,
  `voidReason = 'timeout'`.
- Anything else → return state.

`resetForRematch(state, gen)` (pure): `initialState({roomId, myPubkey,
myRole, rounds, opponentPubkey})` from the current state's identity fields,
then `{...fresh, gen}` — a fresh match at the new generation in the SAME
room. The opponent's old signal is deliberately NOT carried over: a stale
`theirRematch` surviving into the new generation would mislabel the next
result screen and corrupt a follow-up rematch's generation (found live in
WP16 testing). After a reset the app republishes hello for the new gen
(§3 retry rule covers the reset race).

### 5.4 `settle(state)` (async)

- Unless `phase === 'reveal' && myReveal && theirReveal` → return state.
- `v = await validateReveal(roomId, opponentPubkey, theirCommit, theirReveal)`;
  `!v.ok` → `{...state, phase:'void', voidReason:'bad-reveal'}`.
- Host pattern = `myRole === 'host' ? myPattern : theirReveal.pattern`;
  guest pattern = the other one. **Left = host, always.**
- `result = { ...matchResult(hostPattern, guestPattern), hostPubkey, guestPubkey }`
  (pubkeys resolved by role); phase `'done'`.

## 6. `scripts/nostr-net.js` — browser-only wrapper (global `Net`, uses `B2SNostr`)

Vendored bundle `vendor/nostr-tools.bundle.js` is copied byte-identical from
`projects/blue2scale-nostr/www/assets/js/vendor/nostr-tools.bundle.js`
(nostr-tools 2.27). It defines global `B2SNostr` with: `SimplePool`,
`finalizeEvent`, `generateSecretKey`, `getPublicKey`, `verifyEvent`, `nip19`,
`BunkerSigner`, `createNostrConnectURI`.

| Member | Behavior |
|---|---|
| `RELAYS` | the three defaults in §3 |
| `identity()` | `{sk: Uint8Array, pubkey}`; reuse `sessionStorage['nostr-rps-sk']` (64-hex) else `generateSecretKey()` and store hex. Never log the sk. |
| `pool()` | `new B2SNostr.SimplePool()` |
| `buildTemplate(roomId, contentObj, targetPubkey)` | `{kind:7777, created_at: Math.floor(Date.now()/1000), tags:[['app','nostr-rps'],['room',roomId],['p',targetPubkey]], content: JSON.stringify(contentObj)}` |
| `publish(pool, relays, template, sk)` (async) | `finalizeEvent(template, sk)`; `pool.publish`; resolve with the signed event on FIRST relay OK, reject only if all fail or 4 s elapse. Returns the event. |
| `subscribe(pool, relays, myPubkey, since, onEvent, onStatus)` | filter per §3; wrapper dedupes ids, `verifyEvent`, freshness per §4, then `onEvent(ev)`; every 2 s call `onStatus(connectedCount)` from `pool.listConnectionStatus()`; returns `{close()}` clearing timer + subscription |
| `inviteHash({roomId, pubkey, rounds, created, relays})` | `'#r=…&pk=…&n=…&t=…'` (+`&relays=…` only when relays differ from defaults) |
| `parseInvite(hash)` | strict: `r` 16-hex, `pk` 64-hex, `n` int 1–15, `t` positive int; optional `relays` all `wss://`; anything invalid → `null`. Returns `{roomId, pubkey, rounds, created, relays}` (defaults when absent). |

## 7. Known limitations (document, do not "fix" in v1)

- **Abort**: a player who never reveals voids the match (`timeout`, 120 s
  without phase progress). No stake/slashing — friends only.
- **Metadata is public**: relays (and anyone with the roomId) can see who
  played and the patterns after reveal. Commits hide patterns only until
  reveal. No encryption in v1; do not claim otherwise.
- **Chat is plaintext** (see §3): same public exposure as match metadata;
  the UI must say "public · unencrypted". v2 upgrade: NIP-17 gift-wrapped
  DMs (NIP-59 seal/wrap + NIP-44) — blocked on rebuilding the vendored
  nostr-tools bundle with nip44/nip59 exports.
- **Conflicting commits**: first commit received wins locally; two clients
  could disagree on double-commit. Warning shown; friends threat model.
- **Link = seat**: whoever opens the invite link first binds the guest seat.
- Ephemeral keys: identity lasts one tab session; npub display only.

## 8. UI requirements (`online.html`, `scripts/nostr-app.js`)

Reuses `RPS.css` + `images/*-emoji-neon.png` + `images/*-emoji.png`.

### 8.0 Aesthetic — "retro cypherpunk" (user requirement)

Keep the existing look: near-black background (`rgb(25,25,25)`), neon
lime/magenta/cyan, arial body, simple 2px borders, transparent button faces.
Enhance two-player mode with a restrained 80s retro-digital layer: "a real
retro game, exciting to look at, not boring, not overwhelming, not cheesy."

Hard rules (lightweight/fast/simple is a user requirement):
- **CSS-only motion.** No canvas, WebGL, GIF, video, sprite sheets,
  particles, parallax, sound, or any animation library.
- **No webfont downloads.** Headers use the system monospace stack:
  `ui-monospace, "Cascadia Code", "Courier New", monospace`.
- **No new asset downloads** beyond the existing `images/` PNGs. Relays are
  the only network requests.
- **Budget:** all new CSS lives in `online.html`'s own `<style>` block
  (`RPS.css` is never modified): ≤ 140 added lines (raised from 120 by the
  chat side panel), ≤ 12 `@keyframes`
  (raised from 4 by user-directed round-cue work — see §8.1).
- **No blinking** faster than 3 flashes/second anywhere.

Allowed touches (each cheap; pick from this list only):
1. **Scanline veil** — fixed `::after` on the page,
   `repeating-linear-gradient(0deg, rgba(0,0,0,.14) 0 2px, transparent 2px 4px)`,
   `pointer-events: none`, fully static (no animation).
2. **Headers** (title, round label, banner): monospace, uppercase,
   `letter-spacing: .12em`, `text-shadow: 0 0 6px currentColor`.
3. **Square corners** on new elements (`border-radius: 0`), 2px solid neon
   borders; hover/focus adds `box-shadow: 0 0 10px <neon-color>` (120 ms
   transition on transform/box-shadow only, opt-in under
   `@media (prefers-reduced-motion: no-preference)`).
4. **Pixel-crisp hands** — `image-rendering: pixelated` on hand PNGs.
5. **Result banner** — 2px neon border + glow + one-shot `banner-in`
   (opacity + `translateY(6px)` → 0, 250 ms, opt-in no-preference).
6. **Optional sweep bar** — one arena element, `translateY` keyframe,
   7 s linear infinite, `opacity: .06`, transform-only, omitted under
   reduced motion. At most ONE such ambient animation on the page.

Forbidden: sprite sheets, particle effects, parallax, blinking text,
canvas/WebGL rendering, downloaded fonts, any library.

### 8.0.1 Palette discipline (user-directed)

- **Blue (cyan)** — primary structure: nav buttons, chevron/house line-art,
  HUD corner brackets, glowing divider rules, default borders, status accents.
- **White** — body and label text (`--text-color`).
- **Green (lime)** — occasional, game-critical only: the lock button, the
  winner's glow/flash, score pulse, blank-square frames (they mirror the
  green hand-PNG frames), copy-success tip.
- **Magenta** — very occasional touch: the clear button, lose state, LOSER
  cue word. Never for structure.

### 8.0.2 Navigation (user-directed)

A `.nav` row sits at the top of `online.html` (above `#status-line`): an
icon-only **back** button (left-chevron inline SVG, `aria-label="Go back"`,
`history.back()` with an `index.html` fallback) and a **Home** link to
`index.html` (house line-art SVG + visible label). A glowing divider rule
(`.nav-rule`) fills the remaining row width. **Escape** performs the same
back navigation (works even with focus in an input). Icon SVGs are inline,
`stroke="currentColor"`, `aria-hidden="true"` — the control carries the
accessible name. Neon HUD corner brackets (`.hud`, diagonal pair, cyan) sit
on the page frame as line-art dressing.

### 8.0.3 Chat side panel (user-directed, plaintext per §3)

A `.stage` wrapper flexes `.game-container` + `#chat-panel` and centers them;
closing the panel removes it from layout so the game re-centers. The panel
(`aside`, `aria-label="Chat"`, hidden by default) has: a header ("CHAT" +
"public · unencrypted" note + right-chevron close button), a scrollable log
(`role="log" aria-live="polite"`, rendered via textContent only), an empty
state that discloses the public nature, and an input row (≤280 chars, Enter
or the line-art send button submits). The toggle lives in the nav row
(bubble line-art + chevron + green unread dot, `aria-expanded`/`aria-controls`
synced, visible only while a room exists — the room IS the chat channel).
Messages: opponent text in white with a cyan HOST/GUEST tag; failed sends
show magenta with click-to-retry (re-publishes the same text). Under
900 px viewport width the panel overlays fixed-right instead of squeezing
the game. Chevron rotation and any slide are gated for reduced motion.

### 8.1 Round cues — fist-bump sequencing (user-directed, WP7–WP10)

Choices are HIDDEN between rounds: hands display as blank neon squares
(`.hand.hidden` — CSS ::before frame, img hidden). At game start the blank
squares grow in (`grow-blank`); per round a short hidden beat is followed by
the reveal — throws turn over at the last second with a quick `reveal-pop` —
then BOTH hands rotate and slide inward together (`bump`, ~26 px each +
12° bottom-pivot tilt) and physically meet in the middle. At contact (~200 ms)
the winner gains the steady lime glow + brighter-green flash and eases back to
its spot; the loser takes a damage hit (`damage`: shrink to .8, spring back
with 1.12 overshoot, home at .55 s); the arena jolts (`shake`, ≤3 px, .3 s).
The loser never translates laterally and never flashes red; its hit reads as
a shrink-and-spring. The winner's glow is the steady 10px lime `drop-shadow`;
at contact it flashes brighter (`drop-shadow` 18px + `brightness(1.5)`; the
neon PNG line-art reads green → brighter green). **WINNER**/**LOSER** word
pops appear below the correct hands at contact (pop animation .8 s, removal
timer 800 ms after the pop: fired at contact, gone by contact+1000 ms — the
next round's contact is ≥ contact+910 ms later, so no stale timer can erase a
newer pop). Contact+850 ms: flash off, glow home, both hands back at their
spots — then both go back to blank squares for the next turn (loop order:
hidden beat 450 ms → reveal + pop 260 ms → bump + contact 200 ms → settle
850 ms → hide). Colors (glow, flash, word colors) show under reduced motion;
no tilt/slide/pop/shake movement does. The score line is two spans
(`#score-you`/`#score-them`); the number that just increments is written and
pulsed at contact (scale 1 → 1.5 → 1, green while grown). Tie rounds: throws
reveal, then quietly hide again — nothing moves.

- **Page structure**: two-player page linked from `index.html` (a visible
  "Play a friend online" button; `index.html` otherwise untouched). Back link
  to solo mode on the two-player page. Same dark theme, arial, centered
  `game-container` (widen to ~480px for two-hand layout).
- **Home state** (no invite hash): rounds selector (1/3/5/7/9, default 3) +
  "Create a game" button → generates room, sets `location.hash`, shows
  invite box. Guest arriving with hash skips home straight to game.
- **Pattern entry**: keyboard `1`/`2`/`3` **and** `r`/`p`/`s` (either case)
  append throws (§0 table); Backspace deletes last throw; on-screen neon
  hand buttons append too; Enter locks when enabled. Keys ignored while an
  `input`/`select`/`textarea` has focus. Chips show entered throws as
  ~40px `images/*-emoji.png` + counter "k of N throws". Lock button enabled
  only when phase `ready` AND pattern complete.
- **Hands/arena**: `#hand-left` = host, `#hand-right` = guest, using
  `images/rock-emoji-neon.png` etc. at ~80px, right hand mirrored
  (`transform: scaleX(-1)`). Player labels: `Host`/`Guest` + shortened npub
  (`npub…first9…last4` via `B2SNostr.nip19.npubEncode`) + "(you)".
- **Invite box**: readonly input `#invite-url` + copy button (see copy
  pattern below) + guest hint "Send this link to your friend".
- **Animation**: after `settle` → `done`, play rounds sequentially with
  **timer-based sequencing** (`await sleep(ms)` — never wait on
  `animationend`, it may not fire under reduced motion), following §8.1:
  blank squares grow in, then per round a hidden beat, the last-second
  reveal (`reveal-pop`), the inward bump with contact cues (glow + flash,
  damage, shake, word pops, score pulse), and back to blank squares.
  Update `#round-label` "Round i of N" and running score (`You 3 – 2 Friend`
  using existing `.wins`/`.losses`/`.ties` colors: lime/magenta/cyan).
- **CSS motion**: keyframes animate **transform/opacity only**, declared
  **inside `@media (prefers-reduced-motion: no-preference)`** (opt-in;
  static default is the correct final state). JS checks
  `matchMedia('(prefers-reduced-motion: reduce)')`: colors and word text
  still show, but no tilt/slide/pop/shake/grow movement. No flashing > 3/s.
- **Result banner** `role="status"`: "You win! 🎉" / "You lose 😅" /
  "Draw 🤝" from MY perspective (host = left), using existing result
  colors. Void maps `voidReason` to friendly text. `#again-btn` becomes
  **"Run it back"** for BOTH roles (same room, same link — §3 rematch):
  click → publish the `rematch` event (`gen = state.gen + 1`), applyLocal
  `{type:'rematch'}`, and if that reset the match, publish hello for the new
  gen. Waiting states in the status line: `myRematch && !theirRematch` →
  "Waiting for your opponent to run it back…"; `theirRematch && !myRematch`
  → "Your opponent wants a rematch — Run it back!". Both presses reset the
  same room to a fresh match at the new generation (no new invite link).
- **Copy button** (modern copy-button pattern):
  `<button type="button" command="--copy" commandfor="invite-url">` +
  capture `command` listener on document; feature-detect
  `'CommandEvent' in window`, else ONE click-listener fallback (register
  only one path). Confirmation bubble `role="status"` OUTSIDE the button,
  shown/hidden with opacity only, cleared after 2 s (clear pending timer on
  repeat), never disable the button, `navigator.clipboard.writeText` with
  visible "Copy failed" on rejection, append `\u00A0` when the message
  repeats the last one (VoiceOver).
- **Status line** `#status-line` `role="status"`: phase changes + relay
  connection count. Publish failure → status message + `#retry-btn`
  republishing the last pending template.
- **Timeout**: 120 s inactivity (reset on every phase change; not during
  `done`) fires `applyLocal {type:'timeout'}`.
- Scripts load in order with `defer`: `vendor/nostr-tools.bundle.js`,
  `scripts/nostr-game.js`, `scripts/nostr-net.js`, `scripts/nostr-app.js`.
  No external requests besides relays.

## 9. Files

```
repos/throwhands/
  PROTOCOL.md                  (this file — frozen contract)
  README.md                    (both modes: how to play/run/test, limitations)
  index.html                   (original solo game + one link to online.html)
  RPS.css                      (original, untouched)
  scripts/RPS.js               (original, untouched)
  images/                      (original, reused by both modes)
  online.html                  (two-player mode markup + CSS additions)
  scripts/nostr-game.js        (§5 — pure core + reducer)
  scripts/nostr-net.js         (§6)
  scripts/nostr-app.js         (UI state machine + animation, §8)
  vendor/nostr-tools.bundle.js (byte-identical copy from blue2scale-nostr)
  serve.mjs                    (static server, port 8390, no deps)
  tests/load-nostr.cjs         (loads vendor bundle in Node: new Function(src + '; return B2SNostr;'))
  tests/game.test.cjs          (core unit tests + crypto vectors)
  tests/e2e.test.cjs           (two-player simulation through the reducer)
```

Tests run with `node --test tests/` from `repos/throwhands` (Node 20+;
`globalThis.crypto` available; no WebSocket in Node — the net layer is not
unit-tested there; reducer simulation covers game logic end to end).

## 10. Test vectors (WP1 must pass exactly)

1. `isValidPattern('1231223',7)` true; false: `('124',3)`, `('123',2)`,
   `('',1)`, `(123,3)` (not a string), `('123',0)`, `('123',16)`.
2. `roundResult` all 9 combos: (1,1)tie (1,2)right (1,3)left (2,1)left
   (2,2)tie (2,3)right (3,1)right (3,2)left (3,3)tie.
3. `matchResult('123','231')` → winner `'right'`, rightWins 3, 3 rounds all
   `'right'`; `('111','333')` → winner `'left'` leftWins 3;
   `('1212','1212')` → ties 4 winner `'draw'`; `('12','231')` throws;
   `('14','23')` throws.
4. `commitHash('0123456789abcdef', 'f'×64, '123', '00112233445566778899aabbccddeeff')`
   === `createHash('sha256').update(\`${room}:${pubkey}:123:${salt}\`,'utf8').digest('hex')`
   computed IN THE TEST with `node:crypto` (independent of WebCrypto).
5. `validateReveal`: happy path built from same fixtures → `{ok:true,…}`;
   tampered pattern `'321'` → `'hash-mismatch'`; salt `'zz'×16` → `'bad-salt'`;
   pattern `'124'` (rounds 3) → `'bad-pattern'`; commit `{}` → `'no-commit'`
   (order matters).
6. NIP-19 vector: `nip19.npubEncode('3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d')`
   === `'npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6'`
   and decode round-trips.
7. Event id independence: sk = 32 bytes all 0 except last = 1;
   `ev = finalizeEvent({kind:7777, created_at:1700000000,
   tags:[['app','nostr-rps'],['room','0123456789abcdef']], content:'{"v":1}'}, sk)`;
   expected id = `sha256(JSON.stringify([0, ev.pubkey, 1700000000, 7777, ev.tags, ev.content]))`
   computed with `node:crypto`; `verifyEvent(ev) === true`; tampered copy
   (content changed) → `verifyEvent` false.
8. `randomHex(8)` matches `/^[0-9a-f]{16}$/` and two calls differ;
   `newRoomId()` length 16; `newSalt()` length 32.