'use strict';
/*
 * Tool-call firewall. Reads tool calls out of an upstream response (JSON or SSE),
 * restores vault placeholders inside their arguments, evaluates the policy, then either
 * releases the response or replaces it with a plain assistant message.
 * Text deltas are never held and never rehydrated.
 */
const crypto = require('crypto');
const { execFile } = require('child_process');
const { CFG, stats } = require('./config');
const vault = require('./vault');
const policy = require('./policy');
const audit = require('./audit');

const esc = v => String(v == null ? '' : v).replace(/[\\"]/g, m => '\\' + m).replace(/[\r\n]+/g, ' ');
const excerpt = s => vault.scrub(String(s == null ? '' : s)).text.replace(/\s+/g, ' ').slice(0, 200);

function macPrompter({ tool, subject, rules, reason }) {
  return new Promise(resolve => {
    if (process.platform !== 'darwin') return resolve('deny');
    const msg = `The model wants to run a tool call that your policy marks as risky.\\n\\nTool: ${esc(tool)}\\nRule: ${esc(rules.join(', '))}\\nWhy: ${esc(reason)}\\n\\n${esc(excerpt(subject))}`;
    const script = `tell application "System Events"
      activate
      set r to display dialog "${msg}" with title "9router Guardrail" buttons {"Deny", "Allow"} default button "Deny" with icon caution giving up after ${CFG.dialogTimeoutSec}
      if gave up of r then return "TIMEOUT"
      return button returned of r
    end tell`;
    execFile('/usr/bin/osascript', ['-e', script], { timeout: (CFG.dialogTimeoutSec + 5) * 1000 }, (err, out) => {
      resolve(!err && String(out).trim() === 'Allow' ? 'allow' : 'deny');
    });
  });
}

let prompter = macPrompter;
const setPrompter = fn => { prompter = fn || macPrompter; };

/** calls: [{ name, args(JSON string) }]. Returns { ok, hydrated: string[], blocked: [{call, verdict, by}] } */
async function decide(calls, ctx) {
  const hydrated = [];
  const blocked = [];
  for (const call of calls) {
    const h = vault.rehydrate(call.args || '', true);
    stats.rehydrated += h.count;
    hydrated.push(h.text);
    stats.toolCallsChecked++;
    const v = policy.evaluate({ name: call.name, args: h.text });
    for (const id of v.rules) stats.byRule[id] = (stats.byRule[id] || 0) + 1;
    if (v.action === 'allow') { stats.allowed++; continue; }

    let outcome = 'deny';
    let by = 'policy';
    if (v.action === 'prompt') {
      stats.prompted++;
      if (!CFG.dialogEnabled || ctx.subAgent) by = ctx.subAgent ? 'no-dialog (sub-agent)' : 'no-dialog';
      else { outcome = await prompter({ tool: call.name, subject: v.subject, rules: v.rules, reason: v.reason }); by = 'user'; }
      outcome === 'allow' ? stats.promptAllowed++ : stats.promptDenied++;
    }
    if (outcome === 'deny') stats.denied++; else stats.allowed++;
    audit.record({
      kind: 'tool', action: v.action === 'prompt' ? 'ask' : 'deny', outcome, decidedBy: by,
      convId: ctx.convId, model: ctx.model, tool: call.name, rules: v.rules, reason: v.reason, excerpt: excerpt(v.subject),
    });
    if (outcome === 'deny') blocked.push({ call, verdict: v, by });
  }
  return { ok: blocked.length === 0, hydrated, blocked };
}

function denyText(blocked) {
  const lines = blocked.map(b => `- \`${b.call.name}\` blocked by rule \`${b.verdict.rules.join(', ')}\`: ${b.verdict.reason || 'policy'}${b.by === 'user' ? ' (you declined)' : ''}`);
  return `**Guardrail blocked a tool call.** The call was not sent to your IDE.\n${lines.join('\n')}\n\nChoose a safer way to do this, or ask the user to run it themselves.`;
}

/* ---------- non-streaming JSON ---------- */

function jsonCalls(obj) {
  const refs = [];
  for (const c of obj.choices || []) for (const tc of (c.message && c.message.tool_calls) || []) {
    if (tc && tc.function) refs.push({ name: tc.function.name, args: tc.function.arguments, set: v => { tc.function.arguments = v; } });
  }
  for (const it of obj.output || []) if (it && it.type === 'function_call') refs.push({ name: it.name, args: it.arguments, set: v => { it.arguments = v; } });
  return refs;
}

function denyJson(obj, text, kind) {
  if (kind === 'responses') {
    obj.output = [{ type: 'message', id: 'msg_guardrail_' + crypto.randomBytes(5).toString('hex'), status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }];
  } else {
    for (const c of obj.choices || []) { c.message = { role: 'assistant', content: text }; c.finish_reason = 'stop'; }
  }
}

async function filterJson(buf, ctx) {
  let obj;
  try { obj = JSON.parse(buf.toString('utf8')); } catch (_) { return buf; }
  if (!obj || typeof obj !== 'object') return buf;
  const refs = jsonCalls(obj);
  if (!refs.length) return buf;
  const d = await decide(refs.map(r => ({ name: r.name, args: r.args })), ctx);
  if (!d.ok) { denyJson(obj, denyText(d.blocked), ctx.kind); return Buffer.from(JSON.stringify(obj)); }
  refs.forEach((r, i) => { if (d.hydrated[i] !== r.args) r.set(d.hydrated[i]); });
  return Buffer.from(JSON.stringify(obj));
}

/* ---------- SSE ---------- */

function parseBlock(block) {
  let event = null; const data = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  const text = data.join('\n');
  let json = null;
  if (text && text !== '[DONE]') { try { json = JSON.parse(text); } catch (_) {} }
  return { raw: block, event, text, json };
}

const serialize = ev => `${ev.event ? `event: ${ev.event}\n` : ''}data: ${ev.json ? JSON.stringify(ev.json) : ev.text}\n\n`;

function isToolEvent(ev, kind) {
  const j = ev.json;
  if (!j) return false;
  if (kind === 'responses') {
    const t = String(j.type || '');
    return t.startsWith('response.function_call_arguments') || ((t === 'response.output_item.added' || t === 'response.output_item.done') && j.item && j.item.type === 'function_call');
  }
  const d = j.choices && j.choices[0] && j.choices[0].delta;
  return Boolean(d && Array.isArray(d.tool_calls) && d.tool_calls.length);
}

function sseCalls(held, kind) {
  if (kind === 'responses') {
    const calls = []; const seen = new Set();
    for (const ev of held) {
      const j = ev.json; if (!j) continue;
      if (j.type === 'response.output_item.done' && j.item && j.item.type === 'function_call') { calls.push({ name: j.item.name, args: j.item.arguments }); seen.add(j.item.id); }
    }
    for (const ev of held) {
      const j = ev.json;
      if (j && j.type === 'response.completed' && j.response) for (const it of j.response.output || []) if (it.type === 'function_call' && !seen.has(it.id)) calls.push({ name: it.name, args: it.arguments });
    }
    return calls;
  }
  const byIdx = new Map();
  for (const ev of held) {
    const tcs = ev.json && ev.json.choices && ev.json.choices[0] && ev.json.choices[0].delta && ev.json.choices[0].delta.tool_calls;
    for (const tc of tcs || []) {
      const i = tc.index ?? 0;
      const cur = byIdx.get(i) || { name: '', args: '' };
      if (tc.function && tc.function.name) cur.name = tc.function.name;
      if (tc.function && typeof tc.function.arguments === 'string') cur.args += tc.function.arguments;
      byIdx.set(i, cur);
    }
  }
  return [...byIdx.keys()].sort((a, b) => a - b).map(i => byIdx.get(i));
}

/** Rebuild held events with restored arguments. One delta per call, the rest dropped. */
function releaseEvents(held, kind, calls, hydrated) {
  const out = [];
  if (kind === 'responses') {
    const full = new Map(); // item_id -> rehydrated args
    for (const ev of held) {
      const j = ev.json;
      if (j && j.type === 'response.function_call_arguments.delta') full.set(j.item_id, (full.get(j.item_id) || '') + (j.delta || ''));
    }
    for (const [k, v] of full) full.set(k, vault.rehydrate(v, true).text);
    const sent = new Set();
    const fix = n => {
      if (Array.isArray(n)) n.forEach(fix);
      else if (n && typeof n === 'object') {
        if (n.type === 'function_call' && typeof n.arguments === 'string') n.arguments = vault.rehydrate(n.arguments, true).text;
        for (const k of Object.keys(n)) if (n[k] && typeof n[k] === 'object') fix(n[k]);
      }
    };
    for (const ev of held) {
      const j = ev.json;
      if (!j) { out.push(ev); continue; }
      if (j.type === 'response.function_call_arguments.delta') {
        if (sent.has(j.item_id)) continue;
        sent.add(j.item_id); j.delta = full.get(j.item_id);
      } else if (j.type === 'response.function_call_arguments.done' && typeof j.arguments === 'string') {
        j.arguments = vault.rehydrate(j.arguments, true).text;
      } else fix(j);
      out.push(ev);
    }
    return out;
  }
  const idxOrder = [...new Set(held.flatMap(ev => ((ev.json && ev.json.choices && ev.json.choices[0] && ev.json.choices[0].delta && ev.json.choices[0].delta.tool_calls) || []).map(tc => tc.index ?? 0)))].sort((a, b) => a - b);
  const argsByIdx = new Map(idxOrder.map((i, n) => [i, hydrated[n]]));
  const sent = new Set();
  for (const ev of held) {
    const ch = ev.json && ev.json.choices && ev.json.choices[0];
    const d = ch && ch.delta;
    if (d && Array.isArray(d.tool_calls)) {
      d.tool_calls = d.tool_calls.filter(tc => {
        const i = tc.index ?? 0;
        if (tc.function && typeof tc.function.arguments === 'string') {
          if (sent.has(i)) { delete tc.function.arguments; if (!tc.id && !tc.function.name) return false; } else { sent.add(i); tc.function.arguments = argsByIdx.get(i); }
        }
        return true;
      });
      if (!d.tool_calls.length) delete d.tool_calls;
      if (!Object.keys(d).length && !ch.finish_reason && !ev.json.usage) continue;
    }
    out.push(ev);
  }
  return out;
}

function denyEvents(held, kind, text) {
  const out = [];
  if (kind === 'responses') {
    const meta = held.map(e => e.json).find(j => j && j.response) || {};
    const r = meta.response || {};
    const outIdx = (held.map(e => e.json).find(j => j && typeof j.output_index === 'number') || { output_index: 0 }).output_index;
    const msgId = 'msg_guardrail_' + crypto.randomBytes(5).toString('hex');
    const part = { type: 'output_text', text, annotations: [] };
    const item = { type: 'message', id: msgId, status: 'completed', role: 'assistant', content: [part] };
    let seq = 100000;
    const ev = (type, data) => out.push({ event: type, json: { type, sequence_number: seq++, ...data } });
    ev('response.output_item.added', { output_index: outIdx, item: { ...item, status: 'in_progress', content: [] } });
    ev('response.content_part.added', { item_id: msgId, output_index: outIdx, content_index: 0, part: { ...part, text: '' } });
    ev('response.output_text.delta', { item_id: msgId, output_index: outIdx, content_index: 0, delta: text });
    ev('response.output_text.done', { item_id: msgId, output_index: outIdx, content_index: 0, text });
    ev('response.content_part.done', { item_id: msgId, output_index: outIdx, content_index: 0, part });
    ev('response.output_item.done', { output_index: outIdx, item });
    const done = held.map(e => e.json).find(j => j && j.type === 'response.completed');
    ev('response.completed', { response: { ...(done ? done.response : r), status: 'completed', output: [item] } });
    return out;
  }
  const first = held.map(e => e.json).find(j => j && j.id) || {};
  const base = { id: first.id || 'chatcmpl-guardrail-' + crypto.randomBytes(5).toString('hex'), object: 'chat.completion.chunk', created: first.created || Math.floor(Date.now() / 1000), model: first.model || 'guardrail' };
  out.push({ json: { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] } });
  out.push({ json: { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] } });
  out.push({ text: '[DONE]' });
  return out;
}

