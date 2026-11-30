'use strict';
// Serves the dashboard shell, its assets and the JSON API for it. Nothing here returns a secret.
const fs = require('fs');
const pathMod = require('path');
const { CFG, stats } = require('./config');
const vault = require('./vault');
const policy = require('./policy');
const audit = require('./audit');
const { sendJson, readBody } = require('./handler');

const DIR = pathMod.join(__dirname, 'dashboard');
const TYPES = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html', '.svg': 'image/svg+xml' };

function sendFile(res, file) {
  try {
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'content-type': TYPES[pathMod.extname(file)] || 'application/octet-stream', 'content-length': body.length, 'cache-control': 'no-cache' });
    res.end(body);
  } catch (e) { sendJson(res, 404, { error: 'asset missing' }); }
}

async function handleApi(req, res) {
  const u = req.url.split('?')[0];
  const qs = new URL(req.url, 'http://x').searchParams;

  if (req.method === 'GET' && (u === '/dashboard' || u === '/dashboard/')) return sendFile(res, pathMod.join(DIR, 'guardrail.html'));
  if (req.method === 'GET' && u.startsWith('/dashboard/assets/')) {
    const p = pathMod.normalize(pathMod.join(DIR, u.slice('/dashboard/assets/'.length)));
    if (!p.startsWith(DIR + pathMod.sep)) return sendJson(res, 403, { error: 'forbidden' });
    return sendFile(res, p);
  }

  if (req.method === 'GET' && u === '/api/overview') {
    return sendJson(res, 200, {
      stats: { ...stats, vaultEntries: vault.size(), vaultByType: vault.sizeByType() },
      config: { scrub: CFG.scrubEnabled, firewall: CFG.firewallEnabled, dialog: CFG.dialogEnabled && process.platform === 'darwin', target: CFG.target, port: CFG.port },
    });
  }
  if (req.method === 'GET' && u === '/api/audit') {
    const limit = Math.min(500, parseInt(qs.get('limit') || '200', 10) || 200);
    return sendJson(res, 200, { entries: audit.list({ limit, action: qs.get('action') || '' }) });
  }
  if (req.method === 'GET' && u === '/api/policy') return sendJson(res, 200, { ...policy.describe(), hits: stats.byRule });

  if (req.method === 'POST' && u === '/api/check') {
    let b = {};
    try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); } catch (_) { return sendJson(res, 400, { error: 'invalid JSON' }); }
    const tool = String(b.tool || '').trim();
    const input = String(b.input || '');
    if (!tool || !input) return sendJson(res, 400, { error: 'tool and input are required' });
    const field = /(write|edit|replace|create|patch|delete|remove|rename|move|apply)/i.test(tool) ? 'path' : 'command';
    const v = policy.evaluate({ name: tool, args: JSON.stringify({ [field]: input }) });
    return sendJson(res, 200, { action: v.action, rules: v.rules, reason: v.reason, checkedAs: field });
  }
  return sendJson(res, 404, { error: 'unknown api' });
}

module.exports = { handleApi };
