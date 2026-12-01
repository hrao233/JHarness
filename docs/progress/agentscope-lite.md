# AgentScope Lite Progress

Updated: 2026-11-16

This page records the AgentScope Lite migration and its verification results.
The [JHarness maturity roadmap](../roadmap/jharness.md) tracks product
capabilities and delivery milestones beyond the migration.

## Current State

JHarness now builds and runs from local Java modules. It no longer resolves
AgentScope Core, Harness or model artifacts from Maven at runtime.

```text
apps/backend
  -> libs/agent-harness
  -> libs/model-openai
  -> libs/agent-core

libs/agent-harness -> libs/agent-core
libs/model-openai  -> libs/agent-core
```

The imported package names remain `io.agentscope.*` so persisted state, event
payloads and existing downstream imports stay compatible.

## Completed Phases

### Phase 0: Baseline and provenance

- Created the feature branch `feat/agentscope-lite-foundation`.
- Captured architecture, research, module-boundary and session decisions.
- Recorded the AgentScope source snapshot by version, file count, line count
  and SHA-256 aggregate digest in `docs/upstream/agentscope-provenance.md`.
- Preserved Apache 2.0 headers and recorded every intentional source exclusion.

### Phase 1: Repository foundation

- Moved product code into `apps/backend`, `apps/desktop` and `apps/ui`.
- Moved Windows packaging into `packaging/windows`.
- Added the root Maven aggregator, local dependency BOM and cross-process E2E
  test layout.
- Updated Electron, Vite, tests and packaging paths.

### Phase 2: Agent core

- Added `libs/agent-core` with the complete provider-independent AgentScope
  Core surface used by JHarness.
- Retained the ReAct loop, events, messages, tools, middleware, permissions,
  cancellation, state, sessions, skills, RAG and workspace contracts.
- Core depends on approved third-party libraries only and has no Harness,
  backend, desktop or UI dependency.

### Phase 3: Agent harness

- Added `libs/agent-harness` against the local Core module.
- Retained workspace, local and remote filesystem contracts, session logs,
  transcript recovery, context assembly, compaction, memory, skills, subagents,
  task repositories, gateway and channel abstractions.
- Preserved the existing workspace, memory and session file layouts.
- Kept cloud sandboxes, vendor channels and remote protocol implementations
  out of the default product dependency graph.

### Phase 4: Plugin host

- Added a deterministic, in-process capability host in
  `io.agentscope.harness.plugin`.
- Supported capability slots for model providers, tools, middleware, context
  sources, skill repositories, session stores, agent state stores, filesystems
  and gateway channels.
- Added manifest versioning, dependencies, settings schema, duplicate checks,
  dependency ordering and reverse-order shutdown.
- Added tests that exercise every capability slot, dependency ordering,
  capability declarations, duplicate single-select providers and settings
  schema preservation.
- Project-local executable plugins are not scanned or loaded automatically.
  Callers must provide an application-controlled, trusted classloader.

### Phase 5: Product cutover

- Pointed `apps/backend` at `local.jharness` modules.
- Removed all `io.agentscope:*` Maven runtime dependencies.
- Imported the OpenAI-compatible adapter and DeepSeek options only.
- Excluded Kimi, GLM and MiniMax implementations from the local model module.
- Kept Feishu, DingTalk, WeCom, Weixin, GitHub, GitLab, cloud storage, external
  sandbox and protocol adapters outside the default distribution.
- Preserved the desktop JSON-line protocol and user-visible JHarness behavior.

### Phase 6: Hardening

- Persisted approval requests and decisions in the project workspace.
- Marked approvals left pending after a backend crash as `INTERRUPTED`; restart
  never re-executes an uncertain side effect automatically.
- Added explicit `approvals` and `dismissApproval` protocol operations.
- Added an isolated executable-plugin process host with bounded JSON-line
  requests, stderr diagnostics, shutdown, and explicit working directories.
