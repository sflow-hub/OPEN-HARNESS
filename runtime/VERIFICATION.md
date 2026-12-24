# Runtime verification

## Keep ready between jobs — November 30, 2026

A native worker ran four managed jobs on Docker Engine 28.4.0 in a software-emulated ARM64 Debian VM. Two named agents used synthetic Claude Code and Codex executables, a fixture coordinator and temporary credentials. Docker recorded exactly two container creations. Each agent kept its original Docker ID and private files for its second job. Temporary files, a detached child process and the previous job’s environment credential were gone between jobs. Each harness read its prompt from a read-only mounted file and could write to its own home directory. The second jobs received the rotated credentials. Disabling the setting removed both idle containers on the next heartbeat.

The six-adapter process suite used a simulated Docker CLI to exercise reuse, changed profile revisions, cancellation and failed cleanup. A separate real-engine check of the worker’s container lifecycle verified that replacing a shared directory at the same path forced a new container. These runs used local fixtures for model responses.

## Subscription launches from the assigned worker — November 21, 2026

- The pinned Codex 0.167.1 app-server completed a streamed response and a shell-tool round trip using a synthetic bearer and a local Responses endpoint. The shell environment, persistent files, SQLite data and logs contained no copy of the bearer. An HTTP 401 produced a sign-in error after one request.
- A fresh worker ran `worker login` against OpenAI's public discovery and authorization endpoints. Its browser handoff received a redirect to OpenAI's sign-in page. The OAuth tests then used a local provider with signed identity tokens to exercise consent, callback validation, assignment-scoped credential storage, refresh rotation, and logout. An eligible account is still needed to verify live consent, model access and subscription usage.
- Tests launched the native coordinator and worker processes. They exercised agent-specific grants, denial on the wrong machine, revocation, duplicate submissions, scheduled Codex jobs and incoming handoffs. Real OS terminals connected to both a colocated and a paired worker using a simulated Docker engine and provider. A second terminal recovered the same provider process and its in-memory state after the first client lost its connection. The coordinator recorded the run lifecycle and kept the terminal contents out of its history.
- A separate Linux ARM64 check used Docker Engine 28.5.2 and the unmodified Claude Code 2.1.322 binary in a minimal image. After the first terminal client received SIGHUP, a second `worker terminal` client attached to the same container, Claude process and coordinator run. Docker reported a TTY with open stdin and logging disabled. Stopping the run marked it cancelled and removed its container. The container had isolated networking and no signed-in provider account.
- The integrated six-harness workspace passed all 90 Rust tests, all seven native Chromium tests with JavaScript disabled, Rust formatting and Clippy with warnings denied. The browser tests saved a Codex billing choice, enabled the Claude terminal, and checked the commands shown for each agent.

## Harness adapter CLI contract checks — November 11, 2026

Checked the actual npm-pinned `@anthropic-ai/claude-code@2.1.322` and
`@openai/codex@0.167.1` executables using temporary home/config directories, dummy API
keys, and loopback HTTP/WebSocket provider stubs. No saved operator login or paid
inference was used. Both accepted the adapter's command flags and reached the
configured local provider endpoint; intentional provider failures produced the
expected terminal error events. Codex's `openai_base_url` override was exercised.

- Claude Code accepted restricted/safe mode, explicit tool lists, empty setting
  sources, strict empty MCP configuration, and unattended permission denial. With
  every tool disabled, its initialization and every captured model request had
  `tools: []`.
- Codex accepted the current `gpt-6.1-sol` model name without a metadata fallback
  warning. Captured tool declarations with web search disabled contained coding,
  file/image viewing, clock, and input helpers. Code mode also exposed MCP resource
  discovery helpers with no configured servers. There were no web, app, desktop,
  browser, image-generation, goal, or delegation tools in the final configuration.
- The current Codex model required `agents.enabled=false` as well as the older
  `features.multi_agent=false` switch to remove its collaboration tools. This check
  caught and corrected that difference. Codex reconnect notices use nonterminal
  `error` events; the adapter now waits for `turn.failed` or confirmed completion.
