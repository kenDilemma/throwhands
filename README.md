# THROWHANDS

Rock–paper–scissors with hands. Two ways to play:

- **Solo mode** (the original, unchanged): you vs the computer. Keyboard
  `R`/`P`/`S`, auto-play with `A`, reset with `Backspace`. Open `index.html`.
- **Two-player over Nostr** (new): play a friend anywhere on the internet with
  no server. Open `online.html`, create a game, send the invite link, both
  type a secret pattern of throws, lock in, and both screens play the same
  match animation and show the same result.

## Two-player quick start

```powershell
# from this folder
node serve.mjs          # THROWHANDS serving http://localhost:8390
```

Then open two browser tabs (or two different browsers):

1. **Tab 1** — `http://localhost:8390` → "Play a friend online" → pick rounds →
   **Create a game** → **Copy** the invite link → send it to your friend.
2. **Tab 2** — paste the link → enter throws → **Lock it in!**
3. Both tabs enter their patterns, lock, and the match plays out on both.

> Testing tip: open a **new** tab, don't duplicate one — a duplicated tab
> copies the Nostr identity, and the game ignores its own echoes.

### How it's fair (no server, no trust needed)

Each side publishes only a **salted hash** of its pattern (commit). Neither
player publishes the actual throws (reveal) until **both** hashes are on the
relays, so nobody can copy or react to the other's hand. A reveal that doesn't
match the commit voids the match. Details and exact wire format:
[PROTOCOL.md](PROTOCOL.md).

- Events: Nostr kind `7777`, signed with an ephemeral per-tab keypair, carried
  by public relays (`relay.damus.io`, `nos.lol`, `relay.primal.net`).
- Identity lasts for the tab session; no `nsec` is ever entered or shown.
- Match data (who played whom, and patterns after reveal) is public to relays —
  commits hide patterns only until reveal. No encryption; don't use it for
  secrets, just dinner tabs and dish duty.

### Controls (two-player)

| Input | Action |
|---|---|
| `1` / `R` | Add ✊ rock to your pattern |
| `2` / `P` | Add ✋ paper |
| `3` / `S` | Add ✌️ scissors |
| `Backspace` | Delete last throw |
| `Enter` | Lock in (when complete) |

On-screen neon buttons work the same (primary input on mobile; the number
row / numpad is handy one-handed on desktop).

## Chat (v1 — plaintext)

The two-player mode has a built-in side chat: the bubble icon in the top nav
opens it, the chevron closes it (the game re-centers), and a green dot means
unread messages. It rides the same Nostr events as the game moves, which means
it is **public and unencrypted** — relays and anyone with the room id can read
it. Fine for "ready?" and trash talk; not for secrets. The panel says the same
thing in its header. Encrypted chat (NIP-17 gift-wrapped DMs) is the planned
upgrade — see PROTOCOL.md §7.

## Tests

```powershell
node --test tests/     # 27 tests: crypto vectors + full two-player simulation
```

## Known limitations (v1)

- A player who never locks or reveals voids the match after ~2 minutes
  (timeout). No stake, no slashing — this is for friends.
- The invite link is a seat: whoever opens it first joins the game.
- Double-commits: the first commit received wins locally (a warning shows).
- Ephemeral identity: refresh keeps it, new tab gets a fresh key; NIP-07 /
  NIP-46 signer support is a possible future upgrade.

## Credits

Original game: [kenDilemma/throwhands](https://github.com/kenDilemma/throwhands).
Two-player mode built on the vendored nostr-tools bundle from the
`blue2scale-nostr` project. Protocol contract: [PROTOCOL.md](PROTOCOL.md).