- Added an independent public-API consumer fixture under `tests/plugin-consumer`.
- Added API-surface drift assertions for capability names and manifest version.
- Added JAR, packaged-directory, and startup-time budget checks.
- Added a Windows verification workflow covering Maven, Node integration,
  packaging, and package budgets.
- Added a v1 session fixture covering the legacy event envelope and message
  payload shape.
- Fixed packaged Electron UI path resolution and added a hidden packaged-GUI
  smoke test that verifies rendered page content.

### Product milestone: durable task control plane

- Routed desktop `durable` conversations through `AgentSession` instead of
  transient streaming runs while preserving the existing approval modes.
- Persisted task identity, turn identity, pending approvals and interruption
  state in the session log; reopening the backend reconstructs the same task.
- Added same-session queueing for later submissions and steering for a running
  durable task without creating a second turn.
- Added cross-session task projection for the desktop task center and a narrow
  IPC surface for listing, steering, queueing, resuming and cancelling tasks.
- Allowed the Electron main process to track multiple active runs so queued work
  can start while another run or session remains active.
- Added end-to-end coverage for task-center projection, restart recovery,
  same-session queueing and steering context delivery.
- Added explicit reconciliation for uncertain tool outcomes. The task card
  collects one success/error decision per unresolved call, writes the result
  into the session projection, and resumes from the repaired state.
- Added immutable session branching from a selected message. A branch stores a
  clean `AgentState` baseline plus a source marker instead of copying open runs,
  so the new conversation can continue immediately.
- Added a context inspector over the latest `request/prepared` event, including
  model, message previews, tool names, `HARNESS_CONTEXT` items, compaction count,
  checkpoints and pending interactions.
- Added packaged-GUI smoke coverage for opening the context panel and loading its
  empty state.
- Added packaged task-recovery smoke: a bundled Java backend creates a durable
  task with a pending file approval, exits, and the packaged Electron app must
  render the same task with its approval action.
- Added Markdown and raw-event JSON export through a native save dialog. Export
  content is generated in Java with a 16 MiB safety bound and written only by the
  Electron main process.
- Added branch-source navigation and export controls to the context panel.
- Added a 1,200-message synthetic long-session test that measures context
  inspection plus Markdown/JSON export against a five-second local budget.
- Added a legacy v1 migration fixture that is loaded into the current journal,
  inspected, exported and branched. Added Chinese and English session-search
  expectations, including branch results.
- Replaced linear cross-session message scanning with a rebuildable SQLite FTS5
  projection. Latin words are lower-cased tokens; CJK runs use adjacent
  character bigrams so phrase-like Chinese recall works without a native
  tokenizer extension. Session head sequences skip unchanged reindexing.
- Added FTS tests for Chinese, English, filenames and a 5,000-message query
  budget. The append-only session journal remains the recovery source.
- Connected the existing process host to the desktop as an explicit external
  tool-plugin manager. Install, enable/disable, lazy start, tool invocation,
  diagnostics and uninstall are implemented without scanning project folders.
- Added a process-plugin integration test and an E2E conversation that installs a
  Node.js echo plugin, exposes it to the model, invokes it and verifies the tool
  result reaches the next model request.
- Added an optional Edge/Chrome DevTools Protocol plugin with status, tab listing,
  HTTP(S) navigation, visible-text extraction and Bing search. An E2E fixture
  validates its HTTP DevTools protocol against a local mock endpoint.
- Extended the browser plugin with CDP-backed selector click, form fill,
  selector wait, cache-bypassing reload and history back/forward. The E2E mock
  now handles the WebSocket handshake and masked command frames directly, so the
  plugin is tested without adding a WebSocket dependency.
- Added conflict-aware file checkpoints around normal and durable project writes.
  Each checkpoint stores bounded before/after snapshots and tool status. The
  desktop can inspect diffs and restore one file only when its current hash
  matches the post-write snapshot.
- Added checkpoint tests for edits, created-file deletion, paths outside the
  project, user edits after a checkpoint, durable task writes and packaged UI
  empty state.