- Nine adapter tests passed, covering explicit grants, isolated mount arguments,
  read-only folders, custom endpoint host mapping, credential selection/redaction,
  terminal-result confirmation, and fake-Docker process cancellation during
  creation and execution. Each gateway uses a unique container name; cancellation
  waits for creation before removal. Focused ESLint passed.

Docker is not installed on this verification host. CLI image builds, actual Docker
mount enforcement/process-tree cleanup, and successful inference with either paid
provider remain unverified. Native CLI provider-stub checks establish argument and
request contracts, not a complete container or paid-provider acceptance pass.

The feature verification also passed TypeScript, ESLint, the production Vinext
build, all 74 desktop/mobile Playwright checks, and 33 focused harness/runner
tests. The complete Node suite recorded 165 passed, 2 skipped, and one existing
failure: the Linux long-path Unix-socket test returns `EINVAL` on this macOS host.
OS-vault access was disabled for the complete suite so its restricted-file checks
exercise their intended backend. Checks used a clean temporary source copy because
the shared workspace contains duplicate source paths that fail TypeScript discovery
and its generated `dist` directory failed Vinext cleanup with `ENOTEMPTY`.
The committed runner was regenerated and its source-equivalence test passed.

## Public beta release-candidate implementation pass — September 24, 2026

Implemented and verified without paid inference:

- The production dashboard now exposes `/api/health`, which returns only coordinator reachability. Compose uses it for the service healthcheck, passes the remote-dashboard trust switch explicitly, and gives the coordinator up to 25 seconds for cleanup during shutdown.
- Remote bootstrap remains denied by default and is allowed only when `OPEN_HARNESS_ALLOW_REMOTE_DASHBOARD=1`; both paths have route coverage.
- First-run setup no longer records completion when dismissed, when runtime preparation is incomplete, or after a failed model test. Failed connection tests preserve the saved revision and can be retried.
- Teams, boards, routines, remote computers, direct access, and MCP configuration are hidden behind a local Advanced features preference that defaults off. Existing data and APIs are unchanged.
- Browser hydration no longer describes a persistent run as interrupted merely because its tab was closed; the coordinator remains authoritative and replay supplies the current state after reconnect.
- Pending approvals are rebuilt from durable run events after reconnect, including when the saved event cursor has already passed the approval request. The mobile workspace panel now starts closed so it cannot cover task and approval controls.
- Self-hosting documentation now covers authenticated HTTPS proxying with streaming, health checks, updates, diagnostics, and stopped-stack backup and restore.
- Every reported version is `0.4.0-beta.1`. Self-hosted release publication is separate from signed desktop packaging, rejects tags that do not match the reviewed `main` commit and package version, and depends on tests, browser coverage, a fresh Compose health smoke test, coordinator/Hermes builds, and high/critical image scans.
- The source-release builder archives the reviewed Git tree with the lockfile, Compose files, runtime Dockerfile, and operations documentation; it rejects local state, environment files, dependencies, and build/test output. The publishing job adds SHA-256 checksums.

Checks: 97 Node tests, 46 Playwright desktop/mobile tests, TypeScript, ESLint, the production Vinext build, Cargo manifest/lock metadata, workflow YAML parsing, `git diff --check`, and `docker compose config` passed. Browser coverage includes incomplete setup, failed model retry, advanced-feature visibility, agent creation, task submission, pending-approval reconnect, and exact file download. `npm audit --omit=dev` reported 0 known vulnerabilities across 126 production dependencies.

Live release acceptance remains blocked on this machine: its selected Docker Desktop socket does not exist, the system Docker socket is not accessible, and `.env` has no configured model credential. Therefore the full coordinator/Hermes builds and Trivy scans, fresh Compose smoke test, authenticated proxy test, real-provider `launch-smoke.md` workflow, process-tree termination, upgrade/restore comparison, and 24-hour soak are not claimed as passed. The release tag and GitHub Release must not be created until those gates and the repository-rule checklist in `docs/BETA_RELEASE.md` are complete.

