# Open Harness

## Start here on Mac and iPhone

[Set up Open Harness on Mac and iPhone](docs/MAC_IPHONE_SETUP.md). On your Mac, continue with ChatGPT and start your first chat. To pick it up on your iPhone, choose **Continue on iPhone**, then **Find my Mac** on the phone. Check the matching numbers before pairing. Nearby access works on the same private network. Public downloads require a signed Mac release and an approved iPhone invitation.

## Native headless application

Open Harness is a local-first workspace for named agents. One Rust executable serves the operator dashboard and HTTP API, schedules jobs in SQLite, and supervises a headless worker. You can create agents, submit work, follow results, and administer the service entirely from the command line. Closing the dashboard or terminal leaves submitted work with the coordinator.

Each agent selects **Hermes**, **Claude Code**, **Codex**, **OpenCode**, **Pi**, or **OpenHands**. Local and paired workers use the same adapters. A run receives piped input and output, its saved profile revision, an explicit tool policy, and its own container. Each agent keeps private files across runs. Profiles can also mount selected folders. The native service converts earlier desktop and direct-access profiles to headless container settings.

### Run the native application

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

For headless API access, `open-harness api GET /v1/runs` prints JSON. For requests with a body, pipe JSON to `open-harness api POST /v1/runs --stdin`. `open-harness doctor` checks the local service and container engine. The dashboard and API bind to loopback by default.

### Native source and verification

| Directory | Responsibility |
| --- | --- |
| `runtime/native/src/` | Service lifecycle, host and token authentication, SQLite, queue, profiles, pairing and operator CLI |
| `runtime/native/src/dashboard/` | Server-rendered operator views and forms |
| `runtime/native/src/workspace/` | Teams, boards, tasks, handoffs and schedules |
| `runtime/rust-runner/` | Headless harness execution, isolated mounts, control messages and delivery recovery |
| `runtime/agent-tools/` | Managed Rust tools inside the Hermes worker |
| `runtime/hermes/` | Pinned upstream Python gateway and tool-policy integration |

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

Runtime evidence and test conditions are recorded in [the verification log](runtime/VERIFICATION.md). Open Harness is MIT licensed, independent software. See the [license](LICENSE) and [Hermes attribution](runtime/hermes/NOTICE.md).

## TypeScript release

> **Public beta:** `v0.4.0-beta.1` targets one trusted operator running Open Harness in Linux Docker containers and using it from a local browser. Docker Desktop is the Mac/Windows deployment path; published images and final Docker/browser acceptance are still pending. Physical Mac/Windows hardware checks and signed desktop installers are outside the MVP release gates; see [ROADMAP.md](ROADMAP.md). Model-provider requests can incur charges, and Open Harness sends no product telemetry.

Open Harness is an MIT-licensed, local named-agent workspace inspired by Grok Bot. Each named agent runs as a persistent Hermes worker behind a loopback-only Node.js control service. The browser is a client: closing it does not cancel active work.

This is independent software and is not affiliated with xAI or Nous Research.

## Runtime

- Node.js 22.13+ control service with SQLite state and replayable events
- Hermes `v2026.9.11`, pinned to commit `939e45c91d751fadd94dcd1b873ac3cb44846213`
- One execution container per agent, with an optional persistent desktop service on a Linux runner
- Outbound-only runners for paired Linux computers, VPSs, and user-owned servers
- A shared project directory mounted into every agent container
- Two concurrent top-level runs and four total executions, including delegated subagents
- Durable routines, approvals, memories, skills, sessions, handoffs, and crash recovery
- Persistent project boards with editable stages, agent-owned tasks, collaborators, filters, checklists, comments, and linked run history
- Multi-team agent organization with scoped collaboration and optional unassigned agents
- Group conversations with selected agent replies, scoped messaging, and durable history
- Reviewed workflows with test evidence, skill publishing, calendar schedules, and authenticated webhook triggers
- Phone pairing, optional Web Push, desktop supervision, and opt-in shared team browser sessions
- Local timing measurements and operator-reviewed task outcomes