- Added `TaskReportStore` and a desktop task-report view keyed by session/run.
  Reports merge the latest `todo_write` plan, shell receipts, delivered artifacts
  and file checkpoints.
- Shell results now carry structured `ToolExecutionDetails` and persisted command
  receipts with exit code, outcome, duration and bounded output. The same evidence
  path is used after suspending and resuming a durable command approval.
- Registered `deliver_artifact` against a project-rooted, sandboxed filesystem.
  Artifact bytes are stored under JHarness application data with plain-name,
  session ownership and 32 MiB bounds. The desktop can open a registered artifact.
- Extended E2E coverage for task plans, artifact delivery and opening metadata,
  command evidence, checkpoint/report correlation and durable command resume.
- Added whole-run file restore. Successful checkpoints are grouped by path, the
  earliest before snapshot and latest after hash form the restore contract, and
  every target is preflighted before the first mutation. Any later user edit
  blocks the complete change set.
- Persisted `RUNNING`, `RESTORED` and `ERROR` change-set audit records. A partial
  filesystem failure rolls applied files back to their post-run snapshots in
  reverse order. Checkpoint timestamps are monotonic so repeated writes to one
  path retain the correct order across restarts.
- Added unit and E2E coverage for repeated writes, created-file deletion,
  conflict-wide refusal and successful three-file restore.
- Added desktop-managed isolated Git worktrees. A current-HEAD checkout is
  created on a `jharness/*` branch under app data and registered as a separate
  project scope. Source dirty-file counts are shown but uncommitted changes are
  not copied.
- Worktree status tracks dirty files and commits ahead of the recorded base.
  Removal refuses dirty trees and unmerged commits unless the user explicitly
  forces cleanup. The manager sweeps failed creation, worktree admin entries and
  its own branch.
- Fixed the packaged Electron allowlist to include the new worktree manager and
  added packaged-GUI coverage for opening the isolation panel.
- Added isolated-worktree review and integration. Review shows bounded patch,
  diff stat and commit subjects; integration requires clean source and worktree
  checkouts, merges with `--no-commit --no-ff`, leaves staged changes for user
  inspection and aborts on conflict.
- Added a CLI second entry over the same backend protocol and workspace. It reads
  desktop settings, reuses or creates a project/session identity, streams text
  and tools, supports interactive approvals, NDJSON events and durable-suspend
  exit status.
- Added packaged CLI support through `jharness-cli.cmd` and Electron's
  `ELECTRON_RUN_AS_NODE` mode. The CLI test validates the same desktop session
  and workspace path, and packaged smoke verifies the launcher.
- Added versioned desktop-data backup, inspection and restore. Manifests include
  every file's size and SHA-256; restore refuses tampered backups, creates a
  safety snapshot of current data first and relaunches the application.
- Added a data-maintenance desktop panel with project/session/file/byte metrics,
  native backup selection, integrity preview and packaged GUI smoke coverage.
- Added the first M8 scheduler slice: persistent interval/one-shot definitions,
  independent run records, schedule claiming, manual runs, pause/resume, cancel
  and retry. Automation sessions use the normal durable task path.
- Added active-run deduplication and crash recovery of queued/running automation
  records. A pending definition is claimed before launch; suspended tasks remain
  available in the task center.
- Connected project-scoped automation tools (`automation_list`, `automation_create`,
  `automation_update`, `automation_delete`) to normal and durable conversations with
  approval cards, daily/weekday schedules, SQLite-locked cross-process synchronization,
  and full durable-session tool parity (`memory_*`, `session_*`, `web_fetch`/`web_search`).
- Enabled clicking HTTP(S) links in conversation messages to open directly in the
  built-in browser pane or detached browser window, verified in the packaged GUI smoke.
- Added `acceptance_write` and host-authorized shell-exit verification. Criteria
  begin as `PENDING`; only a user-selected command receipt from the same run can
  produce `PASSED`, `FAILED` or `UNKNOWN`. The report retains command identity,
  expected code, verifier ID, timestamp and reason.
