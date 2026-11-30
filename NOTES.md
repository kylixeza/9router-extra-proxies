# 9Router Extra Proxies — Responses compaction (context layer)

## Baseline (T0.1)
- Fixture: `context_layer/fixtures/responses-sample.json` = `proxy_logs` id `471adbe419`
  (`POST /v1/responses`, `muse/muse-spark-1.3`, `stream=true`, `n_input=199`, `n_tools=63`).
- Before change: `shapeRequest` left `body.input` byte-identical (F1 confirmed),
  `estTokens=148994`, `rawTokens=153031`.
- After hook: `estTokens=118212` (raw 153031), `input` 549177→261203 chars,
  `offloaded=5`, `imagesRemoved=1`, `bytesSaved=110793`. Order + `call_id`s intact,
  `function_call` untouched, tail protected.
- Prompt-cache note: prefix stability holds for suffix appends (T4.4). Shrink/reorder
  of history = at most one cache miss.

## Env
- `CTX_PORT` (default `20130`), `CTX_TARGET` (default `http://127.0.0.1:20129`),
  `CTX_RESPONSES` = `on` | `dry` | `off` (default `on`).
- Alerts for Responses stay OFF: `alertOnResponses=false` until T1.1–T1.3 live-verified.

## Whitelist (TRIM)
Edit `TRIM_TOOLS` / `FIGMA_TRIM_SUFFIX` at top of `context_layer/responses_compact.js`.
Default-deny: unknown tool = PROTECT. Shell = quote-aware split, allowlist per
segment; `git status|diff|log|show` only after later successful `git commit`.

## Rollback
- Fast: restart context layer with `CTX_RESPONSES=off`.
- Full: revert hook in `context_layer/gating.js`, delete `context_layer/responses_compact.js`.
- Connection layer (`9router-proxy.js`) untouched.

## Rollout log
- T5.1 dry-run: run `CTX_RESPONSES=dry`, watch `[context][responses][dry]` + `/context-stats`
  (`responsesDryRunWouldCompact`, `responsesCompactErrors` must stay 0).
- T5.2 spill read: `on`, ask agent to `read_file` the spill path from a
  `…[context-proxy: …]` note. If unreadable, stop — lossless premise fails.
- T5.3 canary: ≥3 long sessions, no new 4xx on `function_call_output`/`call_id`,
  `responsesCompacted` up, `responsesCompactErrors=0`,
  `cached_tokens/input_tokens` ≥ 0.9 after first turn.

# kiro-cli via 9router (kiro_layer)
- Run `kiro_layer/kiro-9r [args]` instead of `kiro-cli` (default `chat`). Stop helper: `kiro-9r --stop`.
- kiro-cli >= 2.37 sends model calls as OpenAI Responses (`POST runtime.us-east-1.kiro.dev/v1/responses`).
  9router's built-in Kiro MITM only handles the legacy `/generateAssistantResponse`, so it passes these through.
- `kiro_layer/route_responses.py` (mitmproxy addon, :8080) rewrites only that call to `:20130/v1/responses`
  (-> context layer -> connection layer -> 9router). Auth/profile/model-list/MCP/telemetry stay on real Kiro.
- Model: `~/.9router/mitm/aliases.json` `kiro.<model>` (auto -> kr/auto); override with `KIRO_ROUTE_MODEL`.
  API key: first active key in 9router DB; override with `KIRO_ROUTER_API_KEY`.
