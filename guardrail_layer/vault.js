'use strict';
/*
 * Secret vault. Detects secrets in outbound text, swaps them for stable placeholders,
 * and restores them (tool-call arguments only, decided by the caller).
 * The placeholder<->secret map lives in memory only. Nothing here touches disk.
 *
 * Placeholder = __SECRET_<TYPE>_<6 hex of HMAC(secret)>__. The HMAC key is per process,
 * so the same secret maps to the same placeholder on every turn (the IDE resends the raw
 * history each turn, and a stable placeholder keeps the provider prompt cache valid).
 */
const crypto = require('crypto');
const { CFG } = require('./config');

const KEY = crypto.randomBytes(32);
const PH_PREFIX = '__SECRET_';
const PH_RX = /__SECRET_[A-Z0-9_]+_[0-9a-f]{6}__/g;
const vault = new Map(); // placeholder -> secret

const SKIP_KEYS = new Set(['model', 'role', 'type', 'id', 'call_id', 'tool_call_id', 'name', 'object', 'status', 'finish_reason', 'prompt_cache_key', 'stream']);

function entropy(s) {
  const f = {};
  for (const c of s) f[c] = (f[c] || 0) + 1;
  let h = 0;
  for (const k in f) { const p = f[k] / s.length; h -= p * Math.log2(p); }
  return h;
}

// group: capture group holding the secret (0 = whole match). minEntropy: optional filter.
const PATTERNS = [
  { type: 'PRIVATE_KEY', rx: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { type: 'AWS_KEY', rx: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'GITHUB_TOKEN', rx: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { type: 'API_KEY', rx: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { type: 'GOOGLE_KEY', rx: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'SLACK_TOKEN', rx: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { type: 'STRIPE_KEY', rx: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'JWT', rx: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { type: 'BEARER', rx: /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)/g, group: 1 },
  {
    type: 'ENV_SECRET',
    rx: /\b([A-Za-z][A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*["']?[ \t]*[=:][ \t]*["']?)([^\s"'#,;}{]{12,})/gi,
    group: 2,
    minEntropy: 3.0,
  },
];

function placeholderFor(type, secret) {
  const h = crypto.createHmac('sha256', KEY).update(secret).digest('hex').slice(0, 6);
  return `${PH_PREFIX}${type}_${h}__`;
}

function remember(ph, secret) {
  if (vault.has(ph)) return;
  vault.set(ph, secret);
  while (vault.size > CFG.vaultMax) vault.delete(vault.keys().next().value);
}

/** Replace secrets in one string. Returns { text, hits: [{type, placeholder}] }. */
function scrub(text) {
  if (typeof text !== 'string' || text.length < 12) return { text, hits: [] };
  const hits = [];
  let out = text;
  for (const p of PATTERNS) {
    out = out.replace(p.rx, (...args) => {
      const m = args[0];
      const secret = p.group ? args[p.group] : m;
      if (!secret || secret.includes(PH_PREFIX)) return m;
      if (p.minEntropy && entropy(secret) < p.minEntropy) return m;
      const ph = placeholderFor(p.type, secret);
      remember(ph, secret);
      hits.push({ type: p.type, placeholder: ph });
      return p.group ? m.replace(secret, ph) : ph;
    });
  }
  return { text: out, hits };
}

/** Walk a parsed JSON body and scrub every string leaf in place. Returns all hits. */
function scrubDeep(node, hits = []) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (typeof node[i] === 'string') { const r = scrub(node[i]); node[i] = r.text; hits.push(...r.hits); }
      else scrubDeep(node[i], hits);
    }
  } else if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) {
      if (SKIP_KEYS.has(k)) continue;
      if (typeof node[k] === 'string') { const r = scrub(node[k]); node[k] = r.text; hits.push(...r.hits); }
      else scrubDeep(node[k], hits);
    }
  }
  return hits;
}

/**
 * Restore placeholders. jsonSafe escapes the secret for embedding inside a JSON string
 * (tool-call `arguments` is itself JSON text). Returns { text, count }.
 */
function rehydrate(text, jsonSafe = false) {
  if (typeof text !== 'string' || !text.includes(PH_PREFIX)) return { text, count: 0 };
  let count = 0;
  const out = text.replace(PH_RX, ph => {
    const s = vault.get(ph);
    if (s === undefined) return ph;
    count++;
    return jsonSafe ? JSON.stringify(s).slice(1, -1) : s;
  });
  return { text: out, count };
}

/** True when `text` ends with something that may be the start of a placeholder. */
function endsWithPartialPlaceholder(text) {
  const start = Math.max(0, text.length - 64);
  for (let i = text.indexOf('_', start); i !== -1; i = text.indexOf('_', i + 1)) {
    const tail = text.slice(i);
    if (tail.length <= PH_PREFIX.length) { if (PH_PREFIX.startsWith(tail)) return true; continue; }
    if (tail.startsWith(PH_PREFIX) && !tail.slice(2).includes('__')) return true;
  }
  return false;
}

const size = () => vault.size;
function sizeByType() {
  const by = {};
  for (const ph of vault.keys()) { const t = ph.slice(PH_PREFIX.length).replace(/_[0-9a-f]{6}__$/, ''); by[t] = (by[t] || 0) + 1; }
  return by;
}
const clear = () => vault.clear();

module.exports = { scrub, scrubDeep, rehydrate, endsWithPartialPlaceholder, size, sizeByType, clear, PH_RX };