- Verification refuses truncated output, unknown outcomes and mismatched
  exit/outcome evidence. Rewriting the criterion list preserves the status and ID
  of unchanged text instead of silently resetting a verified criterion.
- Added a second Task Report verification method for JSON Schema. The user
  selects a same-run command, supplies a schema and receives a persisted
  verdict for a single complete JSON value from a successful command. Durable
  resume records new criteria and command receipts under the same run ID.

## Lightweight Runtime

Dependencies that support optional capabilities are marked optional where the
runtime can operate without them:

- MCP SDK;
- OkHttp model transports;
- tree-sitter shell analysis;
- OpenTelemetry tracing;
- Jackson YAML configuration;
- Commons Compress sandbox archives.

SQLite remains a required Harness dependency because the default local session
storage uses it on the normal conversation path.

The shaded backend JAR contains only the local Core, Harness, OpenAI-compatible
model module, JHarness backend and required runtime dependencies.

## Verification

The final verification gate is:

```powershell
mvn -B -T1C clean verify
npm test
npm run build:ui
npm run package:win
```

The full release verification on 2026-11-16 produced these results:

- `mvn -B -T1C clean verify`: 5088 tests, 0 failures, 0 errors, 56 skipped;
- `npm test`: 9 tests, 0 failures;
- `npm run build:ui`: success;
- `npm run package:win`: success, including `PACKAGED_GUI_SMOKE_OK`;
- shaded backend JAR: 22,579,167 bytes (21.5 MiB).

The cross-process Node test launches the shaded backend JAR with the bundled
Java runtime and verifies model requests, tool permissions, streaming events,
workspace edits, memory, web approval, cancellation and session recovery.
It also verifies plan persistence, command receipts, artifact metadata and bytes,
checkpoint/report correlation, and command approval across a durable resume.

The packaged desktop smoke also configures a loopback mock model through the
settings dialog, opens a fixture project from the sidebar, and waits for the
first streamed chunk before the mock issues a file creation request. It checks
the preview and file absence before clicking approval, checks the written bytes
and final reply, then relaunches the app and reads the saved conversation. The
fixture preconfigures the project directory.

### Phase 3 desktop and backend acceptance (2026-11-29)

- Approved PowerShell development servers run under project-scoped process IDs. Readiness and port occupancy checks cover IPv4 and IPv6 loopback. The tool returns the reachable URL or the running process ID and log instructions when startup takes longer than requested.
- The desktop service panel receives lifecycle events, including natural exits and expiry. Users can inspect logs, open a ready service in the project browser and stop its process tree. Worktree removal requests project cleanup before deleting the directory. CLI approval prompts and suspended-task summaries include the command.
- The review panel reads staged and unstaged Git changes and generates a copyable commit message. Saved auxiliary profiles supply the model and credentials for review, memory, compaction and commit generation. Commit requests use a separate executor so approvals and log reads remain available.

The backend package command with `-Dtest=local.jharness.**` passed all 84 JHarness tests. The shaded JAR measured 10,045,258 bytes (9.58 MiB against a 24 MiB limit). `npm run build:ui` rebuilt the production bundle. `npm test` passed all 26 desktop, budget and E2E tests with zero skips. Browser E2E opened the URL reported by an IPv4 server after interactive approval and an IPv6-only server after durable resume, clicked the fixture page, read logs and verified port release. A separate Electron development-app smoke test selected a saved auxiliary profile, generated a message from staged and unstaged changes, and captured the copy action in a test clipboard sink.

### Phase 4 desktop and backend acceptance (2026-11-29)

