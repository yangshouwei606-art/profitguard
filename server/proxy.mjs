// ProfitGuard local key proxy.
//
// Holds COINGECKO_API_KEY server-side and forwards read-only GET requests to
// the CoinGecko Pro API, so the Analyst key never ships in the client bundle
// and is never committed. Run:  npm run proxy   (reads .env in project root)
//
//   GET /api/coingecko/__status            -> { ok, hasKey }
//   GET /api/coingecko/onchain/...         -> https://pro-api.coingecko.com/api/v3/onchain/...
//   GET /api/coingecko/<anything>          -> https://pro-api.coingecko.com/api/v3/<anything>

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Minimal .env loader (no dependency).
try {
  const envText = fs.readFileSync(path.join(root, '.env'), 'utf8');
  for (const line of envText.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {
  /* no .env — key may come from the shell environment */
}

const KEY = process.env.COINGECKO_API_KEY || '';
const PORT = Number(process.env.PROXY_PORT || 8787);
const UPSTREAM = 'https://pro-api.coingecko.com/api/v3';

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'accept, content-type');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.method !== 'GET') {
    res.writeHead(405, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'read-only proxy: GET only' }));
  }

  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/coingecko/__status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, hasKey: Boolean(KEY) }));
  }
  if (!url.pathname.startsWith('/api/coingecko/')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'not found' }));
  }
  if (!KEY) {
    res.writeHead(503, { 'content-type': 'application/json' });
    return res.end(
      JSON.stringify({ error: 'COINGECKO_API_KEY not set — copy .env.example to .env and add your key' }),
    );
  }

  const upstreamPath = url.pathname.replace('/api/coingecko', '');
  const upstreamUrl = `${UPSTREAM}${upstreamPath}${url.search}`;
  try {
    const upstream = await fetch(upstreamUrl, {
      headers: { accept: 'application/json', 'x-cg-pro-api-key': KEY },
    });
    const body = await upstream.text();
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') || 'application/json',
    });
    res.end(body);
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `upstream fetch failed: ${err.message}` }));
  }
});

server.listen(PORT, () => {
  console.log(
    `ProfitGuard proxy on http://localhost:${PORT} — CoinGecko key ${KEY ? 'loaded' : 'NOT set (app will use public/sample data)'}`,
  );
});
