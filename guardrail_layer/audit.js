'use strict';
/*
 * Audit trail. Stores verdicts only: type of secret, rule id, tool name and a scrubbed
 * excerpt. Raw secrets are never written. Ring buffer in memory, JSONL file for restarts.
 */
const fs = require('fs');
const pathMod = require('path');
const crypto = require('crypto');
const { CFG } = require('./config');

const ring = [];

function init() {
  try {
    const st = fs.statSync(CFG.auditFile);
    if (st.size > CFG.auditFileMaxBytes) {
      const lines = fs.readFileSync(CFG.auditFile, 'utf8').split('\n').filter(Boolean).slice(-CFG.auditMax);
      fs.writeFileSync(CFG.auditFile, lines.join('\n') + '\n');
    }
    const lines = fs.readFileSync(CFG.auditFile, 'utf8').split('\n').filter(Boolean).slice(-CFG.auditMax);
    for (const l of lines) { try { ring.push(JSON.parse(l)); } catch (_) {} }
  } catch (_) {}
}
init();

/** entry: { kind: 'tool'|'scrub', action, convId, model, tool, rules, types, excerpt, reason, decidedBy } */
function record(entry) {
  const e = { id: crypto.randomBytes(5).toString('hex'), ts: new Date().toISOString(), ...entry };
  ring.push(e);
  while (ring.length > CFG.auditMax) ring.shift();
  try {
    fs.mkdirSync(pathMod.dirname(CFG.auditFile), { recursive: true });
    fs.appendFile(CFG.auditFile, JSON.stringify(e) + '\n', () => {});
  } catch (_) {}
  return e;
}

function list({ limit = 200, action = '' } = {}) {
  const rows = action ? ring.filter(e => e.action === action) : ring;
  return rows.slice(-limit).reverse();
}

function reset() { ring.length = 0; }

module.exports = { record, list, reset };