- **Every permission mode is resumable.** `assist`, `ask`, `plan`, `full` and `create` chats now admit their turn into the session inbox exactly like `durable` did: the non-durable path accepts an `SessionInbox` command, installs a `SessionExecution` in the execution context, and runs through an interruptible `AgentRun`. `turn/start`, `inbox/started`, `run/end` and the terminal `turn/*` record are therefore written for every mode, while the interactive approval protocol (`approval` events plus the `approve` RPC) is unchanged.
- **Resuming keeps the original mode.** The user message records its permission in `jharnessPermission` metadata. `resumeTask`/`reconcileTask` resolve the mode from the request, then from the recorded turn, then fall back to `durable` for pre-phase-four sessions. Resumed turns rebuild the mode-specific gate: `full` auto-approves project writes (still checkpointed) while keeping commands gated, `assist` routes writes through `WriteReview`, `plan` denies writes, commands and plugins, and `create` re-registers the plugin installer.
- **Interrupted streaming replies survive.** `SessionViews.interruptedDrafts` rebuilds the tail `model/chunk` deltas (text and thinking) of the latest unfinished turn, skipping any model call that already produced `message/assistant` or `turn/output`. `history` returns that content as one assistant message flagged `interrupted: true`, and the desktop renders it with a "生成已中断，可在下方继续" notice.
- **Graceful shutdown releases the writer lease.** The desktop grants a 5s exit window instead of the old 1.8s kill. `Backend.closeResources` splits a 1.5s budget across `ConversationRuntime.shutdown` and `DurableConversation.close`, which interrupt live turns and wait for `SessionRecorder` to write its terminal record and `log.release(writer)`. `AgentSession.close(Duration)` accepts an explicit budget so its wait can never outlive the window.
- **Residual locks are visible, not silent.** `DurableConversation.taskList(log, locallyActive)` treats a lease owned by a turn as `running` only when this process actually holds it; after an abrupt kill the same head state is `interrupted` with `leaseSeconds`. `describeTask`/`describeTasks` pass the local-runtime answer, and the recovery card shows "检测到上次异常退出残留的会话锁，约 XX 秒后可继续" with a one-second countdown and a five-second refresh until the lock clears.
- **Built-in subagent roles.** `ProjectSubagents` replaces the read-only-only `ExplorationSubagents` and registers `explore` (20 steps, read-only tools, hidden `general-purpose` alias), `verifier` (25 steps: read-only tools, read-only background inspection, parent-gated `run_command`) and `worker` (30 steps: project read/write, parent-gated `run_command`). Every role receives the parent turn's `ApprovedOperation` instances, checkpoint store and report store, so a child can never widen its own authority; plan mode removes mutating tools from the allow list and denies them at the gate.
- **Parallel dispatch, single stop and cascade cancel.** `AgentSpawnTool` gained `setMaxConcurrentAgents`, an `ActiveSubagent` registry, `cancelSubagent`, `cancelAllSubagents` and `close`. Spawns run in parallel through the existing parallel tool executor with a project ceiling of four; `stop`/`cancelTask`/shutdown cascade to children and their command processes; the backend exposes `stopSubagent` and `subagents` RPCs.
- **Subagent event stream and desktop cards.** `ConversationEvents` maps child events to `subagent-start` (id, role, task, startedAt, parallelism), `subagent-step` (id, role, tool, step count) and `subagent-end` (id, role, `SUCCESS`/`ERROR`/`CANCELLED`, duration, step count, summary). The desktop renders `SubagentCard` with a role badge (探索/验证/实现子代理), the task target, live state, current tool and step, elapsed time, a "停止子代理" button while running, and a collapsible conclusion afterwards.

Verification for this phase: `mvn -pl apps/backend -am package -Dtest=local.jharness.**` ran 89 JHarness tests with zero failures (including the new `AssistModeRecoveryTest` and `ProjectSubagentsTest`); `mvn -pl libs/agent-core test -Dtest=*Session*` ran 69 tests including the new `SessionViewsInterruptedDraftTest`; `mvn -pl libs/agent-harness -am test -Dtest=*Subagent*,*AgentSpawnTool*,*AgentSession*` ran 174 tests with zero failures; `npm test` covers the new `phase4-ui` unit test and the new `tests/e2e/phase4.test.cjs` cross-process restart and subagent delegation scenarios.

The subsequent direction 3 work adds per-call desktop reconciliation, a task-center subagent view and a configurable global ceiling. Recent subagent records are retained in the current backend process and are cleared on restart.

### Phase 4 review fixes (2026-11-29)

