'use strict';
process.env.LOG_TO_PG = 'false';
process.env.LOG_BODIES = 'false';

const assert = require('node:assert/strict');
const http = require('http');

const { CFG, stats } = require('../config');
const { sendSyntheticAssistantReply } = require('../conversation');
const lg = require('../loop_guard');
const { handle } = require('../handler');

// ---------- helpers ----------
function fakeRes() {
  const r = { status: null, headers: null, chunks: [], writableEnded: false, destroyed: false };
  r.writeHead = (s, h) => { r.status = s; r.headers = h; };
  r.write = c => { r.chunks.push(String(c)); return true; };
  r.end = c => { if (c !== undefined) r.chunks.push(String(c)); r.writableEnded = true; };
  r.text = () => r.chunks.join('');
  return r;
}

const sseEvents = text => text.split('\n\n').filter(Boolean).map(block => {
  const ev = /^event: (.+)$/m.exec(block);
  const data = /^data: (.+)$/m.exec(block);
  return { event: ev && ev[1], data: data && data[1] !== '[DONE]' ? JSON.parse(data[1]) : data && data[1] };
});

const USER = text => ({ role: 'user', content: [{ type: 'input_text', text }] });
let callN = 0;
// Responses-format tool call + output pair
function rcall(name, args, output) {
  const id = `call_${++callN}`;
  return [
    { type: 'function_call', name, arguments: typeof args === 'string' ? args : JSON.stringify(args), call_id: id },
    { type: 'function_call_output', call_id: id, output },
  ];
}
const resp = (input, extra = {}) => ({ model: 'oai/gpt-5', stream: true, instructions: 'Static.', input, ...extra });
const repeatN = (n, name = 'run_shell_command', args = { command: 'npm test' }, out = '{"exitCode":"0","stdout":"same"}') =>
  Array.from({ length: n }, () => rcall(name, args, out)).flat();

const EV = (name, args = 'a', out = 'o', isError = false, isEdit = false) => ({ name, argsHash: args, outHash: out, isError, isEdit });

// ---------- Task 1: synthetic replies ----------
{
  // Responses streaming
  const r = fakeRes();
  sendSyntheticAssistantReply(r, { model: 'm', stream: true, input: [] }, 'hello', '/v1/responses');
  assert.match(r.headers['content-type'], /text\/event-stream/);
  const evs = sseEvents(r.text());
  assert.deepEqual(evs.map(e => e.event), [
    'response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added',
    'response.output_text.delta', 'response.output_text.done', 'response.content_part.done', 'response.output_item.done', 'response.completed',
  ]);
  evs.forEach((e, i) => { assert.equal(e.data.type, e.event); assert.equal(e.data.sequence_number, i); });
  assert.equal(evs[4].data.delta, 'hello');
  const done = evs[8].data.response;
  assert.match(done.id, /^resp_proxy_/);
  assert.equal(done.status, 'completed');
  assert.equal(done.output[0].content[0].text, 'hello');
  assert.match(done.output[0].id, /^msg_proxy_/);
  assert.deepEqual(done.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });

  // Responses non-streaming
  const r2 = fakeRes();
  sendSyntheticAssistantReply(r2, { model: 'm', input: 'x' }, 'hi', '/v1/responses');
  const j = JSON.parse(r2.text());
  assert.equal(j.object, 'response');
  assert.equal(j.status, 'completed');
  assert.equal(j.output[0].type, 'message');
  assert.equal(j.output[0].content[0].type, 'output_text');
  assert.equal(j.output[0].content[0].text, 'hi');

  // Responses detection without a path
  const r2b = fakeRes();
  sendSyntheticAssistantReply(r2b, { model: 'm', input: [] }, 'hi');
  assert.equal(JSON.parse(r2b.text()).object, 'response');

  // Chat streaming unchanged
  const r3 = fakeRes();
  sendSyntheticAssistantReply(r3, { model: 'm', stream: true, messages: [] }, 'yo', '/v1/chat/completions');
  const chunks = r3.text().split('\n\n').filter(Boolean);
  assert.equal(JSON.parse(chunks[0].slice(6)).object, 'chat.completion.chunk');
  assert.equal(JSON.parse(chunks[0].slice(6)).choices[0].delta.content, 'yo');
  assert.equal(chunks[2], 'data: [DONE]');

  // Chat non-streaming unchanged
  const r4 = fakeRes();
  sendSyntheticAssistantReply(r4, { model: 'm', messages: [] }, 'yo', '/v1/chat/completions');
  const j4 = JSON.parse(r4.text());
  assert.equal(j4.object, 'chat.completion');
  assert.equal(j4.choices[0].message.content, 'yo');
}

