'use strict';
/*
 * 9Router Extra Proxies — single entry.
 * Starts all layers in one process:
 *   orchestration_layer :20131 -> :20130 (role routing, roster injection, /orch dashboard)
 *   context_layer       :20130 -> :20133 (shaping, gating, budget)
 *   guardrail_layer     :20133 -> :20129 (secret vault, tool-call firewall, audit)
 *   connection_layer    :20129 -> :20128 (forced model rewrite, retries, fallback, dedup, logging)
 * Kept as 9router-proxy.js so com.local.9routerproxy.plist works unchanged.
 * GUARDRAIL_ENABLED=false skips guardrail_layer and points context_layer straight at :20129.
 */
require('./connection_layer/server').start();
if (!/^(0|false|no|off)$/i.test(process.env.GUARDRAIL_ENABLED || '')) require('./guardrail_layer/server').start();
require('./context_layer/server').start();
require('./orchestration_layer/server').start();