- Workers and verifiers now use the parent session's live approval channel for operations that require a user decision, including in durable sessions and resumed `ask`, `assist` and `full` turns. `plan` rejects writes and commands. `full` automatically checkpoints and applies writes. `assist` sends writes to `WriteReview`, which can approve, deny or ask the user. `ask`, `durable` and `create` require user approval for writes. All modes that allow `run_command` require user approval for it. A denied write creates no checkpoint and leaves the file untouched. A denied command never starts.
- `main.jsx` now passes subagent start, step and end events to the exported `applySubagentEvent` reducer in `Conversation.jsx`. This removes the shadowed variable that caused a temporal dead zone `ReferenceError` and the unreachable second step handler.
- `taskSummary()` can read the persisted session log before the runtime session is initialized. A resumed `assist` turn constructs its write reviewer on demand with the original task text.
- Stopping one subagent terminates its running PowerShell process immediately and emits a `subagent-end` event with status `CANCELLED`, the child's ID, role and elapsed time. The desktop updates the matching card.
- A successful resume clears the old interrupted draft. When the resumed turn emits `done`, the desktop reloads history for that session and applies it only while the same session is selected and no newer turn is running.

Verification on Windows with `ELECTRON_RUN_AS_NODE` cleared before each command:

| Step | Command | Observed result |
| --- | --- | --- |
| 1 | `mvn -pl apps/backend -am package "-Dtest=local.jharness.**" "-Dsurefire.failIfNoSpecifiedTests=false"` | BUILD SUCCESS. All 93 tests passed, with 0 failures, errors or skips. The shaded backend JAR measured 10,085,894 bytes against the 24 MiB limit. |
| 2 | `mvn -pl libs/agent-harness -am test "-Dtest=*Subagent*,*AgentSpawnTool*,*AgentSession*" "-Dsurefire.failIfNoSpecifiedTests=false"` | BUILD SUCCESS. All 174 tests passed, with 0 failures, errors or skips. |
| 3 | `npm run build:ui` | Vite transformed 1,958 modules in 5.16 s. Its 503.07 kB minified JavaScript chunk triggered a size warning. The build exited successfully. |
| 4 | `npm test` | The first run passed 36 of 37 tests. The CLI runtime test timed out after printing its expected marker. It passed in isolation, then the unchanged full suite passed all 37 tests with 0 failures, cancellations or skips. |
| 5 | `npm run package:win` | The packaged application emitted `PACKAGED_DESKTOP_CONVERSATION_OK` and `PACKAGED_GUI_SMOKE_OK`. |
| 6 | `npm run verify:release` followed by `npm run check:budgets` | The version 0.1.0 manifest verified 314 files totaling 425,272,230 bytes at commit `1646242` with local changes. Both the size and startup budget tests passed, with 0 failures, cancellations or skips. |

## Follow-up Work

- M2 now includes uncertain tool-result reconciliation and packaged recovery of
  a pending approval task. An opt-in packaged-backend test kills an approved
  command after an observable effect, waits for the real lease, reconciles the
  original tool call, and proves there is no duplicate effect after another restart.
  The desktop now provides per-call choices and optional notes; the recovery projection also handles an already persisted tool result.
- M3 now exposes recent model context, message-level session branching, source
  navigation, Markdown/JSON export, a v1 migration sample and a rebuildable
  SQLite FTS5 recall index with CJK bigram tokens. A branch records its source
  and begins from a clean state baseline. The search index records the source
  sequence of the actual transcript snapshot and filters to visible sessions
  before ranking. On eight labeled Chinese, English, and mixed queries, literal
  phrase priority raised MRR@3 from 0.625 to 1.0; recall at three remained 1.0.
  Reopened v1 archive fixtures cover model-context compaction and nested forks
  from message IDs stored inside a baseline event. Broader recall evaluation and
  context/token usage metrics remain.
- M5 now has desktop integration for process-isolated tool plugins. Capability-
  level RPC, public SDK packaging, model/context/storage plugin slots and upgrade
  compatibility remain.
