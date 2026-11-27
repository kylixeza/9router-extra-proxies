'use strict';

const state = {
  dedupCache: new Map(),
  inflight: new Map(),
  convCacheState: new Map(),
  modelsCache: null,
  modelsRefreshing: false,
  stats: {
    startedAt: new Date().toISOString(),
    requests: 0, byStatus: {}, dedupHits: 0, coalesced: 0, retries: 0, fallbacks: 0,
    upstreamErrors: 0, clientAborts: 0,
    models: {},
    promptCache: {
      requestsWithUsage: 0,
      promptTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      alerts: 0,
      prefixChanges: 0,
      modelSwitches: 0,
      hitRateDrops: 0,
      recentAlerts: [],
    },
  },
};

module.exports = state;
