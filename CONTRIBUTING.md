# Contributing

## Setup

See the README's [Develop from source](README.md#develop-from-source) section. In short:

```bash
npm ci
cargo build -p open-harness
npm run harness:doctor
npm run harness:setup
npm run dev
```

Rust 1.89+ is required for the native `open-harness` binary (dashboard, coordinator, and local worker). Node.js 22.13+ remains required for the earlier TypeScript unit/browser suites and for vinext-based Playwright runs. Docker is required for anything beyond the mock runtime. The supported native host is Unix (Linux/macOS); on Windows use WSL rather than a quiet Node fallback.

`npm run dev` / `npm run start` / `npm run build` / `npm run harness*` invoke the Cargo binary. They do not start the legacy Node coordinator.

## Before opening a pull request

Run the verification suite that matches what you changed:

```bash
npm test
npm run typecheck
npm run lint
cargo test -p open-harness -p open-harness-runner
cargo build -p open-harness --release
```

The deterministic Node suite sets `OPEN_HARNESS_MOCK=1` and makes no paid inference calls. It does **not** require building Tauri or staging desktop sidecars. If your change touches container lifecycle, runner pairing, or anything else the mock runtime doesn't exercise, also run the real-runtime checks described in [`runtime/VERIFICATION.md`](runtime/VERIFICATION.md) with Docker running and a real model provider configured, and say what you verified in your PR description.

Playwright coverage (`npx playwright install chromium && npm run test:browser`) still builds the earlier vinext UI (`build:ui`) against the Node mock control service. Native embedded-dashboard browser coverage is not the day-one gate.

## Security-relevant changes

If your change touches authentication, the bootstrap token, container isolation, runner pairing, or credential storage, call that out explicitly in the PR description — these get reviewed more carefully than typical changes. Please don't open a public issue or PR for a suspected vulnerability; see [SECURITY.md](SECURITY.md) instead.

Compose publishes loopback only by default. Bootstrap across a bridge requires the operator token from `docker compose exec open-harness open-harness token` (paste into the dashboard) or a network arrangement that genuinely preserves loopback. Do not trust forwarded headers.

## Style

- Keep changes minimal and scoped to the problem at hand; this codebase favors dense, direct code over added abstraction.
- Match the existing code's style in the file you're editing rather than introducing a new convention.
- Comments should explain *why*, not *what* — only add one where the reasoning genuinely isn't obvious from the code.

## Pull requests

Describe what changed and why, not just what. Link an issue if one exists. CI (`.github/workflows/ci.yml`) runs the Node suite on Ubuntu/macOS/Windows, native Cargo + Tauri debug builds on Linux/macOS, and Playwright on Ubuntu; a PR won't be merged with it red.
