# Roadmap

Open Harness is pre-1.0 (currently `0.4.0-beta.1`). This document tracks feature
maturity and what's outstanding before a 1.0, not a scheduled feature list.

## Feature maturity

The default Rust application runs each named agent in a headless container on its assigned machine. The table below records the earlier TypeScript beta, including its desktop modes. The [native verification record](runtime/VERIFICATION.md) covers the current coordinator and workers.

| Feature | Status |
| --- | --- |
| Per-agent Docker container (default) | Most mature path. Container isolation is the primary security boundary; see [SECURITY.md](SECURITY.md). |
| Selected folders | Mature. Mounts named host folders with their configured read-only/read-write setting. |
| Direct computer access | Least mature. Deliberately trades container isolation for host-native capability (screen, accessibility, an existing desktop session). Has the least real-world testing of the three modes — see [`runtime/VERIFICATION.md`](runtime/VERIFICATION.md). |
| Self-hosted Docker Compose stack | Focused single-operator MVP implemented: combined dashboard/coordinator health, explicit remote-dashboard opt-in, graceful shutdown, and operations guidance. A clean live Compose pass remains a release gate. |
| Desktop app (Windows/macOS/Linux) | Deferred. Builds from source and the signed-release workflow exists, but no release secrets are provisioned and it is not part of the beta. |

## Before 1.0

- **Self-hosted MVP live acceptance.** Against a paid provider on 2026-09-25: a real file-writing task, filesystem isolation, process-tree stopping, restart recovery, container reaping, a named-agent handoff, a board task moved to Review by the agent itself, a scheduled routine, an approval round trip in both directions, and the first from-scratch build of the agent image (`runtime/VERIFICATION.md`). Still outstanding before calling the build MVP-ready: a clean Compose install from a packaged source release, and a backup and restore cycle.

- **Real-runtime verification.** The automated suite still runs against an explicitly mocked Hermes runtime (`OPEN_HARNESS_MOCK=1`). Real-runtime passes on 2026-09-21/22 covered credential storage, profile preparation, plugin loading, gateway startup, authenticated round trips to an OpenAI-compatible endpoint (directly and as a proxy for a first-party provider), stale-image detection via the image's runtime label, and the state-directory choice; they fixed six defects the mocked suite could not see. Two further passes on 2026-09-25 covered paid-provider inference, filesystem isolation, process-tree termination, crash recovery, and the whole coordination surface -- handoffs, task boards, routines and approvals -- and found ten more defects of the same kind, including four that each made every coordination tool silently absent. Real third-party MCP servers and Direct Computer Access remain unverified. Tracked in `runtime/VERIFICATION.md`.
- **Desktop CSP validation.** A Content-Security-Policy was recently defined for the Tauri webview; it needs a real `npm run desktop:dev` smoke test to confirm it doesn't break the dashboard before it ships in a signed release.
- **Release secret provisioning.** Signed desktop builds require code-signing and notarization secrets to be present in GitHub Actions; unverified from a source checkout.

## Deferred

The supported install is a local browser dashboard on Linux, run from source or through
Docker Compose. These are understood but deliberately not part of the beta:

- **macOS and Windows.** Long Unix socket paths use a directory descriptor on Linux and a
  private short path on macOS. Windows would need a named pipe or the HTTP control path.
  Docker Desktop cannot forward a Unix socket through a bind mount, so container coordination
  there needs the HTTP fallback. `.github/workflows/ci.yml` runs checks on all three platforms.
  The beta supports Linux.
- **Desktop installers and signed updates.** No code-signing, notarization, or updater keys
  exist. `desktop-release.yml` is `workflow_dispatch`-only and unverified.
- **Approvals decided by a guardian model.** `approvals.mode` is `smart`, so Hermes asks an
  auxiliary model whether a flagged command is safe instead of asking the operator, on the
  operator's own key. On a live check it approved `chmod 777` against a bind-mounted host folder
  without asking. `manual` gates only commands Hermes has already flagged and is what the
  dashboard's approval UI is for; the choice is open.
- **A hosted multi-operator service.** The Cloudflare/D1 surface was removed in `0.4.0`: its
  authentication was a single spoofable header with no per-user scoping, and it shipped inside
  the local build. Open Harness's trust model (see [SECURITY.md](SECURITY.md)) assumes one
  trusted operator; serving mutually-untrusted operators is a larger effort than anything here.
- **Reproducible agent image.** `runtime/hermes/Dockerfile` pins the Hermes commit but floats
  its apt and pip dependencies.
- **Retention.** `events`, `runs`, and `runner_commands` grow without bound; there is no
  pruning and no agent-deletion path that removes a container, profile, and history.