The host home directory, Docker socket, and other agents' private directories are not mounted. Containers provide the filesystem boundary; Hermes execution guards still apply inside it.

See [Working with persistent teammates](docs/TEAMMATE_WORKFLOWS.md) for the complete workflow and [private always-on server setup](deploy/private-server/README.md) for phone access through a private HTTPS network. These features require an online execution host; this project does not provision a managed cloud service. New desktop and push features still need real-host and real-device acceptance as recorded in [verification](runtime/VERIFICATION.md).

## Install

### Start on your computer

1. Install Docker with Linux containers and Compose. On Mac or Windows, open Docker Desktop once to finish setup. Allow about 40 GB of free space for the first source build, including temporary Docker layers.
2. Download **Code → Download ZIP** from this repository, extract the whole folder, and open **Start Open Harness.command** on Mac or **Start Open Harness.cmd** on Windows. On Linux, double-click **Start Open Harness.desktop** in the extracted folder. Choose **Use a model on this computer** to download Atlas for local CPU use (about 2.5 GB), or **Use my own model provider**.
3. Leave the launcher open while it builds the dashboard and opens your browser. Follow setup to prepare the agent runtime, connect a model and verify that your first agent can write a file. Allow tens of minutes for the first runtime build. Hosted model calls use your provider's account.

The launcher can also open a packaged release with pinned images. For operating-system prompts and startup recovery, see [Local browser installation](docs/LOCAL_BROWSER.md).

### Ask an agent to improve your dashboard

Open **Assistant → Improve my Open Harness**, choose a local agent, and describe your change. Try *“Change the Assistant heading to ‘How can I help?’”* The agent edits a separate copy of the browser dashboard source using its file permissions. Open Harness builds the edited interface and shows the changed files. **Download source patch** saves the edit for your own checkout. **Preview dashboard** opens it with an empty offline workspace. **Apply on this computer** opens the approved version with your workspace and conversations. Reopen the dialog and choose **Undo this change** to restore the previous version.

**Open original dashboard** is always available at `/?original=1`, including when a custom interface fails to render. Each change is local to this installation. The editable source covers interface text, components, interactions and styles. Coordinator code, dependencies and other installation changes use the repository's usual development and release process. The current installation keeps the revisions in its state directory. A full data-volume backup includes them.

### Run from source

```bash
git clone https://github.com/sflow-hub/OPEN-HARNESS.git
cd OPEN-HARNESS
npm ci
npm run harness:setup
npm run dev
```

Open `http://localhost:3000`. `npm run dev` starts Docker if it is installed, the persistent control service, and the dashboard. Closing the browser does not stop active work; stopping the control service does.

`npm run harness:setup` builds the pinned agent runtime image. Allow tens of minutes and about 40 GB of free Docker storage for the first build. If you already have a matching image, export `OPEN_HARNESS_HERMES_IMAGE` with its local tag and run `npm run harness:doctor` to check it before starting the coordinator.

### Self-host with Docker Compose

For manual startup from an extracted source copy, run this command from that folder:

```bash
docker compose up -d --build
```

Compose starts the dashboard, coordinator, a private Docker engine for agent containers, and persistent data volumes. Open the dashboard with the launcher's one-use pairing link; a plain visit to `http://localhost:3000` needs pairing first. Manual source startup and pairing are described in [Self-hosting operations](docs/SELF_HOSTING.md). No host Node or Python installation is required. By default the dashboard listens only on this computer. For remote access, keep it on loopback behind an authenticated HTTPS reverse proxy, set `OPEN_HARNESS_PUBLIC_URL=https://agents.example.com/api/local`, and explicitly set `OPEN_HARNESS_ALLOW_REMOTE_DASHBOARD=1` only after proxy authentication works.

The workspace shows agents, conversations, files, credentials, runtime status, routines, teams, and task boards. Turning off **Workspace settings → Advanced features** hides teams, group conversations, task boards, and MCP connections, for a simpler workspace. Computer settings remain available; reservations and resource limits are advanced options. Routines stay visible either way, because the coordinator runs them whether or not the view is shown.

