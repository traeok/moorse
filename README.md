<p align="center">
  <img src="docs/banner.jpg" alt="moorse">
</p>

One screen for a self-hosted machine: its vitals, every container on it, and
the services you care about. Start, stop and restart containers, read their
logs, and jump to their web interfaces.

![moorse showing two machines, sixteen containers and eleven services](docs/screenshot.jpg)

Built to sit behind `tailscale serve`, so each machine's dashboard lives at
`https://<machine>.<tailnet>.ts.net` and is reachable only on your tailnet.

- **Vitals** for CPU (per-core load and temperature), GPU, memory, network and
  disks, sampled every two seconds with a one-hour history
- **Containers** with state, health, CPU, memory, network sparklines, live logs,
  and one-click open, restart, stop and start
- **Services** checked over HTTP or TCP, with recent history drawn as Morse
  (dot for up, dash for down)
- **Multi-machine** view, [side by side](docs/screenshot-machines.jpg) or one at
  a time, each read from a moorse running there
- **No database, no accounts, no telemetry.** One process, one optional YAML
  file, and in-memory history (plus a small state file once [alerts](#alerts)
  are enabled)

Includes a [light theme](docs/screenshot-light.jpg) and a responsive layout for
tablets and phones.

## Quick start (Linux)

Download [`compose.yaml`](compose.yaml) (uses `ghcr.io/traeok/moorse:latest`)
and start it:

```bash
curl -LO https://raw.githubusercontent.com/traeok/moorse/main/compose.yaml
docker compose up -d
```

The dashboard is now on `http://127.0.0.1:7070` with zero configuration. To
publish it on your tailnet with HTTPS:

```bash
sudo tailscale serve --bg 7070
```

Want to try it first on made-up data? With [Bun](https://bun.sh):

```bash
bun install && bun run build && bun run start:demo
```

## On a Mac

Docker on macOS runs inside a Linux VM, so a containerized moorse reports the
VM's vitals instead of the Mac's. Run it natively — it detects Docker Desktop,
OrbStack and Colima sockets automatically.

With [Homebrew](https://brew.sh):

```bash
brew install traeok/tap/moorse
brew services start moorse
```

The dashboard is on `http://127.0.0.1:7070` (publish with
`tailscale serve --bg 7070`). Config lives in `$(brew --prefix)/etc/moorse/moorse.yaml`,
secrets in `$(brew --prefix)/etc/moorse/.env`, and logs in
`$(brew --prefix)/var/log/moorse/moorse.log`. For CPU temperature and GPU
metrics on Apple Silicon, also install [macmon](https://github.com/vladkens/macmon)
(`brew install macmon`).

**Without Homebrew:** download the `darwin-arm64` or `darwin-x64` tarball from
[GitHub Releases](https://github.com/traeok/moorse/releases), extract `moorse`
into your `PATH` (e.g. `~/.local/bin/moorse`), and run:

```bash
moorse service install
```

This creates `~/.config/moorse` and registers a LaunchAgent that starts at
login. Manage it with `moorse service status | restart | stop | uninstall`.

### Keeping the dashboard in Docker on a Mac

Run native moorse as an agent and point a Dockerized dashboard at it. Add a
token to the Mac's `.env` and restart the service:

```bash
(umask 077; echo "MOORSE_AGENT_TOKEN=$(openssl rand -hex 32)" >> "$(brew --prefix)/etc/moorse/.env")
brew services restart moorse
```

Put the same token in the dashboard's `.env` as `MAC_AGENT_TOKEN`, add the Mac
to `config/moorse.yaml`:

```yaml
machines:
  - id: mac
    url: http://host.docker.internal:7070
    token: ${MAC_AGENT_TOKEN}
```

and run the container without the Docker socket or host mount:

```yaml
services:
  moorse:
    image: ghcr.io/traeok/moorse:latest
    env_file: .env
    ports:
      - 127.0.0.1:7071:7070
    volumes:
      - ./config:/config
```

## Configuration

Everything is optional. Copy [`config/moorse.example.yaml`](config/moorse.example.yaml)
to `config/moorse.yaml` (or the Mac config path above) and edit it. Changes
reload automatically on save; invalid edits are logged and ignored.

### Containers

Add labels to containers, or set the same keys under `containers.overrides` in
`moorse.yaml` (which wins over labels):

```yaml
services:
  jellyfin:
    image: jellyfin/jellyfin
    labels:
      moorse.name: Jellyfin
      moorse.url: https://jellyfin.your-tailnet.ts.net
      moorse.icon: di:jellyfin
      moorse.group: Media
```

| Label            | What it does                                                                         |
| ---------------- | ------------------------------------------------------------------------------------ |
| `moorse.name`    | Display name                                                                         |
| `moorse.url`     | Link target (full URL with scheme; defaults to first published TCP port)             |
| `moorse.icon`    | `di:<name>` from [dashboard-icons][di], an `https://` URL, or a `config/icons/` file |
| `moorse.group`   | Group name                                                                           |
| `moorse.hide`    | `"true"` hides the container                                                         |
| `moorse.updates` | `"false"` skips image update checks                                                  |
| `moorse.alerts`  | `"false"` mutes alerts for this container                                            |

[di]: https://github.com/homarr-labs/dashboard-icons

### Services

Watch any HTTP or TCP endpoint, container or not:

```yaml
services:
  - name: Home Assistant
    url: https://home.your-tailnet.ts.net
    group: Home
  - name: Router
    url: https://192.168.1.1
    insecure: true # self-signed certificate
    interval: 1m
  - name: NAS shares
    tcp: nas.lan:445
```

HTTP checks pass on status `< 400` (or `expect`). Checks run from the host
network, so `127.0.0.1` and LAN names resolve normally.

### Permissions

By default, anyone who can open the dashboard can control containers. Restrict
actions to specific Tailscale users (read from `tailscale serve` headers), or
set `actions.enabled: false` for read-only mode:

```yaml
actions:
  allow:
    - you@example.com
```

### More machines

Run moorse on each machine. On remote machines, set `MOORSE_AGENT_TOKEN` in
`.env`, restart, and publish with `tailscale serve --bg 7070`:

```bash
echo "MOORSE_AGENT_TOKEN=$(openssl rand -hex 32)" >> .env
docker compose up -d
```

Then add them to your main dashboard's `moorse.yaml` (with `NAS_AGENT_TOKEN` in
its `.env`):

```yaml
machines:
  - id: local
  - id: nas
    url: https://nas.your-tailnet.ts.net
    token: ${NAS_AGENT_TOKEN}
```

The agent API stays disabled until `MOORSE_AGENT_TOKEN` is set. Machines do not
need to run the same version of moorse.

![Two machines side by side with the services next to them](docs/screenshot-machines.jpg)

### Alerts

Send down/recovery push notifications through a self-hosted [ntfy](https://ntfy.sh)
server:

```yaml
alerts:
  ntfy:
    url: https://ntfy.your-tailnet.ts.net
    topic: moorse
    token: ${NTFY_TOKEN}
  link: https://server.your-tailnet.ts.net
```

| What      | Down when                                                           | Back when                               |
| --------- | ------------------------------------------------------------------- | --------------------------------------- |
| Machine   | Agent unanswered for 1m (`offlineAfter`)                            | It answers                              |
| Docker    | Unanswered for 30s                                                  | It answers                              |
| Container | Non-zero/OOM exit (not `docker stop`/`kill`), crash-loop, unhealthy | Up for 30s, stopped cleanly, or removed |
| Service   | Two consecutive check failures                                      | A check succeeds                        |

Mute per machine (`alerts: false` or `alerts: { mute: [backup-*] }`), per
service (`alerts: false`), or per container (`moorse.alerts: "false"`). Open
alerts and queued deliveries are saved to `alerts-state.json` next to the config
file (override with `MOORSE_STATE` if `/config` is mounted `:ro`).

To get alerted when the main machine itself goes down, run ntfy off-box (e.g. a
small cloud box on your tailnet) and have a second moorse watch it with
`alerts: { containers: false }`.

### Environment

| Variable             | Default                       | Meaning                                        |
| -------------------- | ----------------------------- | ---------------------------------------------- |
| `MOORSE_HOST`        | `127.0.0.1`                   | Listen address                                 |
| `MOORSE_PORT`        | `7070`                        | Listen port                                    |
| `MOORSE_CONFIG`      | `config/moorse.yaml`          | Config file (`/config/moorse.yaml` in Docker)  |
| `MOORSE_STATE`       | next to config file           | Alerts state file path                         |
| `MOORSE_HOST_ROOT`   | empty                         | Host `/` mount inside Docker                   |
| `DOCKER_HOST`        | `unix:///var/run/docker.sock` | Engine API (`unix://`, `tcp://`, `http://`)    |
| `MOORSE_AGENT_TOKEN` | empty                         | Enables agent endpoints for another moorse     |
| `MOORSE_TRUST_PROXY` | off                           | Trust Tailscale identity headers from any peer |
| `MOORSE_DEMO`        | off                           | Serve made-up demo data                        |

## Security

moorse controls containers, so treat access to it like access to the Docker
socket:

- Listens on `127.0.0.1` by default — put `tailscale serve` or another
  authenticating proxy in front, and never expose the port directly.
- Actions require a custom header and reject cross-site browser requests.
- Can only start, stop, restart, pause and resume containers (never remove,
  exec, or stop itself). You can also point `DOCKER_HOST` at a socket proxy.
- Host `/` is mounted read-only for disk, OS and sensor metrics.

## Development

Single [Bun](https://bun.sh) process serving a [Hono](https://hono.dev) API,
SSE stream, and a React + Tailwind + [visx](https://airbnb.io/visx) frontend.

```bash
bun install
bun run dev        # API on :7070, UI with hot reload on :5173
bun run dev:demo   # same, with demo data
bun test
bun run typecheck
bun run lint
```

GPU support covers AMD (`/sys`), NVIDIA (`nvidia-smi` via NVIDIA Container
Toolkit), and Apple Silicon (`macmon`). Podman's Docker-compatible socket works
via `DOCKER_HOST`.

## License

MIT — see [LICENSE](LICENSE).
