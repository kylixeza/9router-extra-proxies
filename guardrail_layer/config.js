'use strict';
const http = require('http');
const https = require('https');
const pathMod = require('path');

const num = (k, d) => { const v = parseInt(process.env[k] ?? '', 10); return Number.isFinite(v) ? v : d; };
const flag = (k, d) => { const v = process.env[k]; return v === undefined ? d : /^(1|true|yes|on)$/i.test(v); };

const CFG = {
  port: num('GUARDRAIL_PORT', 20133),
  target: process.env.GUARDRAIL_TARGET || 'http://127.0.0.1:20129',
  maxBodyBytes: 25 * 1024 * 1024,

  scrubEnabled: flag('GUARDRAIL_SCRUB', true),
  firewallEnabled: flag('GUARDRAIL_FIREWALL', true),
  dialogEnabled: flag('GUARDRAIL_DIALOG', true),
  dialogTimeoutSec: num('GUARDRAIL_DIALOG_TIMEOUT', 60),

  vaultMax: 5000,
  auditMax: 500,
  auditFile: process.env.GUARDRAIL_AUDIT_FILE || pathMod.join(__dirname, 'audit', 'verdicts.jsonl'),
  auditFileMaxBytes: 2 * 1024 * 1024,
  policyFile: process.env.GUARDRAIL_POLICY_FILE || pathMod.join(__dirname, 'policy.json'),
};

const targetUrl = () => new URL(CFG.target);
const transportFor = u => (u.protocol === 'https:' ? https : http);
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

const stats = {
  startedAt: new Date().toISOString(),
  requests: 0,
  requestsScrubbed: 0,
  secretsScrubbed: 0,
  scrubByType: {},
  spillScrubbed: 0,
  toolCallsChecked: 0,
  allowed: 0,
  denied: 0,
  prompted: 0,
  promptAllowed: 0,
  promptDenied: 0,
  rehydrated: 0,
  byRule: {},
};

module.exports = { num, flag, CFG, stats, targetUrl, transportFor, agent, httpsAgent };
