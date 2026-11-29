'use strict';
process.env.LOG_TO_PG = 'false';

const assert = require('node:assert/strict');
const fs = require('fs');
const pathMod = require('path');

const { CFG } = require('../config');
const { detectSpecSession, injectSpecContext, buildSpecContextTag, CONFLICTING_SPEC_SKILLS } = require('../spec_mode');
const { shapeRequest } = require('../gating');
const { applyContextPromptCache } = require('../prompt_cache');
const { patchActiveInstructions, START_MARK, END_MARK } = require('../../storage_layer/sync_spec_instructions');
const { detectRequest } = require('../../orchestration_layer/detector');

function mkResponses(userTexts, extraItems = []) {
  const input = [];
  for (const t of userTexts) {
    input.push({ role: 'user', content: [{ type: 'input_text', text: t }] });
  }
  input.push(...extraItems);
  return {
    model: 'oai/gpt-5',
    instructions: 'Static system instructions.',
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
    input,
  };
}

function mkChat(userTexts) {
  return {
    model: 'oai/gpt-5',
    messages: [
      { role: 'system', content: 'Static system instructions.' },
      ...userTexts.map(t => ({ role: 'user', content: t })),
    ],
  };
}

// 1. Normal request stays inactive
{
  const s1 = detectSpecSession(mkResponses(['<ide-context>doc</ide-context>\n\nHow does caching work?']));
  assert.equal(s1.active, false);
  assert.equal(s1.mode, null);

  // Prefix lookalike /specification must NOT trigger /spec
  const s2 = detectSpecSession(mkResponses(['/specification review this doc']));
  assert.equal(s2.active, false);
}

// 2. Three distinct entry modes + exact command boundaries
{
  const rSpec = detectSpecSession(mkResponses(['<ide-context>doc</ide-context>\n\n/spec Build rate limiter']));
  assert.equal(rSpec.active, true);
  assert.equal(rSpec.mode, 'spec');
  assert.equal(rSpec.phase, 'requirements');
  assert.equal(rSpec.delta, false);
  assert.equal(buildSpecContextTag(rSpec), '<spec-context mode="spec" phase="requirements" write_scope=".specs_only" plan_state="disabled" orch="disabled" />');

  const rPlan = detectSpecSession(mkResponses(['<ide-context>doc</ide-context>\n\n/spec-plan Add offline sync']));
  assert.equal(rPlan.active, true);
  assert.equal(rPlan.mode, 'spec-plan');
  assert.equal(rPlan.phase, 'requirements');
  assert.equal(buildSpecContextTag(rPlan), '<spec-context mode="spec-plan" phase="requirements" write_scope=".specs_and_plan_artifacts_only" plan_state="enabled" orch="disabled" />');

  const rOrch = detectSpecSession(mkResponses(['<ide-context>doc</ide-context>\n\n/spec-orch @ag/claude-opus-4-6-thinking Multi-tenant auth']));
  assert.equal(rOrch.active, true);
  assert.equal(rOrch.mode, 'spec-orch');
  assert.equal(rOrch.phase, 'requirements');
  assert.equal(buildSpecContextTag(rOrch), '<spec-context mode="spec-orch" phase="requirements" write_scope=".specs_and_plan_artifacts_only" plan_state="enabled" orch="enabled" />');

  // Delta mode with slug (and inline model skipped for /spec-orch)
  const rDelta = detectSpecSession(mkResponses(['/spec-orch @ag/claude-opus-4-6-thinking delta auth-flow Add MFA']));
  assert.equal(rDelta.active, true);
  assert.equal(rDelta.mode, 'spec-orch');
  assert.equal(rDelta.delta, true);
  assert.equal(rDelta.slug, 'auth-flow');
}

