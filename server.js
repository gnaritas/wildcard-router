#!/usr/bin/env node
/**
 * wildcard-router — OnSmalltalk Media infrastructure (websites lane, card t_a5198df8)
 *
 * One Railway service holding the wildcard custom domain *.onsmalltalk.com.
 * Every <slug>.onsmalltalk.com subdomain without its own exact DNS record lands
 * here; we map slug -> origin service host (map.json, generated from lane.db by
 * tools/gen_map.py) and reverse-proxy. Dumb + stateless: no client logic, no
 * secrets, no database. Redeploy with a fresh map.json to add sites.
 *
 * Header policy:
 *   host              -> origin's own host (Railway edge routes on its generated
 *                        domain; per-slug custom domains are deleted at cutover,
 *                        so the origin host must be what routes)
 *   x-forwarded-host  -> original <slug>.onsmalltalk.com (truth of where asked)
 *   x-forwarded-for   -> client IP chain
 *   x-forwarded-proto -> https
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const MAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'map.json'), 'utf8'));
const PORT = parseInt(process.env.PORT || '8080', 10);
const UPSTREAM_TIMEOUT_MS = 60000;

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Site being set up</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
         background: #0f1115; color: #e8e8e8; display: flex; align-items: center;
         justify-content: center; min-height: 100vh; margin: 0; }
  .card { text-align: center; padding: 2rem; max-width: 32rem; }
  h1 { font-size: 1.4rem; font-weight: 600; margin: 0 0 .75rem; }
  p { color: #9aa0a6; line-height: 1.5; margin: 0; }
  .brand { margin-top: 2rem; font-size: .8rem; color: #6b7078; }
</style>
</head>
<body>
  <div class="card">
    <h1>This site is being set up — check back shortly.</h1>
    <p>The page you asked for is not live yet. If you own this business and want a website like this, we build them fast.</p>
    <div class="brand">OnSmalltalk Media</div>
  </div>
</body>
</html>`;

function slugOf(hostHeader) {
  if (!hostHeader) return null;
  let h = String(hostHeader).trim().toLowerCase();
  const at = h.lastIndexOf('@');
  if (at >= 0) h = h.slice(at + 1);
  const colon = h.indexOf(':');
  if (colon >= 0) h = h.slice(0, colon);
  const parts = h.split('.');
  // Require at least two labels (slug.onsmalltalk.com); a bare hostname is not a slug.
  if (parts.length < 2) return null;
  return parts[0] || null;
}

function log(host, status, ms, bytes) {
  // one line per request for ops: ts host status ms bytes
  console.log(`${new Date().toISOString()} ${host || '-'} ${status} ${ms}ms ${bytes}B`);
}

function sendText(res, code, body, type) {
  const buf = Buffer.from(body);
  res.writeHead(code, {
    'content-type': type || 'text/plain; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

function proxy(slug, req, res) {
  const origin = MAP[slug];
  if (!origin) return sendText(res, 404, NOT_FOUND_PAGE, 'text/html; charset=utf-8');

  let u;
  try { u = new URL(origin); } catch (e) {
    log(req.headers.host, 500, 0, 0);
    return sendText(res, 500, 'bad map entry');
  }

  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
  }
  headers.host = u.host; // edge routes on the origin's own generated domain
  const origHost = req.headers.host || '';
  headers['x-forwarded-host'] = origHost;
  headers['x-forwarded-proto'] = 'https';
  const xff = req.headers['x-forwarded-for'];
  const ip = (req.socket && req.socket.remoteAddress) || '';
  headers['x-forwarded-for'] = xff ? `${xff}, ${ip}` : ip;

  const t0 = Date.now();
  let bytes = 0;
  const preq = https.request({
    hostname: u.hostname,
    port: u.port || 443,
    path: req.url,
    method: req.method,
    headers,
    timeout: UPSTREAM_TIMEOUT_MS,
  }, (pres) => {
    const outHeaders = {};
    for (const [k, v] of Object.entries(pres.headers)) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders[k] = v;
    }
    res.writeHead(pres.statusCode, outHeaders);
    pres.on('data', (chunk) => { bytes += chunk.length; });
    pres.on('end', () => log(origHost, pres.statusCode, Date.now() - t0, bytes));
    pres.pipe(res);
  });

  preq.on('timeout', () => { preq.destroy(new Error('upstream timeout')); });
  preq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    }
    res.end('upstream error');
    log(origHost, 502, Date.now() - t0, bytes);
  });

  req.pipe(preq);
}

const server = http.createServer((req, res) => {
  const host = req.headers.host;
  if (req.url === '/healthz' || req.url === '/healthz/') {
    sendText(res, 200, JSON.stringify({ ok: true, mapped: Object.keys(MAP).length }), 'application/json');
    return;
  }
  const slug = slugOf(host);
  if (!slug || !MAP[slug]) {
    sendText(res, 404, NOT_FOUND_PAGE, 'text/html; charset=utf-8');
    log(host, 404, 0, NOT_FOUND_PAGE.length);
    return;
  }
  proxy(slug, req, res);
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.listen(PORT, () => {
  console.log(`wildcard-router listening on :${PORT}, ${Object.keys(MAP).length} slugs mapped`);
});