/** Pipe an SSE upstream to the client, holding only tool-call events. */
function filterSse(upRes, res, ctx) {
  const held = [];
  let holding = false;
  let buf = '';
  let finished = false;

  const onBlock = block => {
    if (!block.trim() || block.startsWith(':')) { if (!holding) res.write(block + '\n\n'); return; }
    const ev = parseBlock(block);
    if (!holding && isToolEvent(ev, ctx.kind)) holding = true;
    if (holding) held.push(ev); else res.write(block + '\n\n');
  };

  const finish = async () => {
    if (finished) return; finished = true;
    try {
      if (!holding) return void res.end();
      const calls = sseCalls(held, ctx.kind);
      const d = await decide(calls, ctx);
      const events = d.ok ? releaseEvents(held, ctx.kind, calls, d.hydrated) : denyEvents(held, ctx.kind, denyText(d.blocked));
      for (const ev of events) res.write(serialize(ev));
      res.end();
    } catch (err) {
      console.error('[guardrail] stream finish error:', err.message);
      res.destroy();
    }
  };

  upRes.on('data', c => {
    buf += c.toString('utf8').replace(/\r\n/g, '\n');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); onBlock(b); }
  });
  upRes.on('end', () => { if (buf.trim()) onBlock(buf); finish(); });
  upRes.on('error', () => res.destroy());
  upRes.on('aborted', () => res.destroy());
}

module.exports = { decide, denyText, filterJson, filterSse, setPrompter, excerpt, parseBlock, sseCalls };
