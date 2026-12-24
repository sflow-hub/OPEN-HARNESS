# Self-hosting operations

Open Harness is designed for one trusted operator. Anyone who reaches an authenticated dashboard session has operator-level access to agents, files, and saved model credentials. Keep the default loopback publish unless an authenticated HTTPS reverse proxy protects every request.

The Compose stack runs the Rust coordinator, its dashboard, and a local headless worker. Each agent selects Hermes, Claude Code, Codex, OpenCode, Pi, or OpenHands. The worker launches each job in its own container. Allow at least 20 GB of free disk before the first agent-runtime build. Run `docker system df` to monitor disk use as images and job history accumulate. The configured model provider may charge for requests. Open Harness sends no product telemetry.

## Start and verify

From the source release directory:

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:4317/api/health
```

The health endpoint reports whether HTTP is ready. Check the container engine, prepare the harness images, and list your agents through the native CLI.

```bash
docker compose exec open-harness open-harness doctor
docker compose exec open-harness open-harness setup --all
docker compose exec open-harness open-harness agent list
```

Pass a harness name to `setup` to prepare only that image. Follow startup and worker logs with `docker compose logs -f open-harness docker`.

Default publish is loopback only (`127.0.0.1:4317`). The private container engine listens on a Unix socket volume shared with the app — never on TCP. The application process is UID/GID `1000:1000` and keeps its state directory mode `0700`.

## Bootstrap across the Compose bridge

The published port usually forwards requests from a Docker bridge address. Open the dashboard at `http://127.0.0.1:4317`. When prompted, enter the operator token printed by this command.

```bash
docker compose exec -T open-harness open-harness token
```

The dashboard establishes a signed session cookie. API callers send the operator token as a bearer credential. The local CLI can obtain a bootstrap token from a loopback peer connection with a matching loopback Host header.

## Authenticated HTTPS access

Keep port 4317 on loopback when the reverse proxy runs on the same server. Set these values in `.env`:

```dotenv
OPEN_HARNESS_LISTEN_ADDRESS=127.0.0.1
OPEN_HARNESS_PUBLIC_URL=https://agents.example.com
```

The proxy must preserve the public Host header. Use an edge authentication method compatible with the clients connecting through it. The browser uses its dashboard cookie. Remote workers need to send their machine bearer token and authenticate while unattended. The example binds Nginx to the server’s private operator VPN address (`10.8.0.1`) and passes application authentication headers through. Substitute the address on your VPN interface.

```nginx
server {
    listen 10.8.0.1:443 ssl;
    server_name agents.example.com;

    ssl_certificate /etc/letsencrypt/live/agents.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/agents.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4317;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 1h;
    }
}
```

Reload Nginx, then rebuild the Compose service so it receives the environment values:

```bash
docker compose up -d --build
```

The application image runs as UID/GID `1000:1000`. Its state directory is mode `0700`. The privileged `docker` sidecar listens only on the private Unix socket volume and sits on a separate Compose network from the dashboard. Never mount the control socket into an agent container or attach the dashboard service to the `runtime` network.

## State volume ownership

Compose runs `state-init` before the private engine. On a new volume it sets the `/data` directory owner to UID and GID 1000 and mode `0700`. It preserves files and permissions inside the directory. A nonempty volume with a different owner stops initialization and reports the mismatch. For a restore, use an archive that preserves the original numeric ownership.

The directory containing the private engine socket uses owner `0:1000` and mode `0710`. This lets the coordinator reach the socket on rootless engines that create the volume with mode `0700`.

These examples use the Compose project name `open-harness`. The engine stores its own files in `harness-docker`.

## Update

Back up first. Unpack the new source release in a separate directory or update the Git checkout, then start the new version with the same Compose project name.

```bash
docker compose down
# Switch here to the new release directory.
docker compose up -d --build
docker compose ps
```

Database migrations run when the coordinator starts. Existing SQLite state, credentials, profiles, and the private container engine remain in named volumes.

To roll back, stop the stack and restore the backup taken before the update into empty volumes, then start the previous release. Do not run older code against a state volume that has already been opened by a newer release.

## Backup and restore

Stop the stack before copying its volumes so SQLite and Docker data are consistent:

```bash
docker compose down
docker run --rm -v open-harness_harness-data:/source:ro -v "$PWD":/backup alpine tar -czf /backup/open-harness-data.tgz -C /source .
docker run --rm -v open-harness_harness-docker:/source:ro -v "$PWD":/backup alpine tar -czf /backup/open-harness-docker.tgz -C /source .
docker compose up -d
```

The data archive contains the database, credentials, agent profiles, and working files. Protect it like a password vault. The Docker archive avoids rebuilding pinned agent images but can be omitted when storage is limited.

Restore only into a stopped stack with empty destination volumes:

```bash
docker compose down
docker volume create open-harness_harness-data
docker volume create open-harness_harness-docker
docker run --rm -v open-harness_harness-data:/target -v "$PWD":/backup alpine tar -xzf /backup/open-harness-data.tgz -C /target
docker run --rm -v open-harness_harness-docker:/target -v "$PWD":/backup alpine tar -xzf /backup/open-harness-docker.tgz -C /target
docker compose up -d --build
```

If the destination volumes already contain data, move or archive them first rather than merging two installations.

## Day-one limits

- Compose requires Linux containers. The native host targets Linux and macOS; Windows hosts can run the Linux binary under WSL2.
- Automated release smoke covers health, non-loopback bootstrap denial, and token-authenticated bootstrap. Full multi-arch engine gates and paid-provider inference are separate.
- The privileged engine uses the upstream DinD entrypoint and its cgroup preparation. The socket has group 1000 and is shared exclusively with the non-root coordinator.