## Fourth real-runtime pass — September 25, 2026

Named handoffs, task boards, scheduled routines and the approval round trip, against the same
paid provider as the third pass (OpenRouter, `meta-llama/llama-3.3-70b-instruct`), on Linux with
Docker Desktop 29.5.3 and the pinned image `open-harness-hermes:2026.9.11`. Two container agents
on a shared team, in a state directory holding one credential, on port 4401. Inference spend for
the pass: $0.034.

**Every coordination tool was unreachable, for four separate reasons at once.** Each one alone was
enough to make the whole feature silently absent, and the mocked suite could not see any of them.

1. **Tool names.** Hermes registers an MCP tool as `mcp__<server>__<tool>`; Open Harness granted
   `mcp_open_harness_task`. The managed policy extension matches a granted name against the
   registry name exactly, so it stripped every coordination tool from every request. The agent was
   told the tools did not exist. The same mismatch removed all tools from any user MCP connection.
2. **A stale copy in the image.** The image bakes its own `coordination.mjs`, and the pinned one
   predates the `task` tool: the container advertised two tools where the checkout has three, so
   task boards could not work even once the names matched. The checkout's copy is now placed in
   the agent's managed directory, which the container already mounts read-only.
3. **Tool Search.** Hermes defers MCP tools out of the model-facing array and offers
   `tool_search`/`tool_describe`/`tool_call` bridges instead. Those bridges are not tools an Open
   Harness profile grants, so the policy stripped them too, leaving the deferred tools reachable by
   neither route. Deferral is now off for managed agents; a profile grant is already a short
   explicit allow-list.
4. **`http.request(options, options, callback)`.** `coordination.mjs` passed an options object
   where node expects the response listener, so every call over the unix socket — the route every
   local container agent uses — failed with "The listener argument must be of type function". The
   existing socket test drove the socket with node's own client, and the existing coordination test
   drove `coordination.mjs` over a URL; nothing drove `coordination.mjs` over a socket.

**And the socket cannot work on this setup at all.** Docker Desktop passes bind mounts through a
VM: `coord.sock` is visible inside the container and refuses every connection (`ECONNREFUSED`,
mount type `fakeowner`), while connecting from the host succeeds. ROADMAP recorded this as a
macOS/Windows blocker; it applies just as much to Linux with Docker Desktop, which is the install
this project documents as supported. The socket is still tried first — it needs no open port and
cannot be reached from off the machine — with `http://host.docker.internal:<port>` behind it, the
same fallback a paired runner already used for its own containers. Docker Desktop's host proxy
reaches the coordinator on loopback, so nothing had to be exposed: `--add-host
host.docker.internal:host-gateway` was already set, and the container still needs the run's token.

Two more defects came out of driving the board from a live agent:

5. **The container signature left out the state root** the mounts are built from. Pointing
   `OPEN_HARNESS_STATE_DIR` at a new directory reused the existing container with its mounts still
   on the old path; Docker recreated that path as an empty directory, so the agent started with no
   `config.yaml`, the policy extension never registered, and the run died with "Hermes gateway
   exited during startup" over a log line telling the operator to rebuild the image. Restoring a
   backup to a different path, which `docs/SELF_HOSTING.md` documents, hits exactly this.
6. **The task tool's schema did not say where an action's fields go.** They nest under `input`, and
   a model that sent `stageId` beside `action` — the obvious reading — got "Stage is required."
   with no hint. The schema now documents the shape per action and the route accepts either
   spelling, plus an `input` sent as a JSON string, which would previously have been spread into
   one key per character.

Verified after those fixes:

- **A board task reaches Review.** A task assigned to Beta in the app moved to the Review stage by
  Beta's own `action: "move"` call, with the stage id it had read from the same tool.
- **Named handoff.** Alpha called `mcp__open_harness__delegate_named_agent` with Beta's id; the
  coordinator recorded `handoff.created`, created a child run for Beta in its own container, and
  recorded `handoff.completed` with its state. Beta wrote `handoff.md` to the shared workspace with
  exactly the requested contents, and the parent received the child's result.
