'use strict';
// Doom-loop breaker: detects repeated / ping-pong / failing tool calls since the last real user turn,
// nudges the model first (tail-only append), then pauses via macOS dialog or a chat reply.
const { execFile } = require('child_process');
const crypto = require('crypto');
const { CFG, pendingDialogs, stats } = require('./config');
const { appleScriptEscape, extractText, sendSyntheticAssistantReply } = require('./conversation');
const { SUBAGENT_MARKER_RX, stripIdeContext } = require('./spec_mode');

const LOOP_MARKER = '[9router-loop-guard]';
const MAX_STATES = 200;
const RECENT_MAX = 50;

const loopStates = new Map();
const recent = [];

const sha = s => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);

function items(body) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body.input)) return body.input;
  if (Array.isArray(body.messages)) return body.messages;
  return [];
}

const isRealUser = it => Boolean(it && it.role === 'user' && it.type !== 'function_call' && it.type !== 'function_call_output');

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}

function canonicalArgsHash(args) {
  if (args && typeof args === 'object') return sha(JSON.stringify(canonical(args)));
  const raw = String(args == null ? '' : args).trim();
  try { return sha(JSON.stringify(canonical(JSON.parse(raw)))); } catch (_) { return sha(raw); }
}

function outputText(out) {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) return out.map(p => (p && typeof p.text === 'string' ? p.text : (typeof p === 'string' ? p : ''))).join('\n');
  if (out == null) return '';
  return JSON.stringify(out);
}

const normalizeVolatile = s => s
  .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, 'T')
  .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds)\b/g, 'N');

const PLACEHOLDER_RX = /^\s*\(?(?:none|empty|null|n\/a)?\)?\s*$/i;

// Structured signals only: keyword matching ("failed", "not found") flags normal file content.
function classifyError(text, flag) {
  if (flag === true) return true;
  const s = String(text || '').trim();
  if (/^(?:error|Error|ERROR)\b[:\s]/.test(s)) return true;
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      if (j && typeof j === 'object' && !Array.isArray(j)) {
        if (j.is_error === true || j.isError === true) return true;
        // A numeric exit code is authoritative; shell tools also send placeholders like "error": "(none)".
        const code = Number(j.exitCode);
        if (j.exitCode !== undefined && j.exitCode !== null && j.exitCode !== '' && Number.isFinite(code)) return code !== 0;
        if (j.status === 'error') return true;
        if (j.error && !PLACEHOLDER_RX.test(String(typeof j.error === 'string' ? j.error : 'x'))) return true;
      }
    } catch (_) {}
  }
  return false;
}

function extractToolEvents(body, cfg = CFG) {
  const list = items(body);
  let lastUser = -1;
  let userTurns = 0;
  for (let i = 0; i < list.length; i++) if (isRealUser(list[i])) { lastUser = i; userTurns++; }

  const calls = [];
  const outputs = new Map();
  for (let i = lastUser + 1; i < list.length; i++) {
    const it = list[i];
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'function_call') calls.push({ id: it.call_id || it.id, name: it.name, args: it.arguments });
    else if (it.type === 'function_call_output') outputs.set(it.call_id, { out: it.output, flag: it.is_error });
    else if (it.role === 'assistant' && Array.isArray(it.tool_calls)) {
      for (const tc of it.tool_calls) if (tc && tc.function) calls.push({ id: tc.id, name: tc.function.name, args: tc.function.arguments });
    } else if (it.role === 'tool') outputs.set(it.tool_call_id, { out: it.content, flag: it.is_error });
  }

  const editRx = cfg.loopEditToolsRx || CFG.loopEditToolsRx;
  const events = [];
  for (const c of calls) {
    if (!c.name || !outputs.has(c.id)) continue;
    const o = outputs.get(c.id);
    const text = outputText(o.out);
    events.push({
      name: c.name,
      argsHash: canonicalArgsHash(c.args),
      outHash: sha(normalizeVolatile(text)),
      isError: classifyError(text, o.flag),
      isEdit: editRx.test(c.name),
    });
  }
  return { events, userTurns };
}