Mac and Windows browser launchers and Docker Desktop requirements are documented in [Local browser installation](docs/LOCAL_BROWSER.md). Prebuilt release publication and final per-architecture Docker/browser acceptance are still pending. Host-specific Docker Desktop integration remains unverified and is tracked separately from MVP acceptance.

See [Self-hosting operations](docs/SELF_HOSTING.md) for remote-access requirements, health checks, updates, diagnostics, and stopped-stack backup and restore.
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

**Credentials** in the left menu (also **Settings → Saved credentials**) manages saved keys and ChatGPT sign-ins. Give an API key a name, provider, and optional default model and API endpoint. Available models load from that provider using your key, or you can enter an exact model ID; Open Harness derives a stable reference behind it, so you can keep several keys for the same provider and rotate a value without touching any agent. The list shows where each credential is used, when it was last used, and a keyed fingerprint that identifies a value without revealing it. Deleting a credential that agents still reference names those agents first and offers to move them to another one. Credentials persist until you delete them.

For **Codex (ChatGPT OAuth)**, choose **Sign in with ChatGPT**, then **Continue with ChatGPT** and authorize Open Harness in your browser. Select an account model and save and test it. This is separate from the OpenAI API-key provider; your ChatGPT plan's model availability and usage limits apply. Setup, workspace settings, and each agent's model picker offer the same flow. If a remote computer or VM cannot receive the loopback callback, the sign-in panel accepts its complete callback address privately. A sign-in does not replace the active workspace model until its model test and save succeed.

OAuth access, refresh, and ID tokens stay in the coordinator's OS vault or restricted credential file. A scoped bridge carries each active agent's Responses requests through the coordinator; agents, runners, browser storage, diagnostics, and ordinary exports never receive the OAuth session. Refresh is serialized for each saved sign-in, including when several agents use it. **Reconnect** renews a session; deleting it attempts OpenAI revocation and reports if remote revocation was not confirmed. Disconnecting a shared sign-in stops further model requests that use it. Verified client-registration metadata and the opaque host identifier are retained for reauthorization. Authentication follows the [OpenAI open-source sign-in flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in).

Switch an agent’s model and credential from the chip on its card or in its conversation header, or from **Agent settings → Model**. Every saved credential is available to every agent, including credentials for other providers. Select a key, choose the model, then apply the pair. Multiple agents can share a key while using different models. Credential defaults only seed new selections; editing a default does not change existing agent choices. A task already running keeps its original configuration, and the change applies to that agent’s next task. Choose **Use workspace default** to follow the workspace again.

## Agent settings

Use the settings icon on any agent card, or **Agent settings** in a conversation header. The tabs cover identity, computer assignment, model selection, custom instructions, and expandable tool/connection switches. The panel fills the screen on phones and supports keyboard navigation.

**Tools & connections → Workspace access** sets what an agent may do in Open Harness itself, through its tools. Every agent can work its own and unassigned task cards. Each of these is off until you turn it on, and takes effect from the agent's next run:

- **Projects**: create projects and change their name, details, stages and archive state.
- **Routines**: see, edit, pause, resume, run now and delete its own routines.
- **Teams and agents**: see its teams and its teammates' names, roles and status.
- **Runs and conversations**: see its own runs and the work it delegated, read results, and stop them.

Deleting projects, sharing folders, and choosing when tasks start automatically stay with a person. **Change other agents' cards** and **Start other agents' tasks** sit in the same section.

## Folders

By default an agent sees only its private files and Shared files. Open **Folders** to list host folders and choose, for each agent, No access, Read only, or Read and write; those folders are mounted at `/workspace/folders/<name>` in every task and chat, and the agent is told where they are. A project can share its own folders too, for that project's tasks only. The whole disk, your home folder, the Open Harness data folder, and the Docker socket's folder can never be shared.

### Chat responsiveness

Choose **Reply only** in the chat composer for questions that can be answered from
the conversation. That message keeps its conversation history and runs with tools
and MCP connections disabled. Leave it off for file work, web research or actions.
The choice is fixed while its task runs and does not change the agent's saved tools.

