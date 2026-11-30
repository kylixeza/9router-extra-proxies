'use strict';
// ponytail: lightweight stateless SDD detector + tail-only <spec-context> injector.
// Upgrade to standalone spec_layer (:20132) only if hard SSE tool-call write blocking or a dedicated Spec UI is needed.

const IDE_CLOSE_TAG = '</ide-context>';
const SUBAGENT_MARKER_RX = /\[\[ORCH v=1 plan=[\w.-]+ task=T\d+ role=(?:worker|fixer) agent=\S+ attempt=\d+\]\]/;
const SPEC_CMD_RX = /^\/(spec-orch|spec-plan|spec)(?=$|\s)([\s\S]*)$/i;
const ORCH_OFF_RX = /^\/orch-off(?=$|\s)/i;
const PROCEED_RX = /^Proceed with the approved implementation plan\.?$/i;

const CONFLICTING_SPEC_SKILLS = new Set(['to-spec', 'implement-spec', 'loop-me']);
const PHASE_ORDER = ['requirements', 'design', 'tasks', 'implement', 'verify'];
const SUBCOMMANDS = new Set(['delta', 'clarify', 'next', 'implement', 'apply', 'verify', 'audit', 'status', 'off']);

function extractUserText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join('\n');
  }
  return '';
}

function stripIdeContext(text) {
  if (typeof text !== 'string' || !text) return '';
  let s = text;
  const idx = s.lastIndexOf(IDE_CLOSE_TAG);
  if (idx >= 0) s = s.slice(idx + IDE_CLOSE_TAG.length);
  s = s.trim();
  if (s.startsWith('<user-query>')) {
    s = s.slice('<user-query>'.length);
    if (s.endsWith('</user-query>')) s = s.slice(0, -'</user-query>'.length);
    s = s.trim();
  }
  return s;
}

function getItems(body) {
  if (!body || typeof body !== 'object') return [];
  if (Array.isArray(body.input)) return body.input;
  if (Array.isArray(body.messages)) return body.messages;
  if (typeof body.input === 'string') return [{ role: 'user', content: body.input }];
  return [];
}

function parseSetPlanState(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.type === 'function_call' && item.name === 'set_plan_state' && typeof item.arguments === 'string') {
    try { return JSON.parse(item.arguments).state || null; } catch (_) { return null; }
  }
  if (item.role === 'assistant' && Array.isArray(item.tool_calls)) {
    for (const tc of item.tool_calls) {
      if (tc && tc.function && tc.function.name === 'set_plan_state' && typeof tc.function.arguments === 'string') {
        try { return JSON.parse(tc.function.arguments).state || null; } catch (_) {}
      }
    }
  }
  return null;
}

function inspectWrittenSpecPhase(item) {
  const argsList = [];
  if (item && item.type === 'function_call' && (item.name === 'write_file' || item.name === 'replace_file_content' || item.name === 'multi_replace_file_content')) {
    if (typeof item.arguments === 'string') argsList.push(item.arguments);
  } else if (item && item.role === 'assistant' && Array.isArray(item.tool_calls)) {
    for (const tc of item.tool_calls) {
      const fn = tc && tc.function;
      if (fn && (fn.name === 'write_file' || fn.name === 'replace_file_content' || fn.name === 'multi_replace_file_content') && typeof fn.arguments === 'string') {
        argsList.push(fn.arguments);
      }
    }
  }
  let phase = null;
  let slug = null;
  for (const raw of argsList) {
    const m = /\.specs\/([a-z0-9._-]+)\/(requirements|design|tasks|delta)\.md/i.exec(raw);
    if (m) {
      slug = m[1];
      const file = m[2].toLowerCase();
      phase = file === 'delta' ? 'requirements' : file;
    }
  }
  return { phase, slug };
}

function advancePhase(curPhase) {
  const idx = PHASE_ORDER.indexOf(curPhase);
  if (idx < 0) return 'design';
  return PHASE_ORDER[Math.min(idx + 1, PHASE_ORDER.length - 1)];
}

function isModelToken(tok) {
  return Boolean(tok && (tok.startsWith('@') || /^model=\S+/i.test(tok) || /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(tok)));
}

function parseSpecCommand(cleanedText) {
  const m = SPEC_CMD_RX.exec(cleanedText);
  if (!m) return null;
  const cmdName = m[1].toLowerCase(); // 'spec' | 'spec-plan' | 'spec-orch'
  let rest = (m[2] || '').trim();
  const tokens = rest ? rest.split(/\s+/) : [];
  let tokenIdx = 0;

  // Skip optional inline orchestrator model token after /spec-orch
  if (cmdName === 'spec-orch' && tokens.length && isModelToken(tokens[0])) {
    tokenIdx++;
  }

  const first = (tokens[tokenIdx] || '').toLowerCase();
  if (SUBCOMMANDS.has(first)) {
    const sub = first === 'apply' ? 'implement' : (first === 'audit' ? 'verify' : first);
    const slug = sub === 'delta' && tokens[tokenIdx + 1] ? tokens[tokenIdx + 1].replace(/[^a-z0-9._-]/gi, '') : null;
    return { cmdName, sub, slug };
  }
  return { cmdName, sub: 'start', slug: null };
}