// ---------- Task 2: extraction + hashing ----------
{
  assert.equal(lg.canonicalArgsHash('{"a":1,"b":{"y":2,"x":1}}'), lg.canonicalArgsHash('{"b":{"x":1,"y":2},"a":1}'));
  assert.notEqual(lg.canonicalArgsHash('{"a":1}'), lg.canonicalArgsHash('{"a":2}'));
  assert.equal(lg.canonicalArgsHash('not json '), lg.canonicalArgsHash('not json'));

  assert.equal(lg.classifyError('{"exitCode":"1","stdout":""}'), true);
  assert.equal(lg.classifyError('{"exitCode":1}'), true);
  assert.equal(lg.classifyError('{"exitCode":"0","stdout":"{\\"error\\": \\"deep\\"}"}'), false);
  assert.equal(lg.classifyError('{"exitCode":"(none)","status":"killed"}'), false);
  // Real Android Studio shell output: exitCode 0 with an "error": "(none)" placeholder
  assert.equal(lg.classifyError('{"exitCode":"0","status":"finished","stderr":"(empty)","error":"(none)"}'), false);
  assert.equal(lg.classifyError('{"exitCode":"2","error":"(none)"}'), true);
  assert.equal(lg.classifyError('{"error":"(none)"}'), false);
  assert.equal(lg.classifyError('const x = 1; // test failed, file not found'), false);
  assert.equal(lg.classifyError('Error: ENOENT no such file'), true);
  assert.equal(lg.classifyError('{"error":"boom"}'), true);
  assert.equal(lg.classifyError('{"status":"error"}'), true);
  assert.equal(lg.classifyError('anything', true), true);

  // Window starts after last real user message; unpaired calls ignored
  const body = resp([
    USER('first'),
    ...rcall('read_file', { path: 'a' }, 'A'),
    USER('second'),
    ...rcall('read_file', { path: 'b', limit: 2 }, 'B'),
    { type: 'function_call', name: 'read_file', arguments: '{}', call_id: 'dangling' },
  ]);
  const { events, userTurns } = lg.extractToolEvents(body);
  assert.equal(userTurns, 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'read_file');
  assert.equal(events[0].isEdit, false);

  // Chat format yields equal events; parallel calls kept in order
  const chat = {
    model: 'm',
    messages: [
      { role: 'system', content: 'S' },
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"limit":2,"path":"b"}' } },
        { id: 't2', type: 'function', function: { name: 'write_file', arguments: '{"path":"c"}' } },
      ] },
      { role: 'tool', tool_call_id: 't1', content: 'B' },
      { role: 'tool', tool_call_id: 't2', content: 'ok' },
    ],
  };
  const ce = lg.extractToolEvents(chat).events;
  assert.equal(ce.length, 2);
  assert.deepEqual(ce[0], events[0]);
  assert.equal(ce[1].isEdit, true);

  // Volatile timestamps / durations normalized
  const t1 = lg.extractToolEvents(resp([USER('x'), ...rcall('run', {}, 'done at 2026-11-30T09:00:01.123Z in 532ms')])).events[0];
  const t2 = lg.extractToolEvents(resp([USER('x'), ...rcall('run', {}, 'done at 2026-11-30T10:11:12.999Z in 98ms')])).events[0];
  assert.equal(t1.outHash, t2.outHash);
}

