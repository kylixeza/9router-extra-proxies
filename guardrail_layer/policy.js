'use strict';
/*
 * Tool-call policy. Rules live in policy.json (reloaded when the file changes).
 * Strongest verdict wins: deny > prompt > allow.
 */
const fs = require('fs');
const { CFG } = require('./config');

const RANK = { allow: 0, prompt: 1, deny: 2 };
const SHELL_TOOL_RX = /(bash|shell|exec|run_command|terminal|command|sh$)/i;
const WRITE_TOOL_RX = /(write|edit|replace|create|patch|delete|remove|rename|move|str_replace|apply)/i;
const COMMAND_KEY_RX = /^(command|cmd|script|shell|commandline|input)$/i;
const PATH_KEY_RX = /(path|file|filename|target|dest)/i;

let loaded = { mtimeMs: -1, rules: [], errors: [] };

function load() {
  let st;
  try { st = fs.statSync(CFG.policyFile); } catch (e) { loaded = { mtimeMs: -2, rules: [], errors: [`policy file unreadable: ${e.message}`] }; return loaded; }
  if (st.mtimeMs === loaded.mtimeMs) return loaded;
  const next = { mtimeMs: st.mtimeMs, rules: [], errors: [] };
  try {
    const j = JSON.parse(fs.readFileSync(CFG.policyFile, 'utf8'));
    for (const r of j.rules || []) {
      try {
        if (!r.id || !RANK.hasOwnProperty(r.action) || !['command', 'write_path', 'any_text'].includes(r.scope)) throw new Error('needs id, scope (command|write_path|any_text), action (allow|prompt|deny)');
        next.rules.push({ id: r.id, scope: r.scope, action: r.action, reason: r.reason || '', pattern: r.pattern, flags: r.flags || '', rx: new RegExp(r.pattern, r.flags || '') });
      } catch (e) { next.errors.push(`rule ${r && r.id}: ${e.message}`); }
    }
  } catch (e) { next.errors.push(`policy.json: ${e.message}`); }
  loaded = next;
  return loaded;
}

function tryParse(s) { try { return JSON.parse(s); } catch (_) { return null; } }

function leaves(node, key, out) {
  if (typeof node === 'string') out.push({ key: key || '', value: node });
  else if (Array.isArray(node)) node.forEach(v => leaves(v, key, out));
  else if (node && typeof node === 'object') for (const k of Object.keys(node)) leaves(node[k], k, out);
  return out;
}

/** call = { name, args } where args is a JSON string or an object. */
function evaluate(call) {
  const { rules, errors } = load();
  const name = String(call.name || '');
  const raw = typeof call.args === 'string' ? call.args : JSON.stringify(call.args || {});
  const obj = typeof call.args === 'string' ? tryParse(call.args) : call.args;
  const strings = obj ? leaves(obj, '', []) : [{ key: '', value: raw }];

  const shell = SHELL_TOOL_RX.test(name);
  const commands = strings.filter(s => shell || COMMAND_KEY_RX.test(s.key)).map(s => s.value);
  const paths = WRITE_TOOL_RX.test(name) ? strings.filter(s => PATH_KEY_RX.test(s.key)).map(s => s.value) : [];

  const matched = [];
  for (const r of rules) {
    const subjects = r.scope === 'command' ? commands : r.scope === 'write_path' ? paths : [raw];
    if (subjects.some(t => r.rx.test(t))) matched.push(r);
  }
  let action = 'allow';
  for (const r of matched) if (RANK[r.action] > RANK[action]) action = r.action;
  const top = matched.filter(r => r.action === action);
  const subject = commands[0] || paths[0] || raw;
  return {
    action,
    rules: matched.map(r => r.id),
    reason: top.map(r => r.reason).filter(Boolean).join(' '),
    subject,
    policyErrors: errors,
  };
}

function describe() {
  const { rules, errors } = load();
  return { rules: rules.map(({ id, scope, action, reason, pattern, flags }) => ({ id, scope, action, reason, pattern, flags })), errors };
}

module.exports = { evaluate, describe, load };
