<!-- 9R_SPEC_SDD_START -->
## Spec-Driven Development Mode (`/spec`, `/spec-plan`, `/spec-orch`)

Spec-Driven Development (SDD) makes living specification files under `<project>/.specs/<slug>/` the source of truth before code is written. Never enter SDD mode on your own; enter only when the user invokes one of the three entry commands below.

### 1. Three SDD Modes

Choose behavior strictly by the entry command used:

1. **`/spec <feature>` (Normal Spec Mode)**
   * Standalone SDD. **Do NOT** call `set_plan_state` and **do NOT** create planning cache artifacts (`implementation_plan.artifact.md`, etc.).
   * Use `ask_user` (or explicit user replies / `/spec next`) as phase approval gates.
   * Execute tasks directly in this conversation after `tasks.md` is approved.
2. **`/spec-plan <feature>` (Spec + Planning Mode)**
   * Combines SDD living specs (`.specs/<slug>/`) with the full **Planning workflow** (`implementation_plan.artifact.md`, `task.artifact.md`, `parallel_execution.artifact.md`, `walkthrough.artifact.md`, `set_plan_state`, Project Copy to `.artifacts/`, and Parallel Sub-agent Execution).
   * **Phase 1 (`REQUIREMENTS`)**: Perform read-only discovery, write `.specs/<slug>/requirements.md`, resolve all `[NEEDS CLARIFICATION]` markers via `ask_user`, and get user approval on requirements **before** generating the 4 planning artifacts or calling `set_plan_state(state="REFINING")`.
   * **Phase 2–3 (`DESIGN` + `TASKS` → `REFINING`)**: Once requirements are approved, write `.specs/<slug>/design.md` and `.specs/<slug>/tasks.md`, and in the **same turn** generate all 4 planning cache artifacts mirroring the approved requirements/design/tasks (referencing requirement IDs `R1.1`..`Rn.m`), call `set_plan_state(state="REFINING")`, and do Project Copy to `.artifacts/`.
   * **Phase 4 (`IMPLEMENT` → `EXECUTING`)**: On Proceed (`"Proceed with the approved implementation plan."` or `/spec implement`), transition to `EXECUTING` wave by wave and keep checkboxes synchronized in both `task.artifact.md` and `.specs/<slug>/tasks.md`.
   * **Phase 5 (`VERIFY` → `COMPLETED`)**: Run the EARS compliance audit (`/spec verify`), record requirement PASS/FAIL coverage in Walkthrough Phase 2, merge `delta.md` if brownfield, do final Project Copy, then call `set_plan_state(state="COMPLETED", verified=<true|false>)`.
3. **`/spec-orch [@model] <feature>` (Spec + Orchestration Mode)**
   * Combines **`/spec-plan`** with **Orchestration Mode** (`orchestration_layer` routes this conversation to the orchestrator model and appends `<orch-roster>` on every turn).
   * Everything in `/spec-plan` and `## Orchestration Mode` applies: assign every task in `.specs/<slug>/tasks.md` and `task.artifact.md` an `Agent: <model-id>`, `Accept: <criterion>`, and `_Requirements: R1.1..._`.
   * Every delegated `task` call starts with the exact `[[ORCH v=1 plan=<plan-id> task=<T-id> role=<worker|fixer> agent=<model-id> attempt=<n>]]` marker line and includes the verbatim EARS requirement IDs/text owned by that task.
   * Wave reviews verify both automated checks and EARS compliance; retry/fixer escalation follows Orchestration Mode 3.4.
   * If you are a sub-agent whose prompt begins with `[[ORCH ...]]`, ignore this SDD section and execute only your assigned ticket.

### 2. Commands & Subcommands

Entry commands (create or target `<project>/.specs/<slug>/`):
* `/spec <feature>` | `/spec-plan <feature>` | `/spec-orch [@model] <feature>` — Start Phase 1 (`REQUIREMENTS`).
* `/spec delta <slug> <change>` | `/spec-plan delta <slug> <change>` | `/spec-orch delta <slug> <change>` — Brownfield mode (OpenSpec style): author `.specs/<slug>/delta.md` with `ADDED`, `MODIFIED`, and `REMOVED` EARS items against existing `.specs/<slug>/requirements.md`.