For local private agents without a desktop, `OPEN_HARNESS_PREWARM=1` prepares at
most one clean runtime after a completed task. The next task reuses it only when
its profile, model, credentials, mounts, image and connection grants still match.
Unused preparation expires after five minutes; `OPEN_HARNESS_PREWARM_TTL_MS` can
set a lifetime from 1,000 to 300,000 milliseconds. Set these in `.env` when using
`npm run dev` or `npm run harness:serve`, or export them when starting the
coordinator directly. Model response time still depends on the provider and task.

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

Each agent runs in a private container. Open **Agent settings → Computer** to enable a **Private agent desktop** on a Linux computer with Docker. Then enable **Desktop control** in **Tools** and save. It has its own apps and login sessions; it cannot operate your signed-in host desktop. On Mac and Windows, the Compose browser installation supplies the Linux environment through Docker Desktop; a separate Linux runner is optional. Shared workspace files remain available to agents on the same runner. **Selected folders** exposes the named host folders with the read-only or read-write setting chosen for each. Native selected-folder execution requires the coordinator or runner and Docker to share a Linux kernel. On Mac or Windows, use the Compose browser installation and explicitly export folders to its Linux services.

Legacy **Direct computer access** and **Existing desktop** profiles remain readable but cannot start tasks, probes or transfers until converted in Computer settings. Docker is required; there is no unrestricted native fallback. Stop any older runner process and install the updated runner before continuing work.

Open **Computer** in the agent header for **Desktop** and **Terminal**. **Take control** stops the agent's execution container before enabling your input. **Hand back and continue** stops your shell jobs and creates a follow-up task that inspects the current state; **Hand back, don’t continue** starts no follow-up, while queued or scheduled tasks may run. Chromium remains running during these ownership changes, including the current document and unsaved forms. The human terminal uses the agent's private HOME, workspace and installed tools. Only the current controller can open it; opening it grants no terminal tools to the agent. In an authenticated shared workspace, read-only viewers see the machine, current controller, control time and agent activity; they cannot see desktop frames or terminal content or take control.

New agents start with **Terminal & processes** disabled. The workspace owner can grant it persistently after reviewing the workspace, shared folders and network scope. Existing saved grants remain valid. Revocation immediately blocks new work and stays **Revocation pending** until the assigned machine confirms cleanup, including after a disconnect or restart. Code execution and MCP tools have separate grants. Terminal access can run programs and reach the network; this switch is not a general program-execution sandbox.

Continuous desktops require runtime contract 11 and an updated Linux Docker runner. Upgrade while idle and rebuild with `npm run harness:setup`, then regenerate/install the runner. Existing Chromium data moves into a desktop-owned directory only after its old container is stopped. The original is archived at `computers/<resource>/legacy-browser-source`, with a filtered recovery copy in `legacy-browser-backup`; both are outside agent execution mounts. Migration records completion only after those copies are verified. Interrupted or ambiguous migrations stop safely and preserve the available copies. Agent processes cannot read the old browser data through their private HOME or write the managed browser directory and its startup files. Browser downloads are copied through a bounded exchange into the initiating agent's `downloads` folder; uploads are staged from its private `exchange` folder. Opted-in teammates share browser logins with exclusive ownership. Changing the agent using a shared desktop clears staging and opens a fresh page; handing the same agent between human and agent preserves its live page.

Independent agents may share a runner up to its configured capacity. A disconnected runner finishes work already admitted and buffers results until the coordinator returns; new work remains queued. Moving an agent includes its managed private files, memory, skills and dedicated browser login sessions. The browser closes normally before export; the bundle is encrypted for the destination and every checksum is verified before import. Both runners must be updated. Managed files retain their 20 MB limit, and files plus saved browser data must fit within 50 MB. Source data remains recoverable, including after a failed move; moving an agent does not sign out its preserved source browser. Team-shared browser accounts cannot move with an individual agent.