- **Task board.** With a task assigned to Beta in the app, Beta called `mcp__open_harness__task`
  with `action: "list"` and replied with the task's exact title.
- **Scheduled routine.** A one-minute routine created in the app fired on the scheduler's next
  tick, its run completed with the requested output, `last_run_at` was recorded and `next_run_at`
  advanced by exactly one interval.

**The approval round trip was broken in two further ways, and is now verified in both
directions.** Hermes offers an approval channel only when it can see one: with neither
`HERMES_GATEWAY_SESSION` nor a bound session platform, `tools/approval_context.py` finds no
interactive context, no gateway context and no unattended context either, and approves every
flagged command outright. So the dashboard's approval UI and the configured
`approvals.unattended_mode: deny` did nothing on a real run, and a container agent ran `chmod 777`
against a bind-mounted host file with nobody asked. The managed gateway now announces itself.
Second, Hermes reads the decision from `choice` and accepts `once`/`session`/`always`/`deny`;
Open Harness sent `decision: "approve"`, so Hermes read every approval as a refusal — the operator
pressed Approve and the agent was told the user had blocked the command. The deterministic runtime
accepted `"approve"` too, which is exactly why this survived. Evidence, with a real before and
after: a run paused in `waiting_approval` carrying the real command and its
`world/other-writable permissions` finding; approving took the file from 644 to 777 and the agent
reported it "was approved by the user"; denying left it at 644 and stopped the command. The gate
was forced to `manual` for that pair of runs only, and `smart` is unchanged in the shipped code.

**One finding left for a decision, not fixed here.** With the shipped `approvals.mode: 'smart'`,
Hermes hands each flagged command to an auxiliary "guardian" model rather than to the operator. On
this machine it approved `chmod 777` on a bind-mounted host file silently, and it spends the
operator's own key to make that judgement. `manual` — which gates only commands Hermes has already
flagged, and is what the dashboard's approval UI exists for — is a one-word change in
`runtime/profile-runtime.ts`. Worth deciding before the beta.

Also confirmed incidentally: `POST /v1/onboarding/status` correctly refused a state directory that
Docker cannot read (the probe named the real cause and pointed at the fix), and all five readiness
checks passed once the directory moved under `$HOME`.

**`runtime/hermes/Dockerfile` builds from scratch**, for the first time: earlier passes could only
patch the existing image because a full build did not fit on the root disk. The result carries
`dev.openharness.runtime=2`, imports the policy extension, and serves all three coordination
tools. Built under a throwaway tag and removed afterwards, so the pinned image is untouched.

Still not exercised live: real third-party MCP servers, Direct Computer Access, native subagent
restrictions, a Compose install from a packaged source release, and a backup and restore cycle.

## Third real-runtime pass — September 25, 2026

First end-to-end pass against a **paid provider**, on Linux with Docker Desktop 29.5.3,
Node 22.23.2 and the pinned image `open-harness-hermes:2026.9.11`. Provider: OpenRouter,
model `meta-llama/llama-3.3-70b-instruct`. Total inference spend for the whole pass: $0.0054.

Run from a fresh state directory holding only one credential, on port 4399, so nothing
touched the operator's own workspace. Verified in order:

- **Readiness.** All five checks report ready, including the Docker bind-mount probe for the
  state directory.
- **Credential to provider.** `POST /v1/onboarding/model-test` authenticates against
  `https://openrouter.ai/api/v1/models` with the stored key and reports ready.
- **A real task that changes the workspace.** A run asking the agent to write a file
  completed, and `live-check.md` arrived on the host in `shared/` with exactly the requested
  contents. `GET /v1/files?scope=shared` lists it.
- **Event replay.** 26 durable events for that run, including the full tool lifecycle
  (`tool.generating` → `tool.start` → `tool.complete`) carrying the real `write_file`
  arguments, replayable from `?after=0`.