const sigOf = e => `${e.name}|${e.argsHash}|${e.outHash}`;
const callOf = e => `${e.name}|${e.argsHash}`;

function trailing(events, pred) {
  let n = 0;
  for (let i = events.length - 1; i >= 0 && pred(events[i], events.length - 1 - i); i--) n++;
  return n;
}

function detectLoop(events, cfg = CFG) {
  if (!Array.isArray(events) || !events.length) return null;
  const last = events[events.length - 1];
  const found = [];
  const add = (type, count, nudgeAt, pauseAt, tool) => {
    if (count >= pauseAt) found.push({ type, level: 'pause', count, tool });
    else if (count >= nudgeAt) found.push({ type, level: 'nudge', count, tool });
  };

  if (last.isError) {
    const c = callOf(last);
    add('errorRepeat', trailing(events, e => e.isError && callOf(e) === c), cfg.loopErrorNudge, cfg.loopErrorPause, last.name);
  }
  const s = sigOf(last);
  add('repeat', trailing(events, e => sigOf(e) === s), cfg.loopRepeatNudge, cfg.loopRepeatPause, last.name);

  if (events.length >= 2) {
    const prev = events[events.length - 2];
    const a = s, b = sigOf(prev);
    if (a !== b) {
      const k = trailing(events, (e, i) => sigOf(e) === (i % 2 === 0 ? a : b));
      add('pingpong', Math.floor(k / 2), cfg.loopPingpongNudge, cfg.loopPingpongPause, `${prev.name}<->${last.name}`);
    }
  }
  // Consecutive failures; any successful call (including an edit) ends the streak.
  add('errorSpiral', trailing(events, e => e.isError), cfg.loopSpiralNudge, cfg.loopSpiralPause, last.name);

  if (!found.length) return null;
  const order = ['errorRepeat', 'repeat', 'pingpong', 'errorSpiral'];
  found.sort((x, y) => (x.level === y.level ? order.indexOf(x.type) - order.indexOf(y.type) : (x.level === 'pause' ? -1 : 1)));
  return found[0];
}

function getState(convId) {
  let st = loopStates.get(convId);
  if (!st) {
    st = { status: 'active', ackIndex: 0, userTurns: -1, cmdTurn: -1 };
    loopStates.set(convId, st);
    while (loopStates.size > MAX_STATES) loopStates.delete(loopStates.keys().next().value);
  }
  return st;
}

function windowEvents(events, state, userTurns) {
  if (!state) return events;
  if (state.userTurns !== userTurns) { state.userTurns = userTurns; state.ackIndex = 0; }
  return state.ackIndex > 0 ? events.slice(state.ackIndex) : events;
}

const NUDGE_TEXT = d => `\n\n<loop-guard type="${d.type}" count="${d.count}" tool="${d.tool}">
The proxy noticed your last ${d.count} ${d.type === 'pingpong' ? 'cycles of tool calls alternated' : 'tool calls repeated'} without progress (${describe(d)}).
Do not repeat the same call again. Read the previous result carefully, then change your approach, or stop and ask the user for guidance.
</loop-guard>`;

function describe(d) {
  if (d.type === 'repeat') return `same call to ${d.tool} with the same result`;
  if (d.type === 'errorRepeat') return `same call to ${d.tool} kept failing`;
  if (d.type === 'pingpong') return `alternating ${d.tool} with unchanged results`;
  return `${d.count} tool errors in a row`;
}