Profiles are authoritative in SQLite. Each save creates a revision; active work keeps its original revision, and queued work snapshots the latest profile when it starts. Workspace model changes affect inheriting agents only. Disabling instructions preserves their text. Failed saves keep your draft, and conflicting saves ask you to reload the winning revision.

Tool choices compile into an explicit allowlist, including an empty list when everything is off. Newly discovered tools start disabled. The managed Hermes extension filters model-visible tools and rejects disallowed dispatch, including tools called from code and temporary subagents. Named handoffs use the recipient's profile. Terminal can still run programs that read files or access the network; switches do not add filesystem or network isolation.

MCP connections use inline configuration and a real initialize/tools-list handshake inside the agent container. Cached inventories are labeled unavailable until rechecked. The model picker queries the selected provider with the selected credential, without starting Hermes; custom model IDs remain editable if discovery is unavailable. Saved credentials are references, and only selected secrets are placed in the next run's environment.

After changing the adapter or policy extension, rebuild with `npm run harness:setup`. Existing containers must use that new image and its read-only managed-policy mount before real-runtime verification.

## Capabilities and controls

Hermes supplies terminal and process execution, code editing, filesystem search, web and browser tools, memory, session recall, skills, context compression, and temporary subagents. Open Harness adds:

- persistent run creation, inspection, replay, steering, stopping, and approval resolution
- task launches that use the existing agent queue, move successful work to Review, and preserve every attempt for approval or revision
- streamed messages, commands, tool results, failures, and handoff activity
- named-agent delegation through an authenticated agent-scoped MCP server and private Unix socket
- group chats that put you and several agents in one server-side conversation, where agents post to and read a durable per-recipient message inbox without blocking a turn, and delegation results return to that inbox asynchronously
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

**I want to use the app without terminal commands.** The product-experience candidate includes signed-desktop packaging, image-manifest downloads, and native mobile source clients. Published signed installers and physical-platform acceptance are still release gates; the supported beta install remains source or Docker Compose on Linux. Deterministic mock adapters are reserved for
the automated test suite and are not a user launch mode.

**Containers keep coming back after you quit.** Agent containers run with
`--restart unless-stopped`. Quit from the tray item or stop the coordinator with
Ctrl-C so it can stop them; if some were orphaned by an earlier hard kill, remove them
only after checking their `open-harness.state` label and mounts against this workspace. Another workspace may share the daemon; use the coordinator’s stop command for normal cleanup.

## License and attribution

Open Harness is MIT licensed; see [LICENSE](LICENSE). Hermes Agent is also MIT licensed and remains an upstream dependency. Its pin and attribution are recorded in [`runtime/hermes/NOTICE.md`](runtime/hermes/NOTICE.md). Dependencies retain their own licenses.


## Complete product experience candidate

The working implementation adds a primary assistant inbox, durable setup verification, responsibilities, scoped Google Workspace/GitHub actions, workflow drafts and repairs, latency measurements, controlled desktop streaming, authenticated shared workspaces, model usage/billing contracts, encrypted migration and native mobile clients. Existing local-owner installations and advanced agent views remain supported. No production cloud provider has been selected or provisioned.

Implementation and remaining work: [product status](docs/PRODUCT_IMPLEMENTATION_STATUS.md). Deployment configuration: [control-plane guide](deploy/control-plane/README.md) and [operations/recovery](deploy/control-plane/OPERATIONS.md). Native source: [mobile client](apps/mobile/README.md). Live quality, performance and release gates: [experience acceptance](docs/EXPERIENCE_ACCEPTANCE.md). Automated fixture results do not establish model quality or deployment/device acceptance.

### Named credentials and API access

Use **Credentials** in workspace navigation to save named model keys, API accounts,
and generic OAuth2 connections. Model settings include searchable dropdowns and
inline credential creation. Agent settings can map fields to MCP servers or grant
selected API origins to the authenticated API tool. See [Credentials and API access](docs/CREDENTIALS.md)
for OAuth setup, encrypted storage, and encryption-key backup requirements.

Per-agent harness selection and private machine uploads are described in [Harnesses and files](docs/HARNESSES.md).