- **Filesystem isolation.** The container has exactly four mounts — `shared` read-write,
  the agent's own `private` read-write, its profile home read-write, and `managed`
  read-only. Inside it: the host home is not present, `/var/run/docker.sock` is not present,
  no other agent's private directory is reachable, `/run/open-harness` is genuinely
  read-only, and the process runs as `1000:1000` rather than root.
- **Process-tree termination.** With `managed_entry.py`, a Hermes terminal wrapper and a
  `sleep 400` child all running inside the container, `POST /v1/runs/:id/stop` returned
  `{"ok":true,"stopped":1}`, the run became `cancelled`, and the container exited 143 —
  taking the whole tree with it. No agent process survived on the host.
- **Crash recovery.** `SIGKILL` to the coordinator mid-run, then restart: the run is
  `interrupted` with the "not replayed" reason, its 17 events are preserved, the stored
  credential is intact, and the control token is unchanged.
- **Container reaping.** The hard kill left a container that the `--restart unless-stopped`
  policy brought back with no gateway owning it. The next clean shutdown logged
  "Stopped 1 agent container" and stopped it. The operator's separate Docker Compose stack,
  running at the same time, was untouched — the reaper matches on the managed label, not on
  the shared `open-harness-` name prefix.

This pass found one defect that no mocked test could see, now fixed: a new agent was granted
only `mcp_open_harness_task`, so the first thing anyone asked it to do it truthfully refused,
saying it could not create files. `DEFAULT_TOOLS` in `lib/agent-profile.ts` now grants the
working set — files, terminal, code execution, memory, session recall, skills, web and
clarify — while desktop control, delegation, scheduling and MCP connectors stay off.

Still not exercised live: real MCP servers, Direct Computer Access, native subagent
restrictions, named-agent handoff, scheduled routines, an approval round trip, a
from-scratch build of `runtime/hermes/Dockerfile`, and the broader code-repair and browsing
scenarios.

## Real-runtime pass — September 21, 2026

First execution against the real, non-mocked runtime (`mode: live`), on Linux with
Docker Desktop 29.5.3, Node 22.23.2 and the pinned image `open-harness-hermes:2026.9.11`.

A local OpenAI-compatible server stood in for a paid provider, so this exercises the
whole path — credential storage, profile preparation, the bind-mounted profile, plugin
discovery, gateway startup, model resolution and outbound authentication — without
billing a real key. No paid model calls were made.

Verified, from a fresh state directory and a container created from the image:

- A credential created through `POST /v1/credentials` is stored, fingerprinted, and
  written into the agent profile `.env` and nowhere else.
- `prepareProfile` writes `config.yaml`, `SOUL.md` and `.env`, and the agent container
  reads all three from the bind mount.
- The managed policy extension loads and registers, so `managed_entry.py` starts the
  gateway rather than aborting.
- `session.create` returns a session bound to the configured model.
- A run submitted through `POST /v1/runs` reaches `completed`, streams
  `message.start` → `message.delta` → `message.complete`, and the model's response
  propagates back as the run result.
- The outbound request to the model endpoint carries the configured credential.

This pass found four defects that the mocked suite could not see; all four are fixed
in commit `603b19b` and covered by `tests/managed-runtime-contract.test.ts`:

1. `plugins.enabled` was written in a shape Hermes reads as "nothing enabled", gating
   the policy extension off and killing every containerized run at gateway startup.
2. The extension entry point resolved to a function rather than a module, so Hermes
   found no `register()`.
3. A custom or local endpoint had its credential aliased to `OPENAI_API_KEY`, which
   Hermes refuses to send to a non-OpenAI host, so it sent `no-key-required`.
4. Docker Desktop bind-mounts only shared host paths; any other path mounts as an empty
   directory with no error, so the agent profile never arrived. The default state
   directory hits this whenever the checkout lives outside the shared roots. This is now
   probed per state root and reported with its real cause.

## Second real-runtime pass — September 21–22, 2026

Same setup as the first pass. Closed the gaps that pass left open; all evidence is from a
coordinator in `mode: live` unless noted.

