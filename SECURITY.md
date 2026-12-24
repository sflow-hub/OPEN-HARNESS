# Security

## Trust model

Open Harness is a single-operator service. The operator can create runs, configure credentials, share workspace folders, and manage every agent. Each named agent runs headlessly in a container. Its worker receives the credentials referenced by the saved run profile.

The native service binds to loopback by default. Issuing an operator token through `/v1/bootstrap` requires a loopback socket peer and loopback Host, or an existing operator bearer credential. The optional dashboard uses a signed, HTTP-only session cookie and checks form mutations. Proxies must protect the dashboard and preserve the external Host. A paired worker gets its own revocable credential and RSA public key. Agent coordination uses a credential scoped to one agent and run, verified against the saved tool grants.

An operator can grant a worker permission to launch a particular named agent. Each launch, status report, and reattachment requires the assigned machine identity and its current agent grant. The terminal client uses an owner-only Unix socket. Moving an agent invalidates its previous launch grant and ChatGPT plan binding.

ChatGPT registration and refresh credentials live in the worker's private state, outside the agent workspace. A plan run receives a short-lived credential through the Codex app-server protocol. Claude Code handles its own login in a terminal home scoped to the agent's current launch grant. A replacement grant starts with a fresh home, including when the agent returns to a previous machine. The Docker TTY carries Claude's input and output directly to the operator. The coordinator records session lifecycle and excludes terminal contents from its event history. Protect full worker-state backups as credentials.

## Isolation boundaries

**Per-agent containers** (the default): each agent runs in its own Docker container. The host home directory, the Docker socket, and other agents' private directories are not mounted into it. The container is the filesystem boundary; Hermes's own execution guards apply inside it. Filesystem isolation and process-tree termination on stop are part of the security surface we care most about getting right — if you find a way to escape a container or to leave orphaned processes running after a stop, that's a security bug, not just a correctness bug.

**Selected folders**: mounts only the host folders an operator names into the container, honoring the read-only/read-write setting chosen for each. A folder mounted read-write is fully writable by that agent.

**Self-hosted Docker Compose.** The privileged Docker-in-Docker service owns the private engine. The coordinator connects through a shared Unix socket. Agent containers receive only their managed paths, the shared workspace, and any folders selected by the operator. Protect the engine, state volumes and backups as operator-level assets.

## The Hermes pin

Open Harness vendors a specific pinned commit of [Hermes Agent](https://github.com/NousResearch/hermes-agent) (currently recorded in [`runtime/hermes/NOTICE.md`](runtime/hermes/NOTICE.md)) into its own container build, and does not modify Hermes's reasoning loop. A vulnerability in Hermes itself, independent of how Open Harness integrates it, should also be reported upstream to Nous Research. We aim to bump the pin promptly once a fix lands upstream; a report here that turns out to be purely a Hermes issue will still get triaged and forwarded, not dropped.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through [GitHub Security Advisories](https://github.com/sflow-hub/OPEN-HARNESS/security/advisories/new) for this repository, rather than as a public issue. We'll acknowledge receipt and work with you on a fix and disclosure timeline before any public detail is published.

Reports in scope include bypassing the bootstrap or session checks, escaping an agent container, leaving agent processes running after a confirmed stop, exposing credentials through logs or exports, and allowing a worker or agent to act on another agent’s run.

An operator who grants a read-write folder gives the agent permission to change its contents. Open Harness assumes one trusted operator per workspace.

## Supported versions

Open Harness is pre-1.0. We patch `main` and the latest tagged release; older tags are not backported.
