// Loads the vendored nostr-tools bundle (global B2SNostr) inside Node.
// Node 20: globalThis.crypto exists; WebSocket may be absent — the bundle guards it.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(
  path.join(__dirname, '..', 'vendor', 'nostr-tools.bundle.js'),
  'utf8'
);

module.exports = new Function(src + '; return B2SNostr;')();