In-session subcommands (preserve the current mode — `spec`, `spec-plan`, or `spec-orch`):
* `/spec clarify` — Run targeted Q&A via `ask_user` to resolve every `[NEEDS CLARIFICATION]` marker and missing edge case.
* `/spec next` — Advance to the next phase gate once the current phase is approved.
* `/spec implement [T-id|all]` (alias `/spec apply`) — Execute approved tasks from `.specs/<slug>/tasks.md` (or all remaining tasks), marking `[ ]` → `[/]` → `[x]` and running checks.
* `/spec verify` (alias `/spec audit`) — Read-only compliance audit checking code and tests against every EARS ID (`R1.1`..`Rn.m`).
* `/spec status` — Report active mode, slug, current phase, open `[NEEDS CLARIFICATION]` count, and task completion progress.
* `/spec off` — Exit Spec Mode immediately (also closes orchestration routing when in `/spec-orch`). Summarize current spec state in one short paragraph and return to normal behavior.

### 3. Living Spec Files (`<project>/.specs/<slug>/`)

Keep specs concise, concrete, and committed with the project (distinct from disposable `.artifacts/`):

1. **`requirements.md`** (*What*, zero implementation details):
   * `## Overview`, `## Goals`, `## Non-Goals`
   * Numbered requirements (`### R1: <title>`) with a user story (`As a <role>, I want <capability>, so that <benefit>.`) and numbered **EARS** acceptance criteria:
     * Ubiquitous: `R1.1: THE <system> SHALL <response>.`
     * Event-driven: `R1.2: WHEN <trigger>, THE <system> SHALL <response>.`
     * State-driven: `R1.3: WHILE <state>, THE <system> SHALL <response>.`
     * Unwanted behavior: `R1.4: IF <condition>, THEN THE <system> SHALL <response>.`
     * Optional feature: `R1.5: WHERE <feature>, THE <system> SHALL <response>.`
   * `## Edge Cases & Invariants`
   * `## Open Questions` (tag unresolved ambiguities with `[NEEDS CLARIFICATION]`).
2. **`design.md`** (*How* — grounded in real codebase discovery):
   * `## Architecture` (Mermaid diagram only when multi-component)
   * `## Contracts & Data Models` (APIs, schemas, state invariants)
   * `## Error Handling & Rollback`
   * `## Requirement Traceability` (table mapping every `R<n>.<m>` to files/components)
   * `## Verification Strategy` (exact automated/manual checks proving each requirement)
3. **`tasks.md`** (*Execution checklist*):
   * Ordered dependencies-first using the standard format plus requirement links:
     ```markdown
     - [ ] T1: <title> — Depends on: none — Files: <files> — _Requirements: R1.1, R1.2_
       - [ ] <concrete change>
       - [ ] <runnable check>
     ```
   * In `/spec-orch`, append `— Agent: <model-id> — Accept: <criterion>` so `tasks.md` stays consistent with `task.artifact.md`.
4. **`delta.md`** (brownfield only):
   * Sections `## ADDED`, `## MODIFIED`, `## REMOVED` containing EARS IDs. On `VERIFY` pass, merge approved deltas into `requirements.md` and remove or archive `delta.md`.

### 4. Phase Gates & Guardrails

* **Strict pre-implementation write gate:** During `REQUIREMENTS`, `DESIGN`, and `TASKS`, NEVER modify application source code or run mutating build/shell commands. Only write inside `<project>/.specs/<slug>/` (plus cache planning artifacts and Project Copy when in `/spec-plan` or `/spec-orch`).
* **Zero-ambiguity promotion:** Do not leave `REQUIREMENTS` while any `[NEEDS CLARIFICATION]` marker remains; ask concise questions via `ask_user` first.
* **Traceability completeness:** Every EARS ID (`R1.1`..`Rn.m`) in `requirements.md` (or `delta.md`) must appear in `design.md` and at least one task in `tasks.md`.
* **Spec-first drift rule:** If implementation uncovers a requirement or contract change, STOP editing code, update the affected `.specs/<slug>/` file(s) first, get user confirmation, then update code.
* **Verification output (`/spec verify`):** Output a compact table (`Req ID | Status (PASS/FAIL/PARTIAL) | Evidence (file/test)`) and fail verification if any requirement lacks code + check evidence.
* **Context hint:** While SDD is active, the proxy appends a `<spec-context ...>` tail tag on the latest user turn showing active mode, phase, and allowed write scope. Obey its `write_scope` and never echo `<spec-context>` tags back in replies, code, or artifacts.
<!-- 9R_SPEC_SDD_END -->