function injectNudge(body, d) {
  const list = items(body);
  for (let i = list.length - 1; i >= 0; i--) {
    const it = list[i];
    if (!it) continue;
    const isResp = it.type === 'function_call_output';
    if (!isResp && it.role !== 'tool') continue;
    const key = isResp ? 'output' : 'content';
    const cur = it[key];
    const text = NUDGE_TEXT(d);
    if (outputText(cur).includes('<loop-guard')) return false;
    if (typeof cur === 'string' || cur == null) it[key] = (cur || '') + text;
    else if (Array.isArray(cur)) cur.push({ type: isResp ? 'input_text' : 'text', text });
    else it[key] = JSON.stringify(cur) + text;
    return true;
  }
  return false;
}

function lastUserText(list) {
  for (let i = list.length - 1; i >= 0; i--) if (isRealUser(list[i])) return { idx: i, text: stripIdeContext(extractText(list[i].content)) };
  return null;
}

function prevAssistantHasMarker(list, beforeIdx) {
  for (let i = beforeIdx - 1; i >= 0; i--) {
    const it = list[i];
    if (!it || it.role !== 'assistant') continue;
    const t = extractText(it.content);
    if (t) return t.includes(LOOP_MARKER);
  }
  return false;
}

// Commands only count right after a loop-guard reply, so a normal "continue" is never captured.
function applyLoopCommands(body, convId) {
  const list = items(body);
  const u = lastUserText(list);
  if (!u || !prevAssistantHasMarker(list, u.idx)) return null;
  const st = getState(convId);
  // The client resends the same reply on every later agent step; apply each command once per user turn.
  const turn = list.filter(isRealUser).length;
  if (st.cmdTurn === turn) return null;
  const t = u.text.trim().toLowerCase();
  let cmd = null;
  if (/^continue[-_ ]noloop$/.test(t)) { st.status = 'disabled'; stats.loopGuard.disabled++; cmd = 'disable'; }
  else if (/^(continue|resume|proceed|yes)$/.test(t)) { st.status = 'active'; st.ackIndex = 0; cmd = 'continue'; }
  else if (/^stop$/.test(t)) { st.status = 'stopped'; stats.loopGuard.stopped++; cmd = 'stop'; }
  if (cmd) st.cmdTurn = turn;
  return cmd;
}

function isSubagent(body) {
  let seen = 0;
  for (const it of items(body)) {
    if (!isRealUser(it)) continue;
    if (SUBAGENT_MARKER_RX.test(extractText(it.content))) return true;
    if (++seen >= 3) break;
  }
  return false;
}

function record(entry) {
  recent.unshift({ ts: new Date().toISOString(), ...entry });
  if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;
}

function promptMacLoopConfirmation(convId, d, model) {
  const key = `loop:${convId}`;
  if (pendingDialogs.has(key)) return pendingDialogs.get(key);
  const pr = new Promise(resolve => {
    const m = appleScriptEscape(model), what = appleScriptEscape(describe(d));
    const script = `
      display notification "Agent looks stuck: ${what}" with title "9router Loop Guard" subtitle "Model: ${m}" sound name "Glass"
      set msgText to "🔁 Possible agent loop\\n\\n• Pattern: ${appleScriptEscape(d.type)} (${d.count}x)\\n• Detail: ${what}\\n• Model: ${m}\\n\\nContinue lets this request through, Disable turns the guard off for this chat, Stop halts the conversation."
      try
        tell application "System Events"
          activate
          set r to display dialog msgText with title "9router Loop Guard — Paused" buttons {"Stop", "Disable for this chat", "Continue"} default button "Continue" with icon caution giving up after ${CFG.dialogTimeoutSec}
          if gave up of r then return "TIMEOUT"
          return button returned of r
        end tell
      on error
        return "TIMEOUT"
      end try
    `;
    execFile('/usr/bin/osascript', ['-e', script], { timeout: (CFG.dialogTimeoutSec + 5) * 1000 }, (err, stdout) => {
      pendingDialogs.delete(key);
      const out = String(stdout || '').trim();
      if (err) return resolve('timeout');
      if (out === 'Continue') return resolve('continue');
      if (out === 'Disable for this chat') return resolve('disable');
      if (out === 'Stop') return resolve('stop');
      resolve('timeout');
    });
  });
  pendingDialogs.set(key, pr);
  return pr;
}

