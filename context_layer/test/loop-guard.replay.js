'use strict';
// Manual false-positive check (not in npm test; logs/ is gitignored):
//   node context_layer/test/loop-guard.replay.js [logDir]
// Runs loop detection over every request captured in logs/*.json and prints any hits.
process.env.LOG_TO_PG = 'false';
const fs = require('fs');
const pathMod = require('path');
const { CFG } = require('../config');
const { extractToolEvents, detectLoop } = require('../loop_guard');

const dir = process.argv[2] || pathMod.join(__dirname, '..', '..', 'logs');
let files = 0, requests = 0, events = 0, hits = 0;
for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
  let j;
  try { j = JSON.parse(fs.readFileSync(pathMod.join(dir, f), 'utf8')); } catch (_) { continue; }
  files++;
  const body = j && (j.request || j);
  if (!body || (!Array.isArray(body.input) && !Array.isArray(body.messages))) continue;
  requests++;
  const ev = extractToolEvents(body).events;
  events += ev.length;
  const d = detectLoop(ev, CFG);
  if (d) { hits++; console.log(`${f}: ${d.level} ${d.type} x${d.count} tool=${d.tool}`); }
}
console.log(`replay: files=${files} requests=${requests} toolEvents=${events} detections=${hits}`);
