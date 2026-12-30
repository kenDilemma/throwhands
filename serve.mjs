// THROWHANDS — zero-dependency static file server (PROTOCOL.md §9).
// Serves the repository root (where index.html / online.html live) on port
// 8390. Node 20+, no dependencies.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8390;

const CONTENT_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  // Decode first so encoded traversal (%2e%2e, %2f, …) becomes real traversal
  // and is caught by the ROOT prefix check below (→ 403).
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    sendText(res, 400, 'Bad request');
    return;
  }

  const filePath = pathname === '/'
    ? path.join(ROOT, 'index.html')
    : path.resolve(ROOT, '.' + pathname);

  // Traversal guard: only paths under ROOT (or ROOT itself) are served.
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  const type = CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { 'Content-Type': type });
    res.end(data);
  } catch {
    sendText(res, 404, 'Not found');
  }
});

server.listen(PORT, () => {
  console.log(`THROWHANDS serving http://localhost:${PORT}`);
});