'use strict';
const crypto = require('crypto');
const state = require('./state');

const CLAUDE_MODEL_RX = /claude|sonnet|opus|haiku/i;
const OPENAI_CACHE_PATH_RX = /(?:^|\/)(?:responses|chat\/completions)$/;
// ponytail: in-memory 500-conv LRU; move to Redis/PG when multi-instance proxy needed.
const CONV_CACHE_MAX = 500;
const RECENT_ALERTS_MAX = 20;

function derivePromptCacheKey(convId, model) {
  return 'pck_' + crypto.createHash('sha1').update(`${convId}:${model}`).digest('hex').slice(0, 24);
}

function applyPromptCacheKey(bodyObj, path, convId, finalModel, cfg, opts = {}) {
  if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
    return { injected: false, key: null };
  }
  const o = opts || {};
  if (!OPENAI_CACHE_PATH_RX.test(path || '') || !cfg || !cfg.promptCacheKeyEnabled || !convId || !finalModel) {
    return { injected: false, key: bodyObj.prompt_cache_key || null };
  }
  if (o.clientProvidedKey) {
    return { injected: false, key: bodyObj.prompt_cache_key || null };
  }
  if (CLAUDE_MODEL_RX.test(String(finalModel))) {
    if (!o.clientProvidedKey && o.proxyInjectedKey) {
      delete bodyObj.prompt_cache_key;
    }
    return { injected: false, key: null };
  }
  if (bodyObj.prompt_cache_key && !o.proxyInjectedKey) {
    return { injected: false, key: bodyObj.prompt_cache_key };
  }
  const key = derivePromptCacheKey(convId, finalModel);
  bodyObj.prompt_cache_key = key;
  return { injected: true, key };
}

function stripCacheControlDeep(val) {
  if (!val || typeof val !== 'object') return 0;
  let removed = 0;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      removed += stripCacheControlDeep(val[i]);
    }
    return removed;
  }
  if (Object.prototype.hasOwnProperty.call(val, 'cache_control')) {
    delete val.cache_control;
    removed++;
  }
  for (const k of Object.keys(val)) {
    removed += stripCacheControlDeep(val[k]);
  }
  return removed;
}

function stripIncompatibleCacheControl(bodyObj, finalModel, path) {
  if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) return 0;
  if (/\/messages$/.test(path || '') || CLAUDE_MODEL_RX.test(String(finalModel || ''))) return 0;
  let removed = 0;
  for (const field of ['tools', 'system', 'messages', 'input']) {
    if (bodyObj[field] !== undefined) removed += stripCacheControlDeep(bodyObj[field]);
  }
  return removed;
}

function trackCacheHealth(convId, finalModel, prefixHash, usage, cfg, targetState = state) {
  const st = targetState || state;
  if (!st.stats) st.stats = {};
  if (!st.stats.promptCache) {
    st.stats.promptCache = {
      requestsWithUsage: 0,
      promptTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      alerts: 0,
      prefixChanges: 0,
      modelSwitches: 0,
      hitRateDrops: 0,
      recentAlerts: [],
    };
  }
  if (!st.convCacheState) st.convCacheState = new Map();
  const pc = st.stats.promptCache;

  const prompt = (usage && usage.prompt > 0) ? usage.prompt : 0;
  const cached = (usage && usage.cached > 0) ? usage.cached : 0;
  const cacheCreation = (usage && usage.cacheCreation > 0) ? usage.cacheCreation : 0;
  const hitRate = prompt > 0 ? cached / prompt : null;

  if (usage && (usage.prompt > 0 || usage.cached > 0 || usage.cacheCreation > 0)) {
    pc.requestsWithUsage++;
    pc.promptTokens += Math.max(0, usage.prompt || 0);
    pc.cachedTokens += Math.max(0, usage.cached || 0);
    pc.cacheCreationTokens += Math.max(0, usage.cacheCreation || 0);
  }

  if (!convId) return { alert: null, hitRate };

  const map = st.convCacheState;
  let entry = map.get(convId);
  if (entry) {
    map.delete(convId);
    map.set(convId, entry);
  } else {
    entry = { lastPrefixHash: null, lastModel: null, turns: 0, warmHits: 0, lastHitRate: null };
    map.set(convId, entry);
    while (map.size > CONV_CACHE_MAX) {
      map.delete(map.keys().next().value);
    }
  }

  entry.turns++;

  const minRate = cfg && Number.isFinite(cfg.cacheAlertMinRate) ? cfg.cacheAlertMinRate : 0.3;
  const minTokens = cfg && Number.isFinite(cfg.cacheAlertMinTokens) ? cfg.cacheAlertMinTokens : 2048;

  let alert = null;
  if (entry.turns >= 2) {
    const prefixChanged = Boolean(prefixHash && entry.lastPrefixHash && prefixHash !== entry.lastPrefixHash);
    const modelSwitched = Boolean(finalModel && entry.lastModel && finalModel !== entry.lastModel);
    const hitRateDrop = Boolean(entry.warmHits >= 1 && hitRate !== null && prompt >= minTokens && hitRate < minRate);
    if (prefixChanged) {
      alert = 'prefix_changed';
      pc.prefixChanges++;
    } else if (modelSwitched) {
      alert = 'model_switched';
      pc.modelSwitches++;
    } else if (hitRateDrop) {
      alert = 'hit_rate_drop';
      pc.hitRateDrops++;
    }
  }

  if (hitRate !== null && hitRate >= minRate && prompt >= minTokens) {
    entry.warmHits++;
  }
  if (prefixHash) entry.lastPrefixHash = prefixHash;
  if (finalModel) entry.lastModel = finalModel;
  if (hitRate !== null) entry.lastHitRate = hitRate;

  if (alert) {
    pc.alerts++;
    pc.recentAlerts.push({
      at: new Date().toISOString(),
      convId,
      model: finalModel || null,
      alert,
      hitRate: hitRate !== null ? Number(hitRate.toFixed(3)) : null,
      promptTokens: prompt,
      cachedTokens: cached,
      prefixHash: prefixHash || null,
    });
    if (pc.recentAlerts.length > RECENT_ALERTS_MAX) {
      pc.recentAlerts.splice(0, pc.recentAlerts.length - RECENT_ALERTS_MAX);
    }
    console.warn(`[cache-alert] conv=${convId} model=${finalModel || '-'} reason=${alert} hitRate=${hitRate !== null ? Math.round(hitRate * 100) + '%' : '-'} cached=${cached}/${prompt} prefix=${prefixHash || '-'}`);
  }

  return { alert, hitRate };
}

module.exports = { derivePromptCacheKey, applyPromptCacheKey, stripIncompatibleCacheControl, trackCacheHealth };