- M7 now has a CLI second entry for one-shot tasks and doctor diagnostics. The
  CLI can create a desktop-visible session and use interactive or JSON output.
  Desktop and CLI coordinate writes through the shared SQLite settings lock.
  Additional channel adapters remain.
- M8 now has local interval/one-shot automations with run history, pause,
  resume, manual execution, cancellation and retry. Event triggers, dependency
  graphs, backoff policy and background operation while the desktop is closed
  remain.
- M4 now has a reviewable project-work slice: task plans, command/test receipts,
  artifacts, file checkpoints, diffs, safe per-file restore and guarded
  whole-run restore, isolated Git worktrees and deterministic exit-code and
  JSON Schema verification, plus user-reviewed worktree integration.
  Automated commit authoring remains.
- M6 now configures the JDK 17 `jlink` compression flag and runs Node integration
  tests after building the bundled runtime. Packaging generates version notes and
  a SHA-256 inventory with source commit and workspace state; the smoke test
  checks all bundled files and CI is configured to retain the verified bundle.
  The clean runner exposed a nested Java source package excluded by the unanchored
  runtime ignore rule. The rule is now scoped to the bundled runtime directory.
  Version 0.2.0 adds an automated 0.1.0-format data upgrade scenario to the
  packaged-app tests. The Windows workflow runs it and both crash-recovery
  scenarios before uploading the bundle.
- M9 now has local data status, backup, integrity inspection and guarded restore.
  Named configuration profiles, selective restore and diagnostics export remain.

The [maturity roadmap](../roadmap/jharness.md) defines the product acceptance
scenarios and the next delivery increments.

### Direction 3 reliability work

- The desktop recovery card requires a decision for every uncertain tool call and accepts an optional note. The backend accepts both legacy string outcomes and the new status-and-note object. Persisted tool-result events clear uncertainty and restore the result into model context.
- The task center can select a session, inspect its running and recent subagents and stop a running child. Recent records are bounded and retained for the lifetime of the backend process. The global concurrency setting defaults to four, clamps to one through eight and is passed through desktop, automation and CLI requests.
- Desktop, CLI and data restore update settings through the SQLite writer lock. Atomic rename retries transient Windows sharing failures. A six-process stress test covers concurrent session and project-setting writes. CLI cleanup closes readline and stdio on forced shutdown and rejects a pending run when the backend exits unexpectedly.

### 0.2.0 Windows release acceptance (2026-12-01)

Local Windows verification used JDK 17 with a freshly linked bundled runtime
and Node 22.20.0. `ELECTRON_RUN_AS_NODE` was cleared for the release checks.

| Check | Observed result |
| --- | --- |
| `mvn -B -T1C clean verify` | All reactor modules passed. 4,208 tests passed, 23 skipped by existing conditions, 0 failures and 0 errors. The shaded JAR was 10,106,114 bytes. |
| `npm run build:ui` | The largest JS chunk was 474.37 kB minified and 150.29 kB gzipped. The Windows packaging script enforces the 500 kB limit. |
| `npm test` | 52 passed, 0 failed and 0 skipped. |
| `npm run package:win` | Packaged conversation and GUI smoke tests passed. The 0.2.0 bundle included the release notes and passed manifest verification. |
| `npm run verify:release` and `npm run check:budgets` | The manifest verified 340 files. Both the size and backend startup tests passed. |
| `npm run test:packaged-upgrade` | The packaged desktop preserved project/session IDs, initialized the default workspace, migrated and opened a bookmark, rebuilt CJK and English FTS, continued in the original session and read memory, a task report and a checkpoint. The upgraded profile passed backup hash preflight. |
| `npm run test:packaged-recovery` | Both forced-exit paths passed, covering uncertain tool outcomes and already persisted results. |

The upgrade uses an isolated 0.1.0-format profile built from the repository's
version-1 compatibility fixtures. The GitHub workflow uses Temurin 17 and Node
24 on `windows-latest`, and its 0.2.0 run is pending the remote trigger.