// ---------- Task 3: detectors ----------
{
  const rep = n => Array.from({ length: n }, () => EV('t'));
  assert.equal(lg.detectLoop([], CFG), null);
  assert.equal(lg.detectLoop(rep(2), CFG), null);
  assert.deepEqual(lg.detectLoop(rep(3), CFG), { type: 'repeat', level: 'nudge', count: 3, tool: 't' });
  assert.equal(lg.detectLoop(rep(4), CFG).level, 'nudge');
  assert.deepEqual(lg.detectLoop(rep(5), CFG), { type: 'repeat', level: 'pause', count: 5, tool: 't' });

  // Polling: same call, changing output -> not a loop
  assert.equal(lg.detectLoop([1, 2, 3, 4, 5, 6].map(i => EV('t', 'a', 'o' + i)), CFG), null);

  // errorRepeat: same call failing with different messages
  const errs = n => Array.from({ length: n }, (_, i) => EV('t', 'a', 'e' + i, true));
  assert.equal(lg.detectLoop(errs(2), CFG), null);
  assert.deepEqual(lg.detectLoop(errs(3), CFG), { type: 'errorRepeat', level: 'nudge', count: 3, tool: 't' });
  assert.equal(lg.detectLoop(errs(5), CFG).level, 'pause');

  // Severity: identical failing calls match both errorRepeat and repeat; errorRepeat wins at equal level
  assert.equal(lg.detectLoop(Array.from({ length: 3 }, () => EV('t', 'a', 'o', true)), CFG).type, 'errorRepeat');

  // pingpong
  const pp = cycles => Array.from({ length: cycles }, () => [EV('A', 'a', 'x'), EV('B', 'b', 'y')]).flat();
  assert.equal(lg.detectLoop(pp(2), CFG), null);
  assert.deepEqual(lg.detectLoop(pp(3), CFG), { type: 'pingpong', level: 'nudge', count: 3, tool: 'A<->B' });
  assert.equal(lg.detectLoop(pp(4), CFG).level, 'pause');
  // pingpong with changing outputs -> no loop
  const ppc = Array.from({ length: 4 }, (_, i) => [EV('A', 'a', 'x' + i), EV('B', 'b', 'y' + i)]).flat();
  assert.equal(lg.detectLoop(ppc, CFG), null);

  // errorSpiral: different failing calls
  const spiral = n => Array.from({ length: n }, (_, i) => EV('t' + i, 'a' + i, 'e' + i, true));
  assert.equal(lg.detectLoop(spiral(3), CFG), null);
  assert.deepEqual(lg.detectLoop(spiral(4), CFG), { type: 'errorSpiral', level: 'nudge', count: 4, tool: 't3' });
  assert.equal(lg.detectLoop(spiral(8), CFG).level, 'pause');
  // A successful edit resets the spiral
  assert.equal(lg.detectLoop([...spiral(3), EV('write_file', 'w', 'ok', false, true), ...spiral(3)], CFG), null);

  // Pause outranks nudge across types
  const mixed = [...pp(3), ...rep(5)];
  assert.equal(lg.detectLoop(mixed, CFG).level, 'pause');

  // windowEvents: ackIndex applies while user turns are unchanged
  const st = { status: 'active', ackIndex: 0, userTurns: -1 };
  const evs = rep(6);
  assert.equal(lg.windowEvents(evs, st, 1).length, 6);
  st.ackIndex = 5;
  assert.equal(lg.windowEvents(evs, st, 1).length, 1);
  assert.equal(lg.windowEvents(evs, st, 2).length, 6);
  assert.equal(st.ackIndex, 0);
}

