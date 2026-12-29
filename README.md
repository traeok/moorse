<p align="center">
  <img src="docs/banner.jpg" alt="moorse">
</p>

One screen for your self-hosted machines: live system vitals, every container
and Compose stack, and the services you care about. Built to sit behind
`tailscale serve`, so your dashboard lives at
`https://<machine>.<tailnet>.ts.net` and stays private to your tailnet.

![moorse showing two machines, sixteen containers and eleven services](docs/screenshot.jpg)

## Why moorse

- **Live system vitals** — per-core CPU load and temperature, GPU (AMD, NVIDIA,
  Apple Silicon), memory, network, and disks, sampled every two seconds with
  one-hour in-memory history.
- **Full container & stack control** — health, sparklines, live logs,
  interactive container shell, image update checks and in-dashboard updates,
  one-click start/stop/restart, and a built-in Compose stack editor.
- **Morse-code service checks** — monitor any HTTP or TCP endpoint with recent
  uptime drawn as dots (up) and dashes (down).
- **Multi-machine out of the box** — view hosts
  [side by side](docs/screenshot-machines.jpg) or one at a time by pointing one
  moorse at another.
- **Quiet push alerts** — optional down and recovery notifications through your
  own [ntfy](https://ntfy.sh) server.
- **Zero-fuss footprint** — no database, no accounts, no telemetry. One process,
  one optional live-reloading YAML file, a [light theme](docs/screenshot-light.jpg),
  and a responsive layout for tablets and phones.

## Quick start

**Linux (Docker Compose):**

```bash
curl -LO https://raw.githubusercontent.com/traeok/moorse/main/compose.yaml
docker compose up -d
sudo tailscale serve --bg 7070
```

**macOS (Homebrew):**

```bash
brew install traeok/tap/moorse
brew services start moorse
tailscale serve --bg 7070
```

Zero configuration required — the dashboard is immediately available at
`http://127.0.0.1:7070`. See [Installation](docs/installation.md) for standalone
macOS binaries, Apple Silicon GPU metrics (`macmon`), Docker-on-Mac setups, and
demo mode.

## Documentation

| Guide                                              | What's inside                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Installation](docs/installation.md)               | Linux Docker Compose, macOS Homebrew & LaunchAgent, Docker-on-Mac hybrid, and demo mode |
| [Configuration](docs/configuration.md)             | Live-reloading YAML, container labels, services, Compose stacks, updates, and env vars  |
| [Multi-machine setup](docs/multi-machine.md)       | Connecting remote hosts via `MOORSE_AGENT_TOKEN` and per-machine options                |
| [Alerts](docs/alerts.md)                           | Push notifications via self-hosted ntfy, trigger rules, muting, and off-box monitoring  |
| [Security](docs/security.md)                       | Network exposure, Tailscale user permissions, CSRF/WebSocket checks, and boundaries     |
| [Development](docs/development.md)                 | Tech stack, local dev server, tests, linting, and building release binaries             |
| [Example config](config/moorse.example.yaml)       | Annotated `moorse.yaml` covering every available option                                 |

## License

MIT — see [LICENSE](LICENSE).