// 3. Chat Completions format + subcommands & phase progression + /spec off + re-activation
{
  const chat = mkChat([
    '/spec Build login lockout',
    '/spec clarify',
    '/spec next',
    '/spec next',
    '/spec implement',
    '/spec verify',
  ]);
  const s = detectSpecSession(chat);
  assert.equal(s.active, true);
  assert.equal(s.mode, 'spec');
  assert.equal(s.phase, 'verify');
  assert.match(buildSpecContextTag(s), /write_scope="read_only_audit"/);

  // /spec off closes session
  chat.messages.push({ role: 'user', content: '/spec off' });
  const closed = detectSpecSession(chat);
  assert.equal(closed.active, false);

  // Re-activating with /spec-plan starts fresh at requirements
  chat.messages.push({ role: 'user', content: '/spec-plan New billing flow' });
  const reopened = detectSpecSession(chat);
  assert.equal(reopened.active, true);
  assert.equal(reopened.mode, 'spec-plan');
  assert.equal(reopened.phase, 'requirements');
}

// 4. Phase inference from .specs/<slug>/<file>.md writes & set_plan_state closers
{
  const body = mkResponses(['/spec-plan Build widget'], [
    { type: 'function_call', name: 'write_file', arguments: JSON.stringify({ absolutePath: '/repo/.specs/widget-v2/design.md', text: '# Design' }) },
    { role: 'user', content: [{ type: 'input_text', text: 'Proceed with the approved implementation plan.' }] },
  ]);
  const sExec = detectSpecSession(body);
  assert.equal(sExec.active, true);
  assert.equal(sExec.mode, 'spec-plan');
  assert.equal(sExec.slug, 'widget-v2');
  assert.equal(sExec.phase, 'implement');

  // set_plan_state(COMPLETED) closes /spec-plan and /spec-orch, NOT standalone /spec
  body.input.push({ type: 'function_call', name: 'set_plan_state', arguments: JSON.stringify({ state: 'COMPLETED', verified: true }) });
  assert.equal(detectSpecSession(body).active, false);

  const standaloneWithCompleted = mkResponses(['/spec Build widget'], [
    { type: 'function_call', name: 'set_plan_state', arguments: JSON.stringify({ state: 'COMPLETED', verified: true }) },
  ]);
  assert.equal(detectSpecSession(standaloneWithCompleted).active, true);

  // /orch-off closes /spec-orch
  const orchBody = mkResponses(['/spec-orch Build widget', '/orch-off']);
  assert.equal(detectSpecSession(orchBody).active, false);
}

// 5. Delegated [[ORCH ...]] sub-agent worker must never activate top-level spec mode
{
  const workerBody = mkResponses([
    '[[ORCH v=1 plan=2026-11-29-demo task=T1 role=worker agent=ag/gemini-4-argon-high attempt=1]]\nImplement /spec feature ticket',
  ]);
  assert.equal(detectSpecSession(workerBody).active, false);
}

// 6. Tail injection idempotency + prompt-cache prefixHash invariance
{
  const normalBody = mkResponses(['<ide-context>doc</ide-context>\n\nBuild feature X']);
  const specBody = mkResponses(['<ide-context>doc</ide-context>\n\n/spec Build feature X']);

  const cacheNormal = applyContextPromptCache(JSON.parse(JSON.stringify(normalBody)), '/v1/responses', { estTokens: 3000, model: 'oai/gpt-5' }, CFG);
  const specState = detectSpecSession(specBody);
  assert.equal(injectSpecContext(specBody, specState), true);
  assert.equal(injectSpecContext(specBody, specState), false, 'injectSpecContext must be idempotent');
  const lastText = specBody.input[0].content[0].text;
  assert.match(lastText, /<spec-context mode="spec" phase="requirements"/);

  const cacheSpec = applyContextPromptCache(specBody, '/v1/responses', { estTokens: 3000, model: 'oai/gpt-5' }, CFG);
  assert.equal(cacheSpec.prefixHash, cacheNormal.prefixHash, '<spec-context> tail injection must preserve static prefixHash');
}