// ---------- Task 4: nudge injection ----------
{
  const body = resp([USER('go'), ...repeatN(3)]);
  const before = JSON.stringify(body.input.slice(0, -1));
  const d = lg.detectLoop(lg.extractToolEvents(body).events, CFG);
  assert.equal(d.level, 'nudge');
  assert.equal(lg.injectNudge(body, d), true);
  assert.equal(JSON.stringify(body.input.slice(0, -1)), before, 'nudge must not touch earlier items');
  const last = body.input[body.input.length - 1];
  assert.ok(last.output.startsWith('{"exitCode":"0","stdout":"same"}'), 'original output kept');
  assert.match(last.output, /<loop-guard type="repeat" count="3" tool="run_shell_command">/);
  assert.equal(lg.injectNudge(body, d), false, 'idempotent');

  // Array outputs get an extra input_text part
  const b2 = resp([USER('go'), { type: 'function_call', name: 'x', arguments: '{}', call_id: 'c' }, { type: 'function_call_output', call_id: 'c', output: [{ type: 'input_text', text: 'hi' }] }]);
  lg.injectNudge(b2, d);
  assert.equal(b2.input[2].output.length, 2);
  assert.equal(b2.input[2].output[1].type, 'input_text');

  // Chat tool message string content
  const b3 = { messages: [{ role: 'user', content: 'go' }, { role: 'tool', tool_call_id: 'x', content: 'res' }] };
  lg.injectNudge(b3, d);
  assert.match(b3.messages[1].content, /^res\n\n<loop-guard/);
}