- **Runtime contract.** The image now carries `dev.openharness.runtime` and readiness
  compares it with `RUNTIME_CONTRACT`. With an older-contract image under the pinned tag,
  `harness doctor` reports "Update agent runtime", `executionReady: false`, exit 1, and a
  run is refused with that cause instead of starting a container that dies at gateway
  startup. With the current image restored: ready, exit 0, run completes.
- **Container recreation.** The container signature includes the image ID. After retagging
  a rebuilt image (new ID, same contract) the next run recreated the container (`.Image`
  changed, newer `Created`), then completed.
- **First-party providers**, offline inside the image via Hermes's own resolver:
  `xai` and `openrouter` resolve the key from the profile `.env`. Hermes has no provider
  called `openai`; Open Harness now writes `openai-api`, which resolves `OPENAI_API_KEY`.
- **Explicit endpoint on a first-party provider.** Hermes ignores `base_url` on its native
  providers (a proxy for xAI still resolved to `api.x.ai`), so any explicit endpoint now
  takes the custom path. Hermes also refuses to hand a native provider's variable to a
  custom endpoint, so the credential is written under `OPEN_HARNESS_MODEL_API_KEY` and
  `key_env` names that. Live run: provider `xai`, credential saved as `XAI_API_KEY`,
  endpoint set to the local server — the request arrived as `Bearer xai-PROXY-…`.
  (The offline resolver reports a placeholder for this path even on a copy of a profile
  that provably sent the key; treat the gateway run as authoritative for custom endpoints.)
- **State directory.** `harness setup` on a simulated fresh checkout on the unshared drive
  chose `~/.open-harness/<project>`, recorded it in `.env`, and stayed silent on the next
  run; on this checkout, which already holds state, it changed nothing.
- **Cheap rebuilds.** `runtime/hermes/Dockerfile` now installs Open Harness files after the
  upstream layers and passes `docker build --check`. It was **not** built end to end on
  this machine: a from-scratch build does not fit on the root disk. The labeled image was
  produced with `runtime/hermes/extension/Dockerfile.patch`, which shares the label.
- Suites: 93 node tests, Playwright 36/36 desktop+mobile, `tsc`, `eslint`, `vinext build`.

## Still pending

Superseded by the two September 25 passes above, which covered paid-provider inference,
filesystem isolation, process-tree termination, crash recovery, named-agent teamwork, task
boards, scheduled runs and approvals. Still not exercised against a real runtime: real
third-party MCP servers, Direct Computer Access, native subagent restrictions, a full
from-scratch build of the reordered Dockerfile, and the broader code-repair, browsing and
durable skill-use scenarios.

The deterministic control and browser suites still run under `OPEN_HARNESS_MOCK=1` and
do not by themselves establish live acceptance.

## Agent profile upgrade verification — September 14, 2026

Verified with Node 22 and the pinned Hermes source interface (`v2026.9.11`,
`939e45c91d751fadd94dcd1b873ac3cb44846213`).

- `npm test`, including persistent profile revisions, independent model overrides,
  inheritance, stale saves, next-task snapshots, explicit empty grants, credential
  separation, MCP inventory retention, stream completion, provider errors, and scoped
  Unix coordination sockets.
- Seven Python policy tests for allowed and denied dispatch, nested code-tool dispatch,
  model schema filtering, forced disabled choices, and fail-closed behaviour.
- Playwright across desktop and mobile, covering the editor tabs, Save/Cancel, prompt
  switches, tool grants, inline MCP configuration, failed-save retry, reload
  persistence, stale-save recovery and keyboard navigation.
- `npm run lint`, `npm run typecheck`, `npm run build` and `git diff --check`: passed.

## Experimental Rust runner — November 21, 2026