- Trust: client uses mitmproxy CA (`~/.mitmproxy`); helper trusts public CAs + 9router root CA upstream
  (`/etc/hosts` sends kiro hosts to 9router's MITM on 127.0.0.1:443).
- Not routed: title/summary calls (`GenerateAssistantResponse`, binary eventstream) still go to Kiro.

# Planning instructions (instructions.active, 2026-11-03)
- Edited only the `active` row (25879 -> 30438 chars); `template` untouched (next `#9r-sync` + "generate" would overwrite these edits).
- Added: `### Parallel Sub-agent Execution` (task IDs, `Depends on:`, waves), all 4 plan artifacts created at plan time
  (`implementation_plan`, `task`, `parallel_execution`, Phase-1 `walkthrough`), `### Project Copy` (cp cache ->
  `<project>/.artifacts/<YYYY-MM-DD>-<title>/` at checkpoints) + `Copy exception` in the shell-edit guardrail.
- Scratch/backup: `~/Library/Caches/Google/AndroidStudio2026.2.1/projects/9router-proxy.5d78c4ad/.artifacts/cf921962-e13d-40a7-8fe2-ee86a0d5b6c7/scratch/`
  (`instructions-active-backup-2026-11-03.md`, `draft.md`, `check.js`, `save.js`).
- Rollback: in that dir, `node save.js instructions-active-backup-2026-11-03.md` (POSTs to :20130/api/instructions, verifies round-trip).

# Orchestration layer (orchestration_layer, 2026-11-07)
- Pipeline: `IDE -> orchestration_layer :20131 -> context_layer :20130 -> connection_layer :20129 -> 9router :20128`.
- Started inside `9router-proxy.js` (same LaunchAgent `com.local.9routerproxy.plist`) or standalone via `node orchestration_layer/server.js`.
- Dashboard & Admin API: `http://127.0.0.1:20131/orch` (`/orch/api/*`, `/orch/roster`).
- Storage: PostgreSQL `9router_proxy` tables `orch_models`, `orch_settings`, `orch_calls` (`storage_layer/schema.sql`) with warm in-memory cache for sub-ms routing and `setImmediate` async call logging.
- Forced model rewrite: `orchestration_layer` sets `x-orch-model` (+ `x-orch-model-context` for context budget) and writes `body.model` in `body` mode; `connection_layer` enforces `body.model = x-orch-model`, strips `x-orch-*` before 9router, and returns `x-orch-applied-model` + `x-orch-rewritten-by` for mismatch verification.
- Env: `ORCH_PORT` (`20131`), `ORCH_UPSTREAM` (`http://127.0.0.1:20130`), `ORCH_9ROUTER_URL` (`http://127.0.0.1:20128`), `ORCH_9ROUTER_API_KEY` (auto-resolved from `~/.9router/db/data.sqlite` if unset).
- Tests: `npm test` (`db-sync.test.js`, `admin-api.test.js`, `pipeline.test.js`).
- Fast rollback: toggle `enabled = false` in `/orch` (Orchestrator tab) or point IDE back to `:20130`.

# Spec-Driven Development modes (`/spec`, `/spec-plan`, `/spec-orch`, 2026-11-29)
- 3 entry modes targeting living specs under `<project>/.specs/<slug>/` (`requirements.md`, `design.md`, `tasks.md`, optional `delta.md`):
  - `/spec <feature>`: standalone SDD (no `set_plan_state`, no `.artifacts/` plan files, `ask_user` gates).
  - `/spec-plan <feature>`: SDD + Planning workflow (`.specs/<slug>/` + 4 cache plan artifacts + `set_plan_state` + Project Copy).
  - `/spec-orch [@model] <feature>`: SDD + Planning + `orchestration_layer` routing (`<orch-roster>`, `[[ORCH ...]]` workers/fixers).
- Context layer (`context_layer/spec_mode.js`): detects active mode/phase across Responses/Chat, suppresses conflicting skills (`to-spec`, `implement-spec`, `loop-me`), appends cache-safe `<spec-context ... />` on latest user turn only, emits `x-spec-mode` / `x-spec-phase` headers. Env: `SPEC_MODE_ENABLED` (`true`), `SPEC_SUPPRESS_CONFLICT_SKILLS` (`true`).
- Orchestration layer (`orchestration_layer/detector.js`): triggers `ORCH` on `/spec-orch` (`spec_orch_command` setting) and closes on `/spec off` (alongside `/orch-off` and `set_plan_state(COMPLETED)`). `/spec` and `/spec-plan` remain passthrough.
- Instructions sync: canonical SDD protocol in `storage_layer/spec_instructions.md`, synced idempotently to `instructions.active` via `node storage_layer/sync_spec_instructions.js --apply` (auto-saves backup under `storage_layer/.backups/`).
- Rollback: `node storage_layer/sync_spec_instructions.js --rollback <backupPath>` (and/or set `SPEC_MODE_ENABLED=false`).
- Upgrade path: if hard SSE tool-call write blocking or a dedicated Spec UI is ever needed, promote to standalone `spec_layer` (`:20132`) reusing the same `.specs/<slug>/` layout and EARS IDs.

# Doom-loop breaker (`context_layer/loop_guard.js`, 2026-11-30)
- Runs in `context_layer` on the raw request, before `shapeRequest` (dedup/offload would hide repeated outputs). Only tool activity after the last real user message counts.
- Patterns (trailing run, env-tunable): same call + same result (`repeat`, nudge 3 / pause 5), same call failing (`errorRepeat`, 3 / 5), A/B alternation with unchanged results (`pingpong`, 3 / 4 cycles), consecutive tool errors (`errorSpiral`, 4 / 8). Args hashed with sorted keys; ISO timestamps and `123ms`-style durations ignored in results. Errors come only from structured signals (non-zero `exitCode`, `status:"error"`, a real top-level `error`, `Error:` prefix, `is_error`).
- Nudge: appends a `<loop-guard ...>` block to the last tool output of the outgoing request only (prefix cache untouched, nothing rewritten). Header `x-context-loop-guard: type=..;count=..;action=nudge`.
- Pause: top-level chats on macOS get a dialog (Continue / Disable for this chat / Stop). Timeout, `[[ORCH ...]]` sub-agents, non-macOS, or `LOOP_GUARD_DIALOG=false` get a chat reply tagged `[9router-loop-guard]`; reply `continue`, `continue-noloop`, or `stop` (`resume` after stop). Commands only count right after that reply.
- `sendSyntheticAssistantReply` now speaks the Responses API (`/v1/responses` SSE + JSON), which also fixes the 150k-token pause in Android Studio.
- Visibility: `/context-stats` → `loopGuard`, `GET /api/loop-guard`, "Loop guard" card on `:20130/dashboard`, `[loop-guard]` console lines. In-memory only.
- False-positive check: `node context_layer/test/loop-guard.replay.js` (replays `logs/*.json`; 0 detections on 2026-11-29 traffic).
- Rollback: `LOOP_GUARD_ENABLED=false` (or `LOOP_GUARD_DIALOG=false` to keep chat-only pauses).