function detectSpecSession(body, cfg) {
  const inactive = { active: false, mode: null, phase: null, delta: false, slug: null, lastCommand: null };
  if (cfg && cfg.specModeEnabled === false) return inactive;

  const items = getItems(body);
  if (!items.length) return inactive;

  // Never activate top-level spec mode on delegated [[ORCH ...]] sub-agent workers
  let userSeen = 0;
  for (let i = 0; i < items.length && userSeen < 3; i++) {
    const it = items[i];
    if (!it || it.role !== 'user' || it.type === 'function_call' || it.type === 'function_call_output') continue;
    userSeen++;
    const cleaned = stripIdeContext(extractUserText(it.content));
    if (SUBAGENT_MARKER_RX.test(cleaned)) return inactive;
  }

  let active = false;
  let mode = null;
  let phase = 'requirements';
  let delta = false;
  let slug = null;
  let lastCommand = null;

  for (const it of items) {
    if (!it || typeof it !== 'object') continue;

    const planState = parseSetPlanState(it);
    if (planState && active && (mode === 'spec-plan' || mode === 'spec-orch')) {
      if (planState === 'COMPLETED') {
        active = false;
        mode = null;
        phase = null;
        delta = false;
        slug = null;
        lastCommand = 'completed';
        continue;
      }
      if (planState === 'EXECUTING') phase = 'implement';
    }

    if (active) {
      const written = inspectWrittenSpecPhase(it);
      if (written.slug) slug = written.slug;
      if (written.phase && PHASE_ORDER.indexOf(written.phase) > PHASE_ORDER.indexOf(phase) && phase !== 'implement' && phase !== 'verify') {
        phase = written.phase;
      }
    }

    if (it.role !== 'user' || it.type === 'function_call' || it.type === 'function_call_output') continue;
    const cleaned = stripIdeContext(extractUserText(it.content));
    if (!cleaned) continue;

    if (active && mode === 'spec-orch' && ORCH_OFF_RX.test(cleaned)) {
      active = false;
      mode = null;
      phase = null;
      delta = false;
      slug = null;
      lastCommand = 'orch-off';
      continue;
    }

    if (active && (mode === 'spec-plan' || mode === 'spec-orch') && PROCEED_RX.test(cleaned)) {
      phase = 'implement';
      lastCommand = 'proceed';
      continue;
    }

    const parsed = parseSpecCommand(cleaned);
    if (!parsed) continue;

    if (parsed.sub === 'off') {
      active = false;
      mode = null;
      phase = null;
      delta = false;
      slug = null;
      lastCommand = 'off';
      continue;
    }

    if (parsed.sub === 'start' || parsed.sub === 'delta') {
      active = true;
      mode = parsed.cmdName;
      phase = 'requirements';
      delta = parsed.sub === 'delta';
      slug = parsed.slug || null;
      lastCommand = parsed.sub;
      continue;
    }

    // In-session subcommands (/spec clarify|next|implement|verify|status) keep existing mode when active
    if (!active) {
      active = true;
      mode = parsed.cmdName;
      phase = 'requirements';
    } else if (parsed.cmdName !== 'spec') {
      mode = parsed.cmdName;
    }
    lastCommand = parsed.sub;
    if (parsed.sub === 'next') phase = advancePhase(phase);
    else if (parsed.sub === 'implement') phase = 'implement';
    else if (parsed.sub === 'verify') phase = 'verify';
  }

  if (!active) return inactive;
  return { active: true, mode, phase, delta, slug, lastCommand };
}

function buildSpecContextTag(state) {
  const preImpl = state.phase === 'requirements' || state.phase === 'design' || state.phase === 'tasks';
  const writeScope = preImpl
    ? (state.mode === 'spec' ? '.specs_only' : '.specs_and_plan_artifacts_only')
    : (state.phase === 'verify' ? 'read_only_audit' : 'full_project');
  const planState = state.mode === 'spec' ? 'disabled' : 'enabled';
  const orch = state.mode === 'spec-orch' ? 'enabled' : 'disabled';
  const attrs = [
    `mode="${state.mode}"`,
    `phase="${state.phase}"`,
    `write_scope="${writeScope}"`,
    `plan_state="${planState}"`,
    `orch="${orch}"`,
  ];
  if (state.delta) attrs.push('delta="true"');
  if (state.slug) attrs.push(`slug="${state.slug}"`);
  return `<spec-context ${attrs.join(' ')} />`;
}

function injectSpecContext(body, state) {
  if (!body || typeof body !== 'object' || !state || !state.active) return false;
  const tag = buildSpecContextTag(state);

  if (typeof body.input === 'string') {
    if (body.input.includes('<spec-context')) return false;
    body.input = `${body.input}\n\n${tag}`;
    return true;
  }

  const list = Array.isArray(body.input) ? body.input : (Array.isArray(body.messages) ? body.messages : null);
  if (!list || !list.length) return false;

  let lastUser = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const it = list[i];
    if (it && it.role === 'user' && it.type !== 'function_call' && it.type !== 'function_call_output') {
      lastUser = it;
      break;
    }
  }
  if (!lastUser) return false;

  if (typeof lastUser.content === 'string') {
    if (lastUser.content.includes('<spec-context')) return false;
    lastUser.content = `${lastUser.content}\n\n${tag}`;
    return true;
  }

  if (Array.isArray(lastUser.content)) {
    for (const part of lastUser.content) {
      if (part && typeof part.text === 'string' && part.text.includes('<spec-context')) return false;
    }
    for (let j = lastUser.content.length - 1; j >= 0; j--) {
      const part = lastUser.content[j];
      if (part && (part.type === 'input_text' || part.type === 'text') && typeof part.text === 'string') {
        part.text = `${part.text}\n\n${tag}`;
        return true;
      }
    }
    const textType = Array.isArray(body.input) ? 'input_text' : 'text';
    lastUser.content.push({ type: textType, text: `\n\n${tag}` });
    return true;
  }

  return false;
}

module.exports = {
  SUBAGENT_MARKER_RX,
  stripIdeContext,
  CONFLICTING_SPEC_SKILLS,
  PHASE_ORDER,
  detectSpecSession,
  buildSpecContextTag,
  injectSpecContext,
};