const pauseText = d => `⏸️ **Loop Guard paused this conversation** ${LOOP_MARKER}
The agent looks stuck: ${describe(d)} (${d.type}, ${d.count}x).

- Reply **continue** to let it proceed.
- Reply **continue-noloop** to proceed and turn the loop guard off for this conversation.
- Reply **stop** to end.`;

const stopText = `🛑 **Conversation stopped by Loop Guard** ${LOOP_MARKER}
Reply **resume** to continue.`;

const header = (d, action) => `type=${d.type};count=${d.count};action=${action}`;

// Returns { handled: true } when a synthetic reply was sent, otherwise { header } (possibly null).
async function runLoopGuard(body, convId, path, res, opts = {}) {
  if (!CFG.loopGuardEnabled || !body || typeof body !== 'object') return { handled: false, header: null };
  const cmd = applyLoopCommands(body, convId);
  const st = getState(convId);
  const model = body.model || null;

  if (st.status === 'stopped') {
    sendSyntheticAssistantReply(res, body, stopText, path);
    return { handled: true, header: null };
  }
  if (st.status === 'disabled') return { handled: false, header: cmd === 'disable' ? 'action=disabled' : null };

  const { events, userTurns } = extractToolEvents(body);
  const win = windowEvents(events, st, userTurns);
  const d = detectLoop(win, CFG);
  if (!d) return { handled: false, header: null };

  const subagent = isSubagent(body);
  const lg = stats.loopGuard;
  lg.byType[d.type] = (lg.byType[d.type] || 0) + 1;
  const log = action => {
    record({ convId, model, type: d.type, tool: d.tool, count: d.count, action, subagent });
    console.log(`[loop-guard] conv=${convId} type=${d.type} count=${d.count} tool=${d.tool} action=${action}${subagent ? ' subagent' : ''}`);
  };

  if (d.level === 'nudge') {
    injectNudge(body, d);
    lg.nudges++;
    log('nudge');
    return { handled: false, header: header(d, 'nudge') };
  }

  const platform = opts.platform || process.platform;
  if (!subagent && CFG.loopGuardDialog && platform === 'darwin') {
    lg.dialogs++;
    const choice = await (opts.prompt || promptMacLoopConfirmation)(convId, d, model);
    if (choice === 'continue') {
      st.ackIndex = events.length;
      lg.dialogContinue++;
      log('dialog-continue');
      return { handled: false, header: header(d, 'dialog-continue') };
    }
    if (choice === 'disable') {
      st.status = 'disabled';
      lg.disabled++;
      log('dialog-disable');
      return { handled: false, header: header(d, 'dialog-disable') };
    }
    if (choice === 'stop') {
      st.status = 'stopped';
      lg.stopped++;
      log('dialog-stop');
      sendSyntheticAssistantReply(res, body, stopText, path);
      return { handled: true, header: null };
    }
  }

  lg.pauses++;
  log('pause');
  sendSyntheticAssistantReply(res, body, pauseText(d), path);
  return { handled: true, header: header(d, 'pause') };
}

function snapshot() {
  return { enabled: CFG.loopGuardEnabled, dialog: CFG.loopGuardDialog, stats: stats.loopGuard, recent: recent.slice() };
}

function _reset() {
  loopStates.clear();
  recent.length = 0;
  const lg = stats.loopGuard;
  for (const k of Object.keys(lg)) lg[k] = k === 'byType' ? {} : 0;
}

module.exports = {
  LOOP_MARKER,
  canonicalArgsHash,
  classifyError,
  extractToolEvents,
  detectLoop,
  windowEvents,
  getState,
  injectNudge,
  applyLoopCommands,
  isSubagent,
  promptMacLoopConfirmation,
  runLoopGuard,
  snapshot,
  _reset,
};
