'use strict';
const { CFG, stats, targetUrl, transportFor, agent, httpsAgent } = require('./config');
const vault = require('./vault');
const policy = require('./policy');
const audit = require('./audit');
const firewall = require('./firewall');

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0, tooBig = false;
    req.on('data', c => { n += c.length; if (n > limit) { tooBig = true; return; } chunks.push(c); });
    req.on('end', () => tooBig ? reject(Object.assign(new Error('request body too large'), { status: 413 })) : resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', c => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    stream.on('aborted', () => reject(new Error('upstream aborted')));
  });
}

// Each secret is reported once, even though the IDE resends it every turn.
const reported = new Set();

function scrubRequest(body, convId) {
  const hits = vault.scrubDeep(body);
  if (!hits.length) return 0;
  stats.requestsScrubbed++;
  const fresh = [];
  for (const h of hits) {
    if (reported.has(h.placeholder)) continue;
    reported.add(h.placeholder);
    while (reported.size > 5000) reported.delete(reported.values().next().value);
    fresh.push(h);
  }
  if (fresh.length) {
    const types = {};
    for (const h of fresh) { types[h.type] = (types[h.type] || 0) + 1; stats.scrubByType[h.type] = (stats.scrubByType[h.type] || 0) + 1; }
    stats.secretsScrubbed += fresh.length;
    audit.record({ kind: 'scrub', action: 'scrub', convId, model: body.model || null, types, count: fresh.length, excerpt: fresh.map(h => h.placeholder).slice(0, 4).join(' ') });
  }
  return hits.length;
}

function filterKind(path) {
  if (/\/responses$/.test(path)) return 'responses';
  if (/\/chat\/completions$/.test(path)) return 'chat';
  return null;
}

async function handle(req, res) {
  const p = req.url.split('?')[0];
  if (p === '/guardrail-health') return sendJson(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()) });
  if (p === '/guardrail-stats') return sendJson(res, 200, { ...stats, vaultEntries: vault.size() });
  if (p === '/dashboard' || p === '/dashboard/' || p.startsWith('/dashboard/assets/') || p.startsWith('/api/')) {
    try { const { handleApi } = require('./dashboard'); return await handleApi(req, res); } catch (e) { return sendJson(res, 500, { error: e.message }); }
  }

  stats.requests++;
  let raw;
  try { raw = await readBody(req, CFG.maxBodyBytes); }
  catch (err) { return sendJson(res, err.status || 400, { error: { message: err.message, type: 'guardrail_proxy_error' } }); }

  const headers = { ...req.headers };
  delete headers.host; delete headers.connection; delete headers['keep-alive']; delete headers['transfer-encoding'];
  headers['accept-encoding'] = 'identity';
  const convId = String(req.headers['x-proxy-conversation-id'] || req.headers['x-conversation-id'] || 'conv_default');

  let payload = raw;
  let model = null;
  const isJsonPost = req.method === 'POST' && (req.headers['content-type'] || '').includes('application/json');
  if (CFG.scrubEnabled && isJsonPost && raw.length) {
    try {
      const body = JSON.parse(raw.toString('utf8'));
      if (body && typeof body === 'object') {
        model = body.model || null;
        if (scrubRequest(body, convId)) payload = Buffer.from(JSON.stringify(body), 'utf8');
      }
    } catch (_) {}
  }
  if (payload.length) headers['content-length'] = payload.length; else delete headers['content-length'];

  const url = new URL(req.url, targetUrl());
  const transport = transportFor(url);
  const kind = filterKind(p);
  const ctx = { kind, convId, model, path: p, subAgent: Boolean(req.headers['x-orch-model']) };

  let upReq = null;
  res.on('close', () => { if (!res.writableEnded && upReq) upReq.destroy(); });

  upReq = transport.request(url, { method: req.method, headers, agent: url.protocol === 'https:' ? httpsAgent : agent }, async upRes => {
    try {
      const ct = String(upRes.headers['content-type'] || '');
      const out = { ...upRes.headers };
      const watch = CFG.firewallEnabled && kind && upRes.statusCode === 200;
      if (watch && ct.includes('text/event-stream')) {
        delete out['content-length'];
        res.writeHead(upRes.statusCode, out);
        if (res.flushHeaders) res.flushHeaders();
        return firewall.filterSse(upRes, res, ctx);
      }
      if (watch && /json/.test(ct)) {
        const buf = await firewall.filterJson(await collect(upRes), ctx);
        delete out['transfer-encoding']; out['content-length'] = buf.length;
        res.writeHead(upRes.statusCode, out);
        return void res.end(buf);
      }
      res.writeHead(upRes.statusCode, out);
      upRes.on('error', () => res.destroy());
      upRes.pipe(res);
    } catch (err) {
      console.error('[guardrail] upstream response error:', err.message);
      sendJson(res, 502, { error: { message: err.message, type: 'guardrail_proxy_error' } });
    }
  });
  upReq.on('error', err => {
    if (res.headersSent) { res.destroy(); return; }
    sendJson(res, 502, { error: { message: err.message, type: 'guardrail_proxy_error' } });
  });
  upReq.end(payload.length ? payload : undefined);
}

module.exports = { handle, sendJson, readBody, scrubRequest };