(async () => {
  // ---------- Task 5: commands + chat pause (unit) ----------
  lg._reset();
  {
    const conv = 'conv_cmds';
    // continue without marker is ignored
    assert.equal(lg.applyLoopCommands(resp([USER('a'), { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'normal' }] }, USER('continue')]), conv), null);

    const marker = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `paused ${lg.LOOP_MARKER}` }] };
    assert.equal(lg.applyLoopCommands(resp([USER('a'), marker, USER('<ide-context>x</ide-context>\n\ncontinue-noloop')]), conv), 'disable');
    assert.equal(lg.getState(conv).status, 'disabled');
    // Same history resent on the next agent step: command applied once
    assert.equal(lg.applyLoopCommands(resp([USER('a'), marker, USER('continue-noloop'), ...repeatN(1)]), conv), null);
    assert.equal(lg.applyLoopCommands(resp([USER('a'), marker, USER('x'), marker, USER('stop')]), conv), 'stop');
    assert.equal(lg.getState(conv).status, 'stopped');
    assert.equal(lg.applyLoopCommands(resp([USER('a'), marker, USER('x'), marker, USER('y'), marker, USER('resume')]), conv), 'continue');
    assert.equal(lg.getState(conv).status, 'active');
  }

  const noPrompt = () => { throw new Error('dialog must not be called'); };

  // Pause reply in Responses streaming format (dialog disabled)
  CFG.loopGuardDialog = false;
  {
    const r = fakeRes();
    const out = await lg.runLoopGuard(resp([USER('go'), ...repeatN(5)]), 'conv_pause', '/v1/responses', r, { prompt: noPrompt });
    assert.equal(out.handled, true);
    const evs = sseEvents(r.text());
    assert.equal(evs[evs.length - 1].event, 'response.completed');
    const text = evs[evs.length - 1].data.response.output[0].content[0].text;
    assert.ok(text.includes(lg.LOOP_MARKER));
    assert.match(text, /continue-noloop/);
    assert.equal(stats.loopGuard.pauses, 1);

    // User replies continue-noloop -> disabled, never pauses or nudges again
    const marker = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
    const hist = [USER('go'), ...repeatN(5), marker, USER('continue-noloop'), ...repeatN(6)];
    const r2 = fakeRes();
    const out2 = await lg.runLoopGuard(resp(hist), 'conv_pause', '/v1/responses', r2, { prompt: noPrompt });
    assert.equal(out2.handled, false);
    assert.equal(lg.getState('conv_pause').status, 'disabled');
    const b3 = resp(hist);
    const out3 = await lg.runLoopGuard(b3, 'conv_pause', '/v1/responses', fakeRes(), { prompt: noPrompt });
    assert.equal(out3.handled, false);
    assert.equal(out3.header, null);
    assert.ok(!JSON.stringify(b3).includes('<loop-guard'));
  }
  {
    // stop persists until resume
    const conv = 'conv_stop';
    const marker = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: lg.LOOP_MARKER }] };
    const r = fakeRes();
    assert.equal((await lg.runLoopGuard(resp([USER('go'), marker, USER('stop')]), conv, '/v1/responses', r)).handled, true);
    assert.match(r.text(), /stopped by Loop Guard/);
    const r2 = fakeRes();
    assert.equal((await lg.runLoopGuard(resp([USER('go'), marker, USER('stop'), marker, USER('do more')]), conv, '/v1/responses', r2)).handled, true);
    const r3 = fakeRes();
    assert.equal((await lg.runLoopGuard(resp([USER('go'), marker, USER('stop'), marker, USER('do more'), marker, USER('resume')]), conv, '/v1/responses', r3)).handled, false);
    assert.equal(r3.chunks.length, 0);
  }

  // ---------- Task 6: dialog ----------
  CFG.loopGuardDialog = true;
  {
    const calls = [];
    const prompt = choice => async (...a) => { calls.push(a); return choice; };
    const darwin = { platform: 'darwin' };

    // Continue -> forward, ackIndex set; resending same history doesn't re-trigger; more repeats need to re-hit thresholds
    let conv = 'conv_dlg_continue';
    let body = resp([USER('go'), ...repeatN(5)]);
    let out = await lg.runLoopGuard(body, conv, '/v1/responses', fakeRes(), { ...darwin, prompt: prompt('continue') });
    assert.equal(out.handled, false);
    assert.equal(out.header, 'type=repeat;count=5;action=dialog-continue');
    assert.equal(calls.length, 1);
    assert.equal(lg.getState(conv).ackIndex, 5);
    out = await lg.runLoopGuard(resp([USER('go'), ...repeatN(5)]), conv, '/v1/responses', fakeRes(), { ...darwin, prompt: noPrompt });
    assert.equal(out.header, null);
    out = await lg.runLoopGuard(resp([USER('go'), ...repeatN(7)]), conv, '/v1/responses', fakeRes(), { ...darwin, prompt: noPrompt });
    assert.equal(out.header, null, '2 more repeats after ack stay below nudge');
    const b8 = resp([USER('go'), ...repeatN(8)]);
    out = await lg.runLoopGuard(b8, conv, '/v1/responses', fakeRes(), { ...darwin, prompt: noPrompt });
    assert.equal(out.header, 'type=repeat;count=3;action=nudge');

    // Disable
    conv = 'conv_dlg_disable';
    out = await lg.runLoopGuard(resp([USER('go'), ...repeatN(5)]), conv, '/v1/responses', fakeRes(), { ...darwin, prompt: prompt('disable') });
    assert.equal(out.handled, false);
    assert.equal(lg.getState(conv).status, 'disabled');

    // Stop
    conv = 'conv_dlg_stop';
    const rs = fakeRes();
    out = await lg.runLoopGuard(resp([USER('go'), ...repeatN(5)]), conv, '/v1/responses', rs, { ...darwin, prompt: prompt('stop') });
    assert.equal(out.handled, true);
    assert.match(rs.text(), /stopped by Loop Guard/);
    assert.equal(lg.getState(conv).status, 'stopped');

    // Timeout -> chat pause reply
    const rt = fakeRes();
    out = await lg.runLoopGuard(resp([USER('go'), ...repeatN(5)]), 'conv_dlg_timeout', '/v1/responses', rt, { ...darwin, prompt: prompt('timeout') });
    assert.equal(out.handled, true);
    assert.ok(rt.text().includes(lg.LOOP_MARKER));

    // Sub-agent never calls the dialog
    const sub = resp([USER('[[ORCH v=1 plan=p1 task=T1 role=worker agent=a/b attempt=1]] do it'), ...repeatN(5)]);
    assert.equal(lg.isSubagent(sub), true);
    const rsub = fakeRes();
    out = await lg.runLoopGuard(sub, 'conv_sub', '/v1/responses', rsub, { ...darwin, prompt: noPrompt });
    assert.equal(out.handled, true);
    assert.ok(rsub.text().includes(lg.LOOP_MARKER));

    // Non-darwin never calls the dialog
    out = await lg.runLoopGuard(resp([USER('go'), ...repeatN(5)]), 'conv_linux', '/v1/responses', fakeRes(), { platform: 'linux', prompt: noPrompt });
    assert.equal(out.handled, true);
  }
  CFG.loopGuardDialog = false;

  // ---------- Task 4 + 7: handler e2e with mock upstream + dashboard API ----------
  lg._reset();
  const received = [];
  const up = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const reply = JSON.stringify({ id: 'r', object: 'response', output: [], usage: { input_tokens: 1, output_tokens: 1 } });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(reply) });
      res.end(reply);
    });
  });
  await new Promise(r => up.listen(0, '127.0.0.1', r));
  const prevTarget = CFG.target;
  CFG.target = `http://127.0.0.1:${up.address().port}`;
  const ctx = http.createServer((req, res) => handle(req, res));
  await new Promise(r => ctx.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${ctx.address().port}`;

  const post = (body, headers = {}) => new Promise((resolve, reject) => {
    const buf = Buffer.from(JSON.stringify(body));
    const rq = http.request(new URL('/v1/responses', base), { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': buf.length, ...headers } }, rs => {
      const c = []; rs.on('data', x => c.push(x)); rs.on('end', () => resolve({ status: rs.statusCode, headers: rs.headers, text: Buffer.concat(c).toString('utf8') }));
    });
    rq.on('error', reject);
    rq.end(buf);
  });
  const get = path => new Promise((resolve, reject) => {
    http.get(new URL(path, base), rs => { const c = []; rs.on('data', x => c.push(x)); rs.on('end', () => resolve(JSON.parse(Buffer.concat(c).toString('utf8')))); }).on('error', reject);
  });

  try {
    const mk = (n, conv) => ({ ...resp([USER('go'), ...repeatN(n)]), stream: false, prompt_cache_key: conv });

    // No loop: no header, no nudge
    const plain = await post(mk(2, 'conv_e2e_plain'), { 'x-conversation-id': 'conv_e2e_plain' });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['x-context-loop-guard'], undefined);
    assert.ok(!JSON.stringify(received[0]).includes('<loop-guard'));
    const plainPrefix = plain.headers['x-context-prefix-hash'];

    // Nudge
    const nudged = await post(mk(3, 'conv_e2e_nudge'), { 'x-conversation-id': 'conv_e2e_nudge' });
    assert.equal(nudged.status, 200);
    assert.equal(nudged.headers['x-context-loop-guard'], 'type=repeat;count=3;action=nudge');
    const lastItem = received[1].input[received[1].input.length - 1];
    assert.equal(lastItem.type, 'function_call_output');
    assert.match(lastItem.output, /<loop-guard type="repeat"[\s\S]*<\/loop-guard>$/);
    assert.equal(nudged.headers['x-context-prefix-hash'], plainPrefix, 'nudge must not change the cached prefix');

    // Pause (dialog disabled): never reaches upstream
    const n = received.length;
    const paused = await post({ ...mk(5, 'conv_e2e_pause'), stream: true }, { 'x-conversation-id': 'conv_e2e_pause' });
    assert.equal(paused.status, 200);
    assert.equal(received.length, n);
    assert.match(paused.text, /event: response\.completed/);
    assert.ok(paused.text.includes(lg.LOOP_MARKER));

    // Stats + dashboard API
    const cs = await get('/context-stats');
    assert.equal(cs.loopGuard.nudges, 1);
    assert.equal(cs.loopGuard.pauses, 1);
    const api = await get('/api/loop-guard');
    assert.equal(api.recent.length, 2);
    assert.equal(api.recent[0].action, 'pause');
    assert.equal(api.recent[1].action, 'nudge');
    assert.equal(api.recent[1].tool, 'run_shell_command');
  } finally {
    CFG.target = prevTarget;
    await new Promise(r => ctx.close(r));
    await new Promise(r => up.close(r));
  }

  console.log('PASS: loop-guard.test.js');
})().catch(e => { console.error(e); process.exit(1); });
