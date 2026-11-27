'use strict';
process.env.LOG_TO_PG = 'false';

const assert = require('node:assert/strict');
const {
  canonicalizeObject,
  cleanStaticPrefixText,
  isClaudeModel,
  stabilizePrefix,
  applyAnthropicCacheControl,
  applyContextPromptCache,
} = require('../prompt_cache');
const {
  derivePromptCacheKey,
  applyPromptCacheKey,
  stripIncompatibleCacheControl,
  trackCacheHealth,
} = require('../../connection_layer/prompt_cache');
const { usageFromJson } = require('../../connection_layer/utils');

function countCacheControl(val) {
  if (!val || typeof val !== 'object') return 0;
  if (Array.isArray(val)) return val.reduce((n, item) => n + countCacheControl(item), 0);
  let n = Object.prototype.hasOwnProperty.call(val, 'cache_control') && val.cache_control != null ? 1 : 0;
  for (const k of Object.keys(val)) {
    if (k !== 'cache_control') n += countCacheControl(val[k]);
  }
  return n;
}

// =========================================================================
// 1. Prefix stabilization determinism
// =========================================================================
{
  const bodyA = {
    model: 'oai/gpt-5',
    instructions: [
      'You are an assistant.   ',
      '<!-- request_id: abc-111 -->',
      'timestamp: 2026-11-24T10:00:00Z',
      'Rule 1: be accurate.\t ',
      '```json',
      '<!-- request_id: inside-fence-keep -->',
      'timestamp: 2026-01-01T00:00:00Z   ',
      '{ "keep": true }',
      '```',
      'End.',
    ].join('\r\n'),
    tools: [
      {
        type: 'function',
        name: 'read_file',
        parameters: {
          type: 'object',
          required: ['path'],
          properties: {
            encoding: { type: 'string', description: 'charset' },
            path: { description: 'file path', type: 'string' },
          },
        },
      },
    ],
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<ide-context>\ntimestamp: 2026-11-24T10:00:00Z\n</ide-context>\n\nHello   \r\n<!-- request_id: user-keep -->',
          },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'output_text', text: 'timestamp: 2026-11-24T10:00:01Z  ' }],
      },
    ],
  };

  const bodyB = {
    model: 'oai/gpt-5',
    instructions: [
      'You are an assistant.',
      '<!-- request_id: zzz-999 -->',
      'timestamp: 2026-12-31T23:59:59Z',
      'Rule 1: be accurate.',
      '```json',
      '<!-- request_id: inside-fence-keep -->',
      'timestamp: 2026-01-01T00:00:00Z   ',
      '{ "keep": true }',
      '```',
      'End.',
    ].join('\n'),
    tools: [
      {
        parameters: {
          properties: {
            path: { type: 'string', description: 'file path' },
            encoding: { description: 'charset', type: 'string' },
          },
          required: ['path'],
          type: 'object',
        },
        name: 'read_file',
        type: 'function',
      },
    ],
    input: JSON.parse(JSON.stringify(bodyA.input)),
  };

  const origInputSnapshot = JSON.stringify(bodyA.input);
  const resA = stabilizePrefix(bodyA, '/v1/responses', { promptCacheStabilize: true });
  const resB = stabilizePrefix(bodyB, '/v1/responses', { promptCacheStabilize: true });

  assert.match(resA.prefixHash, /^[0-9a-f]{16}$/);
  assert.equal(resA.prefixHash, resB.prefixHash, 'identical tools/instructions after stabilization must produce identical prefixHash');
  assert.equal(resA.stabilized, true);
  assert.equal(JSON.stringify(bodyA.tools), JSON.stringify(bodyB.tools), 'canonicalized tool JSON must match byte-for-byte');
  assert.deepEqual(
    Object.keys(bodyA.tools[0]),
    ['name', 'parameters', 'type'],
    'canonicalizeObject sorts top-level keys'
  );
  assert.deepEqual(
    Object.keys(canonicalizeObject({ b: 1, a: { d: 2, c: 3 } }).a),
    ['c', 'd'],
    'canonicalizeObject sorts nested keys recursively'
  );

  // Fenced code block inside instructions preserved verbatim (including volatile markers & trailing spaces)
  assert.ok(bodyA.instructions.includes('<!-- request_id: inside-fence-keep -->'));
  assert.ok(bodyA.instructions.includes('timestamp: 2026-01-01T00:00:00Z   '));
  assert.ok(!bodyA.instructions.includes('abc-111'));
  assert.ok(!bodyA.instructions.includes('2026-11-24T10:00:00Z'));
  assert.equal(cleanStaticPrefixText('line1   \r\nline2\t\r\n'), 'line1\nline2\n');

  // Historical user/assistant messages NEVER mutated
  assert.equal(JSON.stringify(bodyA.input), origInputSnapshot, 'input user/assistant messages must never be mutated');

  // Messages format: leading system/developer cleaned, historical user/assistant preserved untouched
  const chatBody = {
    model: 'oai/gpt-5',
    messages: [
      { role: 'system', content: 'Sys prompt  \r\ntimestamp: 2026-11-24T10:00:00Z\r\nStay helpful.' },
      { role: 'user', content: '<ide-context>\ntimestamp: 2026-11-24T10:00:00Z\n</ide-context>\nKeep trailing  ' },
      { role: 'assistant', content: 'timestamp: 2026-11-24T10:00:05Z  ' },
    ],
  };
  const origUser = chatBody.messages[1].content;
  const origAssistant = chatBody.messages[2].content;
  const chatStab = stabilizePrefix(chatBody, '/v1/chat/completions', { promptCacheStabilize: true });
  assert.match(chatStab.prefixHash, /^[0-9a-f]{16}$/);
  assert.equal(chatBody.messages[0].content, 'Sys prompt\nStay helpful.');
  assert.equal(chatBody.messages[1].content, origUser);
  assert.equal(chatBody.messages[2].content, origAssistant);

  // Adding cache_control does not change prefixHash
  const msgBodyNoCc = {
    model: 'anthropic/claude-sonnet-4-5',
    system: [{ type: 'text', text: 'System rules' }],
    tools: [{ name: 't1', input_schema: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'hi' }],
  };
  const msgBodyWithCc = {
    model: 'anthropic/claude-sonnet-4-5',
    system: [{ type: 'text', text: 'System rules', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 't1', input_schema: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hi' }],
  };
  const h1 = stabilizePrefix(msgBodyNoCc, '/v1/messages', { promptCacheStabilize: true }).prefixHash;
  const h2 = stabilizePrefix(msgBodyWithCc, '/v1/messages', { promptCacheStabilize: true }).prefixHash;
  assert.equal(h1, h2, 'cache_control must not change prefixHash');
  assert.equal(isClaudeModel('anthropic/claude-sonnet-4-5'), true);
  assert.equal(isClaudeModel('ag/opus-4-6'), true);
  assert.equal(isClaudeModel('oai/gpt-5'), false);
}

// =========================================================================
// 2. OpenAI prompt_cache_key
// =========================================================================
{
  const cfg = { promptCacheKeyEnabled: true };

  const derived = derivePromptCacheKey('conv_1111222233334444', 'oai/gpt-5');
  assert.match(derived, /^pck_[0-9a-f]{24}$/);

  // Deterministic across turns on /v1/responses and /v1/chat/completions
  const respTurn1 = { model: 'oai/gpt-5', input: [{ role: 'user', content: 'turn 1' }] };
  const respTurn2 = { model: 'oai/gpt-5', input: [{ role: 'user', content: 'turn 1' }, { role: 'user', content: 'turn 2' }] };
  const r1 = applyPromptCacheKey(respTurn1, '/v1/responses', 'conv_abc', 'oai/gpt-5', cfg);
  const r2 = applyPromptCacheKey(respTurn2, '/v1/responses', 'conv_abc', 'oai/gpt-5', cfg);
  assert.equal(r1.injected, true);
  assert.equal(r2.injected, true);
  assert.match(r1.key, /^pck_[0-9a-f]{24}$/);
  assert.equal(r1.key, r2.key, 'same convId + model across turns must produce identical prompt_cache_key');
  assert.equal(respTurn1.prompt_cache_key, r1.key);

  const chatReq = { model: 'oai/gpt-5', messages: [{ role: 'user', content: 'hi' }] };
  const rc = applyPromptCacheKey(chatReq, '/v1/chat/completions', 'conv_abc', 'oai/gpt-5', cfg);
  assert.equal(rc.injected, true);
  assert.equal(rc.key, r1.key);

  // Same convId + different model (fallback) => different key when proxy-injected
  const fbBody = { model: 'oai/gpt-5', input: [] };
  const initial = applyPromptCacheKey(fbBody, '/v1/responses', 'conv_abc', 'oai/gpt-5', cfg, {
    clientProvidedKey: false,
    proxyInjectedKey: false,
  });
  const afterFb = applyPromptCacheKey(fbBody, '/v1/responses', 'conv_abc', 'oai/gpt-5-mini', cfg, {
    clientProvidedKey: false,
    proxyInjectedKey: initial.injected,
  });
  assert.equal(afterFb.injected, true);
  assert.match(afterFb.key, /^pck_[0-9a-f]{24}$/);
  assert.notEqual(afterFb.key, initial.key, 'different model must produce different proxy prompt_cache_key');
  assert.equal(fbBody.prompt_cache_key, afterFb.key);

  // Client-provided prompt_cache_key preserved untouched even on fallback (including into Claude)
  const clientBody = { model: 'oai/gpt-5', prompt_cache_key: 'client_custom_key_123' };
  const c1 = applyPromptCacheKey(clientBody, '/v1/responses', 'conv_abc', 'oai/gpt-5', cfg, { clientProvidedKey: true });
  assert.equal(c1.injected, false);
  assert.equal(c1.key, 'client_custom_key_123');
  const c2 = applyPromptCacheKey(clientBody, '/v1/responses', 'conv_abc', 'oai/gpt-5-mini', cfg, { clientProvidedKey: true });
  assert.equal(c2.injected, false);
  assert.equal(clientBody.prompt_cache_key, 'client_custom_key_123');
  const c3 = applyPromptCacheKey(clientBody, '/v1/responses', 'conv_abc', 'ag/claude-opus-4-6', cfg, { clientProvidedKey: true });
  assert.equal(c3.injected, false);
  assert.equal(clientBody.prompt_cache_key, 'client_custom_key_123');

  // Skipped on /v1/messages and Claude models
  const anthropicBody = { model: 'oai/gpt-5', messages: [] };
  const rMsg = applyPromptCacheKey(anthropicBody, '/v1/messages', 'conv_abc', 'oai/gpt-5', cfg);
  assert.equal(rMsg.injected, false);
  assert.equal(anthropicBody.prompt_cache_key, undefined);

  const claudeBody = { model: 'ag/claude-sonnet-4-5', messages: [] };
  const rClaude = applyPromptCacheKey(claudeBody, '/v1/chat/completions', 'conv_abc', 'ag/claude-sonnet-4-5', cfg);
  assert.equal(rClaude.injected, false);
  assert.equal(claudeBody.prompt_cache_key, undefined);

  // Deleted if fallback switches from OpenAI into Claude
  const switchBody = { model: 'oai/gpt-5', messages: [] };
  const sw1 = applyPromptCacheKey(switchBody, '/v1/chat/completions', 'conv_abc', 'oai/gpt-5', cfg, {
    clientProvidedKey: false,
    proxyInjectedKey: false,
  });
  assert.equal(sw1.injected, true);
  assert.ok(switchBody.prompt_cache_key);
  const sw2 = applyPromptCacheKey(switchBody, '/v1/chat/completions', 'conv_abc', 'ag/claude-sonnet-4-5', cfg, {
    clientProvidedKey: false,
    proxyInjectedKey: sw1.injected,
  });
  assert.equal(sw2.injected, false);
  assert.equal(sw2.key, null);
  assert.equal(switchBody.prompt_cache_key, undefined, 'proxy-injected prompt_cache_key must be deleted on fallback to Claude');
}

// =========================================================================
// 3. Anthropic cache_control breakpoints + stripIncompatibleCacheControl
// =========================================================================
{
  const baseCfg = {
    promptCacheStabilize: true,
    promptCacheBreakpoints: true,
    promptCacheClaudeResponses: false,
    promptCacheMinTokens: 2048,
    promptCacheMinTurns: 2,
  };

  // Active on /v1/messages when estTokens >= minTokens and turnCount >= minTurns
  const msgReq = {
    model: 'anthropic/claude-sonnet-4-5',
    system: 'You are helpful.',
    tools: [{ name: 't1', input_schema: { type: 'object' } }, { name: 't2', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'turn 2' },
    ],
  };
  const addedMsg = applyAnthropicCacheControl(msgReq, '/v1/messages', { estTokens: 4000, model: msgReq.model }, baseCfg);
  assert.equal(addedMsg, 4);
  assert.equal(countCacheControl(msgReq), 4);
  assert.deepEqual(msgReq.tools[1].cache_control, { type: 'ephemeral' });
  assert.deepEqual(msgReq.system[0].cache_control, { type: 'ephemeral' });

  // Active on Claude /v1/chat/completions
  const chatClaudeReq = {
    model: 'ag/claude-opus-4-6',
    tools: [{ type: 'function', function: { name: 'read_file' } }],
    messages: [
      { role: 'system', content: 'System instructions' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ack' },
      { role: 'user', content: 'second' },
    ],
  };
  const ctxRes = applyContextPromptCache(chatClaudeReq, '/v1/chat/completions', { estTokens: 3000, model: chatClaudeReq.model }, baseCfg);
  assert.match(ctxRes.prefixHash, /^[0-9a-f]{16}$/);
  assert.equal(ctxRes.breakpointsAdded, 4);
  assert.equal(countCacheControl(chatClaudeReq), 4);

  // Never exceed 4 total breakpoints when client already supplies 2
  const preAnnotated = {
    model: 'anthropic/claude-sonnet-4-5',
    system: [{ type: 'text', text: 'Sys', cache_control: { type: 'ephemeral' } }],
    tools: [
      { name: 't1', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } },
      { name: 't2', input_schema: { type: 'object' } },
    ],
    messages: [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ],
  };
  const addedCapped = applyAnthropicCacheControl(preAnnotated, '/v1/messages', { estTokens: 5000, model: preAnnotated.model }, baseCfg);
  assert.equal(addedCapped, 2, 'proxy must add at most 4 - existing (2) breakpoints');
  assert.equal(countCacheControl(preAnnotated), 4);

  // Gated OFF when estTokens < minTokens
  const smallTokens = {
    model: 'anthropic/claude-sonnet-4-5',
    system: 'Sys',
    messages: [{ role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' }],
  };
  assert.equal(applyAnthropicCacheControl(smallTokens, '/v1/messages', { estTokens: 1000, model: smallTokens.model }, baseCfg), 0);
  assert.equal(countCacheControl(smallTokens), 0);

  // Gated OFF when turnCount < minTurns (1-turn call gets 0 breakpoints)
  const oneTurn = {
    model: 'anthropic/claude-sonnet-4-5',
    system: 'Sys',
    messages: [{ role: 'user', content: 'only turn 1' }],
  };
  assert.equal(applyAnthropicCacheControl(oneTurn, '/v1/messages', { estTokens: 5000, model: oneTurn.model }, baseCfg), 0);
  assert.equal(countCacheControl(oneTurn), 0);

  // Skipped on /v1/responses by default even with Claude model
  const claudeResponses = {
    model: 'ag/claude-sonnet-4-5',
    tools: [{ type: 'function', name: 't1' }],
    input: [{ role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' }],
  };
  assert.equal(
    applyAnthropicCacheControl(claudeResponses, '/v1/responses', { estTokens: 5000, model: claudeResponses.model }, baseCfg),
    0
  );
  assert.equal(countCacheControl(claudeResponses), 0);

  // Skipped on non-Claude models on /v1/chat/completions
  const openaiChat = {
    model: 'oai/gpt-5',
    tools: [{ type: 'function', function: { name: 't1' } }],
    messages: [
      { role: 'system', content: 'Sys' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ],
  };
  assert.equal(
    applyAnthropicCacheControl(openaiChat, '/v1/chat/completions', { estTokens: 5000, model: openaiChat.model }, baseCfg),
    0
  );
  assert.equal(countCacheControl(openaiChat), 0);

  // stripIncompatibleCacheControl removes cache_control when switching away from Claude on non-/v1/messages
  const strippedTarget = JSON.parse(JSON.stringify(chatClaudeReq));
  assert.equal(countCacheControl(strippedTarget), 4);
  const removed = stripIncompatibleCacheControl(strippedTarget, 'oai/gpt-5', '/v1/chat/completions');
  assert.equal(removed, 4);
  assert.equal(countCacheControl(strippedTarget), 0);

  // Leaves Claude or /v1/messages untouched
  const keepClaude = JSON.parse(JSON.stringify(chatClaudeReq));
  assert.equal(stripIncompatibleCacheControl(keepClaude, 'ag/claude-opus-4-6', '/v1/chat/completions'), 0);
  assert.equal(countCacheControl(keepClaude), 4);

  const keepMessages = JSON.parse(JSON.stringify(msgReq));
  assert.equal(stripIncompatibleCacheControl(keepMessages, 'oai/gpt-5', '/v1/messages'), 0);
  assert.equal(countCacheControl(keepMessages), 4);
}

// =========================================================================
// 4. Multi-format cached-token extraction (usageFromJson)
// =========================================================================
{
  // OpenAI Chat Completions
  assert.deepEqual(
    usageFromJson({
      usage: {
        prompt_tokens: 4000,
        completion_tokens: 120,
        prompt_tokens_details: { cached_tokens: 3000 },
      },
    }),
    { prompt: 4000, completion: 120, cached: 3000, cacheCreation: 0 }
  );

  // OpenAI Responses
  assert.deepEqual(
    usageFromJson({
      response: {
        usage: {
          input_tokens: 5000,
          output_tokens: 80,
          input_tokens_details: { cached_tokens: 4200 },
        },
      },
    }),
    { prompt: 5000, completion: 80, cached: 4200, cacheCreation: 0 }
  );

  // Anthropic Messages (top-level usage)
  assert.deepEqual(
    usageFromJson({
      usage: {
        input_tokens: 1500,
        output_tokens: 200,
        cache_read_input_tokens: 9000,
        cache_creation_input_tokens: 1200,
      },
    }),
    { prompt: 1500, completion: 200, cached: 9000, cacheCreation: 1200 }
  );

  // Anthropic Messages SSE message_start (`message.usage`)
  assert.deepEqual(
    usageFromJson({
      type: 'message_start',
      message: {
        usage: {
          input_tokens: 2500,
          output_tokens: 10,
          cache_read_input_tokens: 1800,
          cache_creation_input_tokens: 400,
        },
      },
    }),
    { prompt: 2500, completion: 10, cached: 1800, cacheCreation: 400 }
  );
}

// =========================================================================
// 5. Instability detector (trackCacheHealth)
// =========================================================================
{
  const testState = { stats: {}, convCacheState: new Map() };
  const cfg = { cacheAlertMinRate: 0.3, cacheAlertMinTokens: 2048 };

  // Turn 1 never alerts even with 0% hit rate
  const t1 = trackCacheHealth('conv_health_1', 'oai/gpt-5', 'aaaa1111bbbb2222', { prompt: 4000, completion: 50, cached: 0, cacheCreation: 0 }, cfg, testState);
  assert.equal(t1.alert, null);
  assert.equal(t1.hitRate, 0);
  assert.equal(testState.stats.promptCache.alerts, 0);

  // Turn 2: same prefix + warm hit rate (80%) => no alert, warmHits increments
  const t2 = trackCacheHealth('conv_health_1', 'oai/gpt-5', 'aaaa1111bbbb2222', { prompt: 4000, completion: 50, cached: 3200, cacheCreation: 0 }, cfg, testState);
  assert.equal(t2.alert, null);
  assert.equal(t2.hitRate, 0.8);
  assert.equal(testState.convCacheState.get('conv_health_1').warmHits, 1);

  // Turn 3: same prefix + hit rate drops to 5% (>= minTokens) => 'hit_rate_drop'
  const t3 = trackCacheHealth('conv_health_1', 'oai/gpt-5', 'aaaa1111bbbb2222', { prompt: 4000, completion: 50, cached: 200, cacheCreation: 0 }, cfg, testState);
  assert.equal(t3.alert, 'hit_rate_drop');
  assert.equal(testState.stats.promptCache.hitRateDrops, 1);

  // Turn 4: changed prefixHash + low hit rate => 'prefix_changed' prioritized over 'hit_rate_drop'
  const t4 = trackCacheHealth('conv_health_1', 'oai/gpt-5', 'cccc3333dddd4444', { prompt: 4000, completion: 50, cached: 100, cacheCreation: 0 }, cfg, testState);
  assert.equal(t4.alert, 'prefix_changed');
  assert.equal(testState.stats.promptCache.prefixChanges, 1);
  assert.equal(testState.stats.promptCache.hitRateDrops, 1);

  // Separate conversation switching model mid-session => 'model_switched'
  const m1 = trackCacheHealth('conv_health_2', 'oai/gpt-5', 'eeee5555ffff6666', { prompt: 3000, completion: 40, cached: 0, cacheCreation: 0 }, cfg, testState);
  assert.equal(m1.alert, null);
  const m2 = trackCacheHealth('conv_health_2', 'oai/gpt-5-mini', 'eeee5555ffff6666', { prompt: 3000, completion: 40, cached: 0, cacheCreation: 0 }, cfg, testState);
  assert.equal(m2.alert, 'model_switched');
  assert.equal(testState.stats.promptCache.modelSwitches, 1);
  assert.equal(testState.stats.promptCache.alerts, 3);
  assert.equal(testState.stats.promptCache.recentAlerts.length, 3);
}

console.log('PASS: prompt-cache.test.js');