- Built a stripped, statically linked Linux ARM64 executable of 8,857,912 bytes. The existing installer’s Node 22.23.2 executable for the same architecture is 122,159,120 bytes. These figures cover host executables. The Hermes image is a separate dependency.
- The recovery fixture used the existing coordinator to pair, transfer managed files in both directions, decrypt a coordinator-managed credential, replay an event with a lost acknowledgment, and deliver a saved completion after `SIGKILL`. The coordinator recorded the events in order and the fake gateway launched once. A 4 MB return file exercised the export-specific request limit after base64 encoding.
- The live Linux ARM64 recovery check passed with pinned Hermes `939e45c91d751fadd94dcd1b873ac3cb44846213` and the managed policy extension in a temporary headless image. One streamed model turn completed, and the coordinator received its saved result after a forced runner restart. The agent files transferred back to the coordinator. A Docker command adapter used the VM’s rootless containerd engine, and the runner process had no Node.js on its path. The model endpoint was a local OpenAI-compatible fixture. Hosted-provider and standard Docker image validation remain release checks.
- Four Rust unit tests, Rust formatting and Clippy, the coordinator’s targeted TypeScript check, and the existing Node suite passed. The Node suite reported 173 passes and three skips. The repository-wide TypeScript check reported unavailable duplicate source paths in this checkout.

## Native headless application — November 21, 2026

The release contains the Rust coordinator, CLI, server-rendered dashboard, local and paired workers, and the managed coordination and Slack tools. Its catalog includes Hermes, Claude Code, Codex, OpenCode, Pi and OpenHands.

- The extracted self-hosted source passed 91 Rust tests. The integration tests launched the native service, paired an independent worker, and exercised all six harnesses locally and remotely with mock execution. An upgrade test created a workspace with the previous Node coordinator. Profiles, revision history, tasks, credentials and historical run snapshots survived migration. After the native coordinator restarted and the lease interval expired, an existing remote job delivered its original completion exactly once.
- A standalone worker adopted a stopped Node worker’s identity, RSA key, undelivered receipts, private files and credentials. A forced restart recovered unacknowledged events and results.
- Seven Chromium tests passed against the macOS release with JavaScript disabled. They submitted jobs to all six harnesses, closed every page while work was outstanding, reopened the dashboard and retrieved the results. They also checked profile settings, memory, skills, private files and exact binary downloads. Separate HTTP tests covered the upload size limit, multi-file uploads, agent isolation and form authorization.
- The macOS release CLI read the port and state directory from a temporary workspace’s `.env` and started a detached service. For each harness, a mock worker reached gateway readiness, the CLI stopped the active job, and the coordinator recorded one cancellation. The same agent then completed another job. All 174 runnable TypeScript compatibility tests passed, with three skips.
- Rust 1.89 compiled all three crates and their test targets. The workspace passed formatting and Clippy with warnings denied on that compiler. The seven Hermes tool-policy tests also passed. The legacy typecheck covered 90 materialized TypeScript files, and ESLint passed for 112 files. Both checks excluded unavailable numbered duplicates on the shared volume.
- The Apple Silicon application bundle launched its embedded Rust coordinator, served the dashboard, listed all six managed harnesses and stopped its worker on quit. The bundle has an ad hoc signature. The standalone Linux ARM64 and x86-64 coordinators and workers are stripped and statically linked. Under x86-64 emulation the shipped coordinator paired the standalone worker, submitted a mock job for each harness and recorded one completion per job.
- On Linux ARM64 the actual Hermes gateway, Claude Code, Codex, OpenCode, Pi and OpenHands each submitted a model request and returned the expected text. The Rust coordinator saved one completion per job. A local fixture served Anthropic Messages, OpenAI Responses and OpenAI-compatible Chat Completions. The runs used the pinned Hermes image and read-only mounts of the five pinned vendor distributions on a real rootless containerd engine. OpenCode, Pi and OpenHands also cancelled an in-flight model request and recorded one cancellation each. The check used synthetic credentials and incurred no hosted inference costs.
- The shared-volume smoke test created the SQLite workspace, ran mock jobs for all six harnesses without Node on the host path, shut down and reopened the saved results. A separate check killed the coordinator after a completed job and verified its full event history after restart. On AppleVirtIOFS, the worker uses POSIX `fsync` when the macOS full-sync request is unsupported and places its command socket in a private local directory. The coordinator uses SQLite rollback journaling on this volume. All ten HTTP integration tests passed there, including a stopped-database integrity check. A separately created, uncheckpointed WAL preserved its committed record when the native service opened it.
- On Docker 28.5.2, native `setup pi` built the production Pi 1.6.0 image. The unmodified native test ran it as UID 1000, completed an authenticated local Chat Completions request and cancelled a second request in flight. The private Compose engine also passed its volume ownership, socket access, isolated networking and bootstrap authorization checks. The rootless containerd trial left no test-owned containers behind.
- The production coordinator Dockerfile compiled the locked source workspace on Linux ARM64 with Rust 1.89. Docker Compose replaced the test coordinator with that image and preserved its operator identity. Both services became healthy. The source-built coordinator ran as UID 1000, connected to its private Docker 28.5.2 engine, reported its local worker online and returned the six-harness catalog. The image manifest was `sha256:156ac7286ae574077d4d01b705b254c66ed06d4bbff885ac20c412169592ff38`. Clean production image builds for the five harnesses other than Pi remain unverified in this pass.