// 7. Conflicting skill suppression inside shapeRequest
{
  const toolIndex = require('../tool_index');
  const instrMod = require('../../storage_layer/instructions');
  const origHasIndex = toolIndex.hasIndex;
  const origMatched = toolIndex.matchedSkillsForPrompt;
  const origGetActive = instrMod.getActive;
  try {
    toolIndex.hasIndex = () => true;
    toolIndex.matchedSkillsForPrompt = () => new Set(['to-spec', 'implement-spec', 'loop-me', 'tdd']);
    instrMod.getActive = () => 'Base DB system prompt.';

    const b = mkResponses(['<ide-context>doc</ide-context>\n\n/spec write a spec for rate limiter']);
    b.instructions = [
      'Incoming system prompt.',
      '<skill><name>to-spec</name><path>/p/to-spec</path></skill>',
      '<skill><name>implement-spec</name><path>/p/implement-spec</path></skill>',
      '<skill><name>tdd</name><path>/p/tdd</path></skill>',
    ].join('\n');

    const meta = shapeRequest(b, '/v1/responses', 'conv_spec_skill_test');
    assert.equal(meta.specMode.active, true);
    assert.equal(meta.specMode.mode, 'spec');
    assert.ok(CONFLICTING_SPEC_SKILLS.has('to-spec'));
    assert.ok(b.input[0].content[0].text.includes('<spec-context mode="spec"'));
    assert.equal(meta.changes.skillsKept, 1);
    assert.ok(b.instructions.includes('<name>tdd</name>'), 'non-conflicting skill tdd must stay');
    assert.ok(!b.instructions.includes('<name>to-spec</name>'), 'conflicting skill to-spec must be suppressed');
    assert.ok(!b.instructions.includes('<name>implement-spec</name>'), 'conflicting skill implement-spec must be suppressed');
  } finally {
    toolIndex.hasIndex = origHasIndex;
    toolIndex.matchedSkillsForPrompt = origMatched;
    instrMod.getActive = origGetActive;
  }
}

// 8. Orchestration detector: /spec and /spec-plan stay PASSTHROUGH; /spec-orch triggers ORCH; /spec off closes it
{
  const dSpec = detectRequest(mkResponses(['/spec Build feature']), { enabled: true });
  assert.equal(dSpec.kind, 'PASSTHROUGH');

  const dPlan = detectRequest(mkResponses(['/spec-plan Build feature']), { enabled: true });
  assert.equal(dPlan.kind, 'PASSTHROUGH');

  const dOrch = detectRequest(mkResponses(['/spec-orch @ag/claude-opus-4-6-thinking Build feature']), { enabled: true });
  assert.equal(dOrch.kind, 'ORCH');
  assert.equal(dOrch.triggerKind, 'spec-orch');
  assert.equal(dOrch.requestedOrchestrator, 'ag/claude-opus-4-6-thinking');

  const dOrchDelta = detectRequest(mkResponses(['/spec-orch delta auth-flow Add MFA']), { enabled: true });
  assert.equal(dOrchDelta.kind, 'ORCH');
  assert.equal(dOrchDelta.requestedOrchestrator, null, 'delta token must not be parsed as model');

  const dClosed = detectRequest(mkResponses(['/spec-orch Build feature', '/spec off']), { enabled: true });
  assert.equal(dClosed.kind, 'PASSTHROUGH');
}

// 9. patchActiveInstructions idempotency + section preservation
{
  const specMd = fs.readFileSync(pathMod.join(__dirname, '../../storage_layer/spec_instructions.md'), 'utf8');
  const sampleActive = [
    '<system_prompt>',
    '## Planning workflow',
    'A user-controlled planning workflow is available in this conversation. The user decides when to enter it (by typing `/plan ...` or `/orch-plan ...` (see "Orchestration Mode"), or',
    'using the Plan affordance in the query box).',
    '## Orchestration Mode (`/orch-plan`)',
    'Orchestration rules here.',
    '',
    '# Domain Specific Instructions',
    'Android rules.',
    '</system_prompt>',
  ].join('\n');

  const pass1 = patchActiveInstructions(sampleActive, specMd);
  const pass2 = patchActiveInstructions(pass1, specMd);
  assert.equal(pass1, pass2, 'patchActiveInstructions must be idempotent');
  assert.ok(pass1.includes(START_MARK) && pass1.includes(END_MARK));
  assert.ok(pass1.includes('`/spec-plan ...`, or `/spec-orch ...`'));
  assert.ok(pass1.indexOf('## Spec-Driven Development Mode') < pass1.indexOf('# Domain Specific Instructions'));
  assert.ok(pass1.includes('## Orchestration Mode'));
}

console.log('PASS: spec-mode.test.js');
