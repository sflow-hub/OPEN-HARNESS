# Open Harness

Open Harness is a local-first workspace for named agents. One Rust executable serves the operator dashboard and HTTP API, schedules jobs in SQLite, and supervises a headless worker. You can create agents, submit work, follow results, and administer the service entirely from the command line. Closing the dashboard or terminal leaves submitted work with the coordinator.

Each agent selects **Hermes**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, or **OpenHands**. Local and paired workers use the same adapters. A run receives piped input and output, its saved profile revision, an explicit tool policy, and an isolated container. Each agent keeps private files across runs. Profiles can also mount selected folders. The native service converts earlier desktop and direct-access profiles to headless container settings.

## Run from source

Use Linux or macOS with Rust 1.89 or later, a C toolchain, Make, Perl, and a running Docker-compatible engine. On Windows, use a Linux distribution under WSL2. Run the service as the account that owns its state directory.

Double-click **Open Harness.command** in macOS Finder or **Open Harness.desktop** in a Linux file manager. On Linux, choose **Allow Launching** if prompted. The launcher builds the app on first use, starts the coordinator, and opens the dashboard in your default browser. Click it again to reopen the running dashboard. Closing the browser or launcher window leaves the coordinator running.

For foreground operation, run these commands in a terminal.

```sh
cargo build --locked --release
./target/release/open-harness serve
```

The optional dashboard is at `http://127.0.0.1:4317`. The default state directory is `.open-harness` in the working directory. The service and CLI both read the working directory’s `.env`. Set `OPEN_HARNESS_STATE_DIR` to select an existing workspace or `OPEN_HARNESS_PORT` to use a different port. Use `open-harness start` to detach the service and `open-harness stop` to shut it down. The native application uses the existing SQLite data and saved credentials. Back up an existing workspace with its previous coordinator stopped before switching builds.

### Create and run a headless agent

With `target/release` on your `PATH`, run these in another terminal. This example uses a local OpenAI-compatible model named `example-model`. Supply the URL and model ID for your installation. The model endpoint must be reachable from inside the worker container.

```sh
open-harness agent add Researcher --id researcher --harness opencode \
  --provider local --model example-model --base-url http://host.docker.internal:8080/v1
open-harness run --agent researcher --wait "Summarize the files in the shared workspace."
```

Use `opencode`, `pi`, or `openhands` with OpenAI, Anthropic, xAI, OpenRouter, or a Local or Custom OpenAI-compatible endpoint. Set an explicit model ID for the selected provider. For a hosted provider or an authenticated endpoint, save a key in **Credentials**, or pipe its value into `open-harness credential --agent AGENT --provider PROVIDER --reference REF`. Claude Code uses Anthropic and Codex uses OpenAI for their configured model connection.

Install a harness ahead of time with `open-harness setup HARNESS`, or prepare all six with `open-harness setup --all`. The worker can also build the pinned image when you select the harness or run its first task. Update a paired worker before selecting OpenCode, Pi, or OpenHands for its agents. Rootless or remote workers need a model address reachable from their containers. To queue a job and return immediately, omit `--wait`. Retrieve saved events with `open-harness events RUN_ID`. See [worker setup and pairing](runtime/rust-runner/README.md).

To keep a container available on a shared computer or VM, open the agent’s **Profile → Computer**, enable **Keep ready between jobs**, and save. You can also pass `--keep-ready` to `open-harness agent add`. The first successful managed job leaves a running container dedicated to that agent. Each later job starts a fresh harness session in it. Idle containers use VM resources and leave job slots available. Changes to the agent’s profile, turning the option off, or moving the agent retire the idle container when the worker checks in. Update paired workers before enabling this option.

### Use a subscription on the assigned worker

For a named Codex agent, select **ChatGPT plan** in its profile and enable worker launches. You can also configure it on the coordinator with the CLI.

```sh
open-harness agent add Researcher --id researcher --harness codex --model-auth chatgpt-plan --worker-launch
# For an existing Codex agent:
open-harness agent access --agent researcher --model-auth chatgpt-plan --worker-launch enable
```

To create the agent directly on a paired machine, add `--machine MACHINE_ID` to `agent add`. The Machines page lists paired workers. Open a terminal on the assigned machine, or SSH into it as the worker owner. Use the same state directory as the running worker. The standalone worker binary accepts the same commands under `open-harness-runner worker`.

