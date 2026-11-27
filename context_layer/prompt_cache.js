'use strict';
const crypto = require('crypto');

const VOLATILE_COMMENT_RX = /<!--\s*(?:req(?:uest)?_?id|timestamp|trace_?id)\s*:[^>]*-->/gi;
const VOLATILE_LINE_RX = /^(?:request_id|req_id|trace_id|timestamp|current_time)\s*:\s*\S+.*$/i;
const COMMENT_MARK = '\u0000__9R_VOLATILE__\u0000';
const CLAUDE_MODEL_RX = /claude|sonnet|opus|haiku/i;

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function canonicalizeObject(obj) {
  if (Array.isArray(obj)) return obj.map(canonicalizeObject);
  if (!isPlainObject(obj)) return obj;
  const out = {};
  for (const k of Object.keys(obj).sort()) out[k] = canonicalizeObject(obj[k]);
  return out;
}

function cleanNonFenceChunk(lines) {
  const joined = lines.join('\n');
  VOLATILE_COMMENT_RX.lastIndex = 0;
  const marked = VOLATILE_COMMENT_RX.test(joined)
    ? joined.replace(VOLATILE_COMMENT_RX, COMMENT_MARK)
    : joined;
  const out = [];
  for (const line of marked.split('\n')) {
    if (line.includes(COMMENT_MARK)) {
      const stripped = line.split(COMMENT_MARK).join('');
      if (stripped.trim() === '') continue;
      if (VOLATILE_LINE_RX.test(stripped)) continue;
      out.push(stripped.replace(/[ \t]+$/, ''));
      continue;
    }
    if (VOLATILE_LINE_RX.test(line)) continue;
    out.push(line.replace(/[ \t]+$/, ''));
  }
  return out;
}

function cleanStaticPrefixText(str) {
  if (typeof str !== 'string') return str;
  const lines = str.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let chunk = [];
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inFence && chunk.length) {
        out.push(...cleanNonFenceChunk(chunk));
        chunk = [];
      }
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) out.push(line);
    else chunk.push(line);
  }
  if (chunk.length) out.push(...cleanNonFenceChunk(chunk));
  return out.join('\n');
}

function stripCacheControlForHash(val) {
  if (Array.isArray(val)) return val.map(stripCacheControlForHash);
  if (!isPlainObject(val)) return val;
  const out = {};
  for (const k of Object.keys(val)) {
    if (k === 'cache_control') continue;
    out[k] = stripCacheControlForHash(val[k]);
  }
  return out;
}

function isClaudeModel(model) {
  return CLAUDE_MODEL_RX.test(String(model || ''));
}

function stabilizePrefix(body, path, cfg) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { prefixHash: null, stabilized: false };
  }
  if (body.tools == null && body.instructions == null && body.system == null && body.messages == null && body.input == null) {
    return { prefixHash: null, stabilized: false };
  }

  const doStabilize = !cfg || cfg.promptCacheStabilize !== false;
  let mutated = false;

  if (doStabilize) {
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      body.tools = body.tools.map(canonicalizeObject);
      mutated = true;
    }
    if (typeof body.instructions === 'string') {
      const cleaned = cleanStaticPrefixText(body.instructions);
      if (cleaned !== body.instructions) { body.instructions = cleaned; mutated = true; }
    }
    if (typeof body.system === 'string') {
      const cleaned = cleanStaticPrefixText(body.system);
      if (cleaned !== body.system) { body.system = cleaned; mutated = true; }
    } else if (Array.isArray(body.system)) {
      for (const blk of body.system) {
        if (blk && typeof blk === 'object' && blk.type === 'text' && typeof blk.text === 'string') {
          const cleaned = cleanStaticPrefixText(blk.text);
          if (cleaned !== blk.text) { blk.text = cleaned; mutated = true; }
        }
      }
    }
    if (Array.isArray(body.messages)) {
      for (const msg of body.messages) {
        if (!msg || (msg.role !== 'system' && msg.role !== 'developer')) break;
        if (typeof msg.content === 'string') {
          const cleaned = cleanStaticPrefixText(msg.content);
          if (cleaned !== msg.content) { msg.content = cleaned; mutated = true; }
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
              const cleaned = cleanStaticPrefixText(part.text);
              if (cleaned !== part.text) { part.text = cleaned; mutated = true; }
            }
          }
        }
      }
    }
  }

  const leadingSys = [];
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || (msg.role !== 'system' && msg.role !== 'developer')) break;
      leadingSys.push(stripCacheControlForHash(msg));
    }
  }

  const toolsSnap = Array.isArray(body.tools) && body.tools.length > 0 ? stripCacheControlForHash(body.tools) : null;
  const instructionsSnap = typeof body.instructions === 'string' && body.instructions.length > 0 ? body.instructions : null;
  const systemSnap = (typeof body.system === 'string' && body.system.length > 0)
    ? body.system
    : (Array.isArray(body.system) && body.system.length > 0 ? stripCacheControlForHash(body.system) : null);
  const sysMsgsSnap = leadingSys.length > 0 ? leadingSys : null;

  if (!toolsSnap && !instructionsSnap && !systemSnap && !sysMsgsSnap) {
    return { prefixHash: null, stabilized: mutated };
  }

  const prefixSnapshot = {
    tools: toolsSnap,
    instructions: instructionsSnap,
    system: systemSnap,
    sysMsgs: sysMsgsSnap,
  };
  const prefixHash = crypto
    .createHash('sha1')
    .update(JSON.stringify(canonicalizeObject(prefixSnapshot)))
    .digest('hex')
    .slice(0, 16);

  return { prefixHash, stabilized: Boolean(mutated || (doStabilize && prefixHash)) };
}