## OpenCode, Pi, and OpenHands headless adapters — November 21, 2026

- The Rust workspace passed 90 tests. The native HTTP tests exercised all six harnesses on local and paired workers, including install retry after a worker upgrade and retaining an active run’s profile revision while changing its harness. All seven native Chromium tests passed with JavaScript disabled.
- The Rust worker fixture passed all 18 new harness and provider combinations. It covered install retry, cancellation, incomplete streams, credential redaction, and event replay after an acknowledgment was lost. Rust formatting and Clippy passed.
- The pinned OpenCode and Pi executables completed real headless turns against loopback fixtures for OpenAI, Anthropic, xAI, OpenRouter, and a Custom endpoint. The pinned OpenHands SDK completed model fixture turns for all six provider choices on Python 3.12, including a keyless Local endpoint. Its bridge check also exercised terminal events, credential redaction, and a rejected key.
- The Rust worker also completed and cancelled runs using the real OpenCode and Pi executables through a local test process shim. The cancellation check waited for the fixture to receive the model request before stopping the run.
- All three pinned images built on Linux ARM64. Each completed a real run through the Rust worker and acknowledged cancellation after a second run reached the local Chat Completions fixture. The test used a Docker CLI adapter for the VM’s rootless containerd engine. The Pi and OpenHands snapshots were warmed before their passing runs.

On December 2, 2026, a WebKit test submitted a job with the native desktop dashboard, replied from the iPhone interface through a test bridge, and reopened both turns on desktop. The coordinator and SQLite store were real and the model worker was mocked. A separate HTTP regression restarted the coordinator and verified that both clients could retrieve the history and a stale reply was rejected. With the pinned Codex 0.167.1 image, two fresh Docker containers using the same per-conversation sessions mount returned the same native thread ID; the persisted files contained no synthetic bearer sentinel. The sessions test used an offline provider. The Mac desktop was also attached to the running iPhone test workspace and displayed the same existing jobs. Live inference with the rebuilt coordinator requires that macOS grant its executable access to the existing Keychain item.

The rebuilt coordinator subsequently passed the live Mac-to-iPhone-to-Mac test. The native desktop dashboard started a Codex conversation, the physical iPhone connected over private HTTPS and asked for a word supplied only in the desktop turn, and both clients displayed the correct answer. After refreshing the desktop view, Open latest turn opened the phone reply. Both completed runs had the same Open Harness conversation ID and native Codex thread ID. The phone displayed duplicate transcript lines for the current turn.

In a second live test on December 2, 2026, the updated Mac app started a conversation with the word `cedar-82`. The updated app on the physical iPhone showed the prompt and acknowledgment once each. A follow-up sent from the iPhone asked for the word. The open Mac conversation automatically displayed the question and the answer `cedar-82` without a click or refresh. The iPhone showed both turns, with each of the four messages appearing once.