```sh
open-harness worker login --agent researcher
open-harness worker status --agent researcher
open-harness worker run --agent researcher --wait "Summarize the files in this workspace."
```

Follow the printed browser link and, over SSH, the port-forwarding instructions. The selected agent’s CLI jobs, dashboard requests, schedules, and incoming handoffs all use the connected ChatGPT plan. A usage limit or expired sign-in appears as a run error. Use `worker logout --agent researcher` to disconnect. Moving an agent requires enabling worker launches and signing in on the destination. [Manage ChatGPT usage](https://chatgpt.com/settings/usage)

For an interactive Claude Code session, create a Claude Code agent with `--worker-launch` or enable the setting on an existing one. Run `open-harness worker terminal --agent editor` on the assigned worker and sign in to Claude Code directly. After disconnecting SSH, repeat the command to reattach. The session occupies the agent’s run slot until Claude exits or the operator stops the run. Claude handles its own sign-out with `/logout`. Managed Claude jobs use the profile’s configured API credential.

### Operate the workspace

Use the dashboard or the authenticated API to manage profiles, model credentials, teams, boards and task attempts, routines, files, workers, and approvals. The service admits one job per agent, up to two top-level jobs and four jobs including delegated work. A pending approval holds the run's slot. Workers spool events and completion receipts to disk before delivery so a disconnect can be recovered without submitting another model turn.

For headless API access, `open-harness api GET /v1/runs` prints JSON. For requests with a body, pipe JSON to `open-harness api POST /v1/runs --stdin`. `open-harness doctor` checks the local service and container engine. The dashboard and API bind to loopback by default. See [Compose and self-hosting](docs/SELF_HOSTING.md) for bridge authentication, backups, and secure remote access.

## Source and verification

| Directory | Responsibility |
| --- | --- |
| `runtime/native/src/` | Service lifecycle, host and token authentication, SQLite, queue, profiles, pairing and operator CLI |
| `runtime/native/src/dashboard/` | Server-rendered operator views and forms |
| `runtime/native/src/workspace/` | Teams, boards, tasks, handoffs and schedules |
| `runtime/rust-runner/` | Headless harness execution, isolated mounts, control messages and delivery recovery |
| `runtime/agent-tools/` | Managed Rust tools inside the Hermes worker |
| `runtime/hermes/` | Pinned upstream Python gateway and tool-policy integration |
| `src-tauri/` | Desktop launcher and tray |

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

Runtime evidence and test conditions are recorded in [the verification log](runtime/VERIFICATION.md). Open Harness is MIT licensed, independent software. See the [license](LICENSE) and [Hermes attribution](runtime/hermes/NOTICE.md).

<details>
<summary>Earlier TypeScript release documentation</summary>

The following notes document the earlier published beta, its interface and its development commands.

## Open Harness powered by Hermes

> **Public beta:** `v0.4.0-beta.1` targets one trusted operator running Open Harness on Linux and using it from a browser on the same machine, from source or through Docker Compose. Desktop installers, macOS, and Windows are not part of this beta; see [ROADMAP.md](ROADMAP.md). Model-provider requests can incur charges, and Open Harness sends no product telemetry.

Open Harness is an MIT-licensed, local named-agent workspace inspired by Grok Bot. Each named agent runs its selected harness—Hermes by default, Claude Code, or Codex—behind a loopback-only Node.js control service. The browser is a client: closing it does not cancel active work.

This is independent software and is not affiliated with xAI or Nous Research.

## Runtime

- Node.js 22.13+ control service with SQLite state and replayable events
- Hermes `v2026.9.11`, pinned to commit `939e45c91d751fadd94dcd1b873ac3cb44846213`
- One managed Docker container per isolated agent, or direct execution under a paired runner's OS account
- Outbound-only runners for paired Linux computers, VPSs, and user-owned servers
- A shared project directory mounted into every agent container
- Two concurrent top-level runs and four total executions, including delegated subagents
- Durable routines, approvals, memories, skills, sessions, handoffs, and crash recovery
- Persistent project boards with editable stages, agent-owned tasks, collaborators, filters, checklists, comments, and linked run history
- Multi-team agent organization with scoped collaboration and optional unassigned agents

The host home directory, Docker socket, and other agents' private directories are not mounted. Containers provide the filesystem boundary; each harness adapter applies its supported tool controls inside it.

## Install

Open Harness runs on Linux with Docker, and you use it from a browser on the same machine. Either install below works; the first-run guide then checks the machine, starts Docker when it can, prepares the pinned Hermes runtime, connects a model, and creates the first private workspace. It gives a direct installation link and a plain-language explanation for anything it cannot do itself.

### Run from source

```bash
git clone https://github.com/sflow-hub/OPEN-HARNESS.git
cd OPEN-HARNESS
npm ci
npm run harness:setup
npm run dev
```

Open `http://localhost:3000`. `npm run dev` starts Docker if it is installed, the persistent control service, and the dashboard. Closing the browser does not stop active work; stopping the control service does.

`npm run harness:setup` builds the pinned agent runtime image on first use, which takes a while and needs several gigabytes of disk. Set `OPEN_HARNESS_HERMES_IMAGE` to use an image you already have instead.

### Self-host with Docker Compose

Download and unzip the source release, install Docker, then run this command from that folder:

```bash
docker compose up -d
```

The earlier TypeScript bundle served its dashboard on port 3000. The Rust Compose stack in this checkout serves its dashboard and API on port 4317 and uses the operator token for access through the container bridge. See the [current Compose instructions](docs/SELF_HOSTING.md).

The workspace shows agents, conversations, files, credentials, runtime status, routines, teams, and task boards. Turning off **Workspace settings → Advanced features** hides teams, task boards, remote computers, direct computer access, and MCP connections, for a simpler workspace. Routines stay visible either way, because the coordinator runs them whether or not the view is shown.

See [Self-hosting operations](docs/SELF_HOSTING.md) for a complete authenticated reverse-proxy example, health checks, updates, diagnostics, and stopped-stack backup and restore.
Release candidates must also pass the [self-hosted beta checklist](docs/BETA_RELEASE.md).

### Develop from source

Contributors need Node.js 22.13+ and Docker:

```bash
npm ci
npm run harness:doctor     # Node version, port, Docker, pinned image, desktop capability
npm run harness:setup      # build or rebuild the pinned agent runtime image
npm run dev                # Docker, the control service, and the dashboard
npm run docker:start       # start Docker on its own, if it is not running
npm run runner:bundle      # regenerate runtime/runner.mjs after editing runtime/runner.ts
```

Open `http://localhost:3000`. Development mode starts the UI and persistent control service. Run `npm run harness:doctor` whenever runtime health is unclear. Set `OPEN_HARNESS_SKIP_DOCKER_START=1` only when another process manages the Docker daemon.

For automatic startup (Linux, through a systemd user service):

```bash
npm run harness:install-service
npm run harness:start
npm run harness -- status
npm run harness:stop
```

The installed user service owns background work. The UI and control service bind to loopback. Sleeping or shutting down the computer stops execution; schedules catch up once after downtime rather than building a backlog.

## Models and secrets

Configure xAI, OpenAI, OpenRouter, or another model in **Settings**. The desktop coordinator uses Windows account encryption, macOS Keychain, or the Linux password vault when available. Headless servers fall back to `.open-harness/secrets.json` with mode `0600`. Credentials are written only to managed profiles and are never returned to the browser, diagnostics, or normal exports. Agents inherit workspace model settings unless their profile overrides them.

**Settings → Saved credentials** manages every stored key. Give each one a name and a provider; Open Harness derives a stable reference behind it, so you can keep several keys for the same provider and rotate a value without touching any agent. The list shows where each credential is used, when it was last used, and a keyed fingerprint that identifies a value without revealing it. Deleting a credential that agents still reference names those agents first and offers to move them to another one. Credentials persist until you delete them.

Switch an agent between credentials from the chip on its card or in its conversation header, or from **Agent settings → Model**. A switch is a profile edit: a task already running finishes on the credential it started with, and the change applies to that agent’s next task.

### Slack

In **Settings → Saved credentials**, add a credential with provider **Slack** and paste your Slack app’s bot token (`xoxb-…`). Give it a workspace-specific name, then use **Test Slack credential** to check authentication without sending a message. Tokens stay in the existing protected credential store. Replacing a token keeps its reference; running tasks keep their original credential until the next task.

In **Agent settings → Tools & connections → Slack**, add a connection and select the saved credential. Enable only the tools the agent needs, then save. Listing channels, reading history, and sending messages each start off. Multiple connections can use different workspace tokens. A successful credential check confirms authentication from the coordinator; it does not verify the agent’s network access or each tool’s scopes.

Create and install an app from [Slack’s app settings](https://api.slack.com/apps). Use bot scopes `channels:read` for public channel listings and `groups:read` for private listings; add `channels:history` / `groups:history` for reading history, and `chat:write` for posting. Reinstall the app after changing scopes and invite the bot to the channels it should access. See Slack’s [channel listing](https://docs.slack.dev/reference/methods/conversations.list/), [history](https://docs.slack.dev/reference/methods/conversations.history/), and [message posting](https://docs.slack.dev/reference/methods/chat.postMessage/) documentation. OAuth sign-in, inbound Slack events, and automatic refresh of expiring tokens are not included; replace expired tokens in Saved credentials.

The bundled Slack connection receives only its selected token in the agent’s managed runtime. Terminal or code tools can use that token’s Slack permissions directly, so tool switches do not impose network isolation. Keep the Slack app’s scopes limited to the access you intend. The adapter is shipped with Open Harness and requires no runtime package download. Update existing paired runners before using Slack connections.

## Agent settings

### Choose an agent harness

Open **Agent settings → Model → Agent harness** to choose **Hermes**, **Claude Code**, or **Codex**. Save changes to download and prepare the selected harness on that agent’s assigned computer. Downloads run in the coordinator or paired runner, continue after the browser closes, and are reused by other agents on the same machine. Offline runners keep the installation queued until they reconnect. The panel shows installation status and offers a retry after failure. Update existing paired runners to use this feature.

Each task keeps the harness and profile revision it started with. A saved swap applies to the next task; identity, instructions, private files, and existing tool choices are preserved. Harness-specific session history is separate. Moving an agent installs its selected harness on the destination before the move completes.

Hermes remains the default for existing agents. Claude Code and Codex require Docker, an isolated workspace (optionally with selected folders), and an explicit Anthropic or OpenAI model with a saved API credential. The download installs the harness software; it does not download model weights or provide a provider subscription. Claude Code `2.1.322` and Codex CLI `0.167.1` are pinned in the managed images.

The initial Claude Code and Codex adapters support task output, file work, cancellation, and supported tool choices. Desktop control, MCP connections (including Slack and coordination tools), Hermes memory/skills integration, interactive approvals, and steering are Hermes-only. Claude Code uses an explicit tool list and denies requests needing interactive permission. Codex requires Terminal, Read files, Write files, Edit files, and Search files together; saving fewer permissions is rejected instead of enabling them implicitly. Its CLI runs inside the existing container boundary. Saved credentials enter only the owning agent’s restricted managed environment file; host homes, the Docker socket, and other agents’ private files are never mounted.

Adapter interfaces follow the official [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference), [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode), and [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

Use the settings icon on any agent card, or **Agent settings** in a conversation header. The tabs cover identity, computer assignment, model selection, custom instructions, and expandable tool/connection switches. The panel fills the screen on phones and supports keyboard navigation.

## Teams

Open **Teams** to create named groups with a color and icon, then add any existing agents. Agents may join multiple teams or remain unassigned. Team-scoped tasks only allow members as owners and collaborators, and named-agent handoffs require the two agents to share an active team. Unassigned agents can still chat, run routines, and complete unscoped solo tasks.

Removing a member is blocked while they still own or collaborate on an active team task. Deleting a team is likewise blocked until its current tasks are reassigned or archived; archived work keeps the retired team identity for history.

### Connect another computer

Open **Agent settings → Computer → Add computer**, choose Linux, macOS, or Windows, and copy the generated one-line command. It downloads a small self-contained runner and its own Node runtime, checks Docker, prepares Hermes, pairs once, and installs automatic startup through systemd, launchd, or Windows Task Scheduler. The wizard watches the connection and selects the new computer automatically. It does not need Git, npm, a source checkout, an inbound port, or SSH credentials. Pairing codes expire after ten minutes and work once.

Remote coordinators must use HTTPS; plain HTTP is accepted only on loopback. On a headless Linux VPS, the installer reports the `loginctl enable-linger` command when the user service needs permission to remain active after logout.

For a self-hosted coordinator, enter its public HTTPS address in the connection wizard. The address can come from Tailscale Serve or an authenticated reverse proxy. Source installations can also set it before starting:

```bash
OPEN_HARNESS_BIND=0.0.0.0
OPEN_HARNESS_PUBLIC_URL=https://agents.example.com
npm run harness:serve
```

The dashboard token remains available only from the coordinator machine. Public runner endpoints accept scoped runner credentials or one-time pairing codes.

Each agent starts with a private container. **Selected folders** mounts only the named host folders and preserves their read-only or read-write setting. **Direct computer access** runs Hermes under the runner's OS account; install the pinned host runtime and policy extension before selecting it:

```bash
python3 -m pip install "hermes-agent[all] @ git+https://github.com/NousResearch/hermes-agent.git@939e45c91d751fadd94dcd1b873ac3cb44846213"
python3 -m pip install runtime/hermes/extension
hermes computer-use install
```

Existing desktop control also needs the interactive OS session and its platform permissions. macOS requires Accessibility and Screen Recording. Windows remote hosts require a logged-in desktop session. Linux requires X11 or Wayland with AT-SPI. Linux runners can instead give each isolated agent a private Xvfb/Openbox desktop.

Independent agents may share a runner up to its configured capacity. Existing-desktop sessions are serialized. A disconnected runner finishes work already admitted and buffers results until the coordinator returns; new work remains queued. Moving an agent exports managed private files, memory, and skills, verifies every checksum at the destination, and preserves the source if transfer fails.

Profiles are authoritative in SQLite. Each save creates a revision; active work keeps its original revision, and queued work snapshots the latest profile when it starts. Workspace model changes affect inheriting agents only. Disabling instructions preserves their text. Failed saves keep your draft, and conflicting saves ask you to reload the winning revision.

Tool choices compile into an explicit allowlist, including an empty list when everything is off. Newly discovered tools start disabled. The managed Hermes extension filters model-visible tools and rejects disallowed dispatch, including tools called from code and temporary subagents. Named handoffs use the recipient's profile. Terminal can still run programs that read files or access the network; switches do not add filesystem or network isolation.

MCP connections use inline configuration and a real initialize/tools-list handshake inside the agent container. Cached inventories are labeled unavailable until rechecked. The model picker uses Hermes's catalog; custom model IDs remain editable if the runtime is unavailable. Saved credentials are references, and only selected secrets are placed in the next run's environment.

After changing the adapter or policy extension, rebuild with `npm run harness:setup`. Existing containers must use that new image and its read-only managed-policy mount before real-runtime verification.

## Capabilities and controls

Hermes supplies terminal and process execution, code editing, filesystem search, web and browser tools, memory, session recall, skills, context compression, and temporary subagents. Open Harness adds:

- persistent run creation, inspection, replay, steering, stopping, and approval resolution
- task launches that use the existing agent queue, move successful work to Review, and preserve every attempt for approval or revision
- streamed messages, commands, tool results, failures, and handoff activity
- named-agent delegation through an authenticated agent-scoped MCP server and private Unix socket
- team-scoped task ownership, collaboration, filtering, and named-agent delegation
- delegation depth limited to two, with cyclic handoffs rejected
- private and shared file APIs and UI
- routines with timezone, next run, enable/disable, run-now, and stored execution linkage
- one-time migration of existing browser agents, conversations, files, and memories, with an original snapshot retained in SQLite
- interruption recovery that preserves completed events and never silently replays uncertain actions

Stopping a parent run also stops descendants and their associated Hermes sessions/processes. Pending approvals remain pending while the browser is closed. Managed profiles disable Hermes's separate cron executor so the control service is the only scheduler.

## Architecture

| Path | Responsibility |
| --- | --- |
| `runtime/service.ts` | Coordinator API, queue, schedules, approvals, runner dispatch, migration, handoffs |
| `runtime/runner.ts` | Outbound runner polling, execution, durable result delivery, and remote controls |
| `runtime/machines.ts` | Pairing, scoped credentials, machine health, commands, reservations, and transfers |
| `runtime/db.ts` | SQLite schema, runs, events, approvals, and recovery state |
| `runtime/hermes.ts` | Hermes TUI gateway JSON-RPC adapter and container lifecycle |
| `runtime/hermes/Dockerfile` | Reproducible pinned Hermes/Python 3.12 runtime |
| `runtime/hermes/coordination.mjs` | Agent-scoped named handoff and scheduling MCP tools |
| `components/agent-settings.tsx` | Accessible five-tab profile and computer editor |
| `components/onboarding.tsx` | First-run computer readiness and model connection guide |
| `src-tauri/` | Windows, macOS, and Linux desktop shell, tray, sidecar, and signed updater |
| `compose.yaml` | No-Node self-hosted dashboard, coordinator, and private container engine |
| `runtime/profiles.ts` | Profile revisions, inheritance, migration, and run snapshots |
| `runtime/profile-runtime.ts` | Runtime catalogs, connection checks, and configuration compiler |
| `runtime/hermes/extension/` | Managed Hermes allowlist middleware |
| `runtime/secrets.ts` | Restricted server-side credential storage |
| `runtime/credentials.ts` | Saved-credential metadata, adoption, rotation, and deletion |
| `components/credential-manager.tsx` | Saved credentials list and the per-agent quick switcher |
| `lib/control-client.ts` | Browser client for the persistent control API |
| `app/page.tsx` | Existing visual workspace plus runtime, skills, memory, files, and routines |
| `tests/control-service.test.ts` | Paid-inference-free persistent runtime integration tests |

The integration stays behind the gateway adapter and does not modify Hermes's reasoning loop. See the [Hermes programmatic integration guide](https://hermes-agent.nousresearch.com/docs/developer-guide/programmatic-integration) and [profile boundary documentation](https://hermes-agent.nousresearch.com/docs/user-guide/profiles).

## Verify

```bash
npm test
npm run typecheck
npm run lint
npm run build
npx playwright install chromium
npm run test:browser
```

The browser suite starts an isolated mock control service and the production app, and tests desktop and mobile editors. To use an existing Chromium install, set `OPEN_HARNESS_TEST_CHROMIUM` to its executable path. Python 3 is used for the policy middleware tests.

The deterministic suite sets `OPEN_HARNESS_MOCK=1` and uses no paid inference. Full acceptance additionally requires a running Docker daemon and model credentials configured in Settings. Verify real code repair, Chromium navigation and screenshots, cross-agent isolation, named handoffs, memory/skill reuse, background routines, steering, process-tree stopping, and approval behavior before relying on a new Hermes release or provider model.

## Troubleshooting

**`npm run dev` fails immediately.** Check your Node version first: the coordinator
imports `node:sqlite`, which needs Node 22.13 or newer. `nvm use` in this checkout
picks up `.nvmrc`. The `predev` guard reports this before anything else runs.

**Nothing in `.env` seems to apply.** `npm run dev` and `npm run harness:serve`
load `.env` if it is present. Other entry points do not — export the variables in
your shell, as shown under [Self-host with Docker Compose](#self-host-with-docker-compose).

**"Port 4317 is already in use."** Another coordinator is running. Stop it, or set
`OPEN_HARNESS_PORT` to a free port. `npm run harness -- doctor` reports whether a
coordinator is actually responding, as opposed to merely having state on disk.

**Check the whole setup at once.** `npm run harness -- doctor` verifies the Node
version, the port, Docker, the pinned Hermes image and desktop capability, and exits
non-zero if anything needs attention. Add `--json` to consume it from a script.

**An agent failed and the message is not enough.** The last lines the agent wrote to
stderr are included in the run's error. For more, `npm run harness -- doctor --json`
and the in-app **Download diagnostics** button (Workspace settings) capture the
coordinator's view. On Linux the service logs to the journal:
`journalctl --user -u open-harness.service -f`.

**A task is queued and never starts.** The coordinator runs at most one task per
agent, two you started yourself, and four counting anything agents delegate. A run
paused on an unanswered approval still holds its slot — answer or stop it from the
conversation it belongs to.

**I want to use the app without terminal commands.** Not in this beta. Desktop installers
build from source but are unsigned and untested, so they are not published; the supported
install is source or Docker Compose on Linux. Deterministic mock adapters are reserved for
the automated test suite and are not a user launch mode.

**Containers keep coming back after you quit.** Agent containers run with
`--restart unless-stopped`. Quit from the tray item or stop the coordinator with
Ctrl-C so it can stop them; if some were orphaned by an earlier hard kill, remove them
with `docker rm -f $(docker ps -aq --filter name=open-harness-)`.

## License and attribution

Open Harness is MIT licensed; see [LICENSE](LICENSE). Hermes Agent is also MIT licensed and remains an upstream dependency. Its pin and attribution are recorded in [`runtime/hermes/NOTICE.md`](runtime/hermes/NOTICE.md). Dependencies retain their own licenses.

</details>