function countCacheControl(val) {
  if (!val || typeof val !== 'object') return 0;
  if (Array.isArray(val)) {
    let n = 0;
    for (const item of val) n += countCacheControl(item);
    return n;
  }
  let n = Object.prototype.hasOwnProperty.call(val, 'cache_control') && val.cache_control != null ? 1 : 0;
  for (const k of Object.keys(val)) {
    if (k !== 'cache_control') n += countCacheControl(val[k]);
  }
  return n;
}

function attachToLastBlock(arr) {
  for (let i = arr.length - 1; i >= 0; i--) {
    const blk = arr[i];
    if (!blk || typeof blk !== 'object') continue;
    if (blk.type === 'thinking' || blk.type === 'redacted_thinking') continue;
    if (blk.type === 'text' && (!blk.text || !String(blk.text).trim())) continue;
    if (blk.cache_control) return false;
    blk.cache_control = { type: 'ephemeral' };
    return true;
  }
  return false;
}

function applyAnthropicCacheControl(body, path, meta, cfg) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 0;
  if (!cfg || !cfg.promptCacheBreakpoints) return 0;

  const p = String(path || '');
  const isMessagesEndpoint = /\/messages$/.test(p);
  const isChatEndpoint = /\/chat\/completions$/.test(p);
  const isResponsesEndpoint = /\/responses$/.test(p);
  const model = body.model || (meta && meta.model) || '';

  const eligible = isMessagesEndpoint
    || (isClaudeModel(model) && (isChatEndpoint || (Boolean(cfg.promptCacheClaudeResponses) && isResponsesEndpoint)));
  if (!eligible) return 0;

  const existing = countCacheControl(body.tools)
    + countCacheControl(body.system)
    + countCacheControl(body.messages)
    + countCacheControl(body.input);
  let remaining = Math.max(0, 4 - existing);
  if (remaining <= 0) return 0;

  const estTokens = (meta && meta.estTokens) || 0;
  let turnCount = 0;
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) if (m && m.role === 'user') turnCount++;
  } else if (Array.isArray(body.input)) {
    for (const m of body.input) if (m && m.role === 'user') turnCount++;
  } else if (typeof body.input === 'string') {
    turnCount = 1;
  }

  const minTokens = cfg.promptCacheMinTokens ?? 2048;
  const minTurns = cfg.promptCacheMinTurns ?? 2;
  if (estTokens < minTokens || turnCount < minTurns) return 0;

  let added = 0;

  // 1. Last tool in body.tools
  if (remaining > 0 && Array.isArray(body.tools) && body.tools.length > 0) {
    const lastTool = body.tools[body.tools.length - 1];
    if (lastTool && typeof lastTool === 'object' && !lastTool.cache_control) {
      lastTool.cache_control = { type: 'ephemeral' };
      remaining--;
      added++;
    }
  }

  // 2. Static system block
  if (remaining > 0) {
    if (isMessagesEndpoint && body.system) {
      if (typeof body.system === 'string' && body.system.trim().length > 0) {
        body.system = [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }];
        remaining--;
        added++;
      } else if (Array.isArray(body.system) && body.system.length > 0) {
        if (attachToLastBlock(body.system)) { remaining--; added++; }
      }
    } else if (isChatEndpoint && Array.isArray(body.messages)) {
      let lastSys = null;
      for (const msg of body.messages) {
        if (!msg || (msg.role !== 'system' && msg.role !== 'developer')) break;
        lastSys = msg;
      }
      if (lastSys && !lastSys.cache_control) {
        if (typeof lastSys.content === 'string' && lastSys.content.trim().length > 0) {
          lastSys.content = [{ type: 'text', text: lastSys.content, cache_control: { type: 'ephemeral' } }];
          remaining--;
          added++;
        } else if (Array.isArray(lastSys.content) && lastSys.content.length > 0) {
          if (attachToLastBlock(lastSys.content)) { remaining--; added++; }
        }
      }
    }
  }

  // 3. Rolling history turns (N-2 and N-1)
  if (remaining > 0) {
    const list = isResponsesEndpoint
      ? (Array.isArray(body.input) ? body.input : null)
      : (Array.isArray(body.messages) ? body.messages : null);
    if (list) {
      const history = list.filter(m => m && typeof m === 'object' && m.role !== 'system' && m.role !== 'developer');
      const len = history.length;
      const idxs = len === 0 ? [] : (len === 1 ? [0] : [len - 2, len - 1]);
      for (const idx of idxs) {
        if (remaining <= 0) break;
        const msg = history[idx];
        if (!msg || countCacheControl(msg) > 0) continue;
        if (typeof msg.content === 'string') {
          if (msg.content.trim().length === 0) continue;
          msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }];
          remaining--;
          added++;
        } else if (Array.isArray(msg.content) && msg.content.length > 0) {
          if (attachToLastBlock(msg.content)) { remaining--; added++; }
        }
      }
    }
  }

  return added;
}

function applyContextPromptCache(body, path, meta, cfg) {
  const { prefixHash, stabilized } = stabilizePrefix(body, path, cfg);
  const breakpointsAdded = applyAnthropicCacheControl(body, path, meta, cfg);
  return { prefixHash, stabilized, breakpointsAdded };
}

module.exports = {
  canonicalizeObject,
  cleanStaticPrefixText,
  isClaudeModel,
  stabilizePrefix,
  applyAnthropicCacheControl,
  applyContextPromptCache,
};
