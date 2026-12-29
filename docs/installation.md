# Installation

moorse runs as a single container on Linux or natively on macOS. It listens on
`127.0.0.1:7070` by default and is built to sit behind `tailscale serve` (or
another authenticating reverse proxy).

## Linux (Docker Compose)

Download [`compose.yaml`](../compose.yaml) (uses `ghcr.io/traeok/moorse:latest`)
and start it:

```bash
curl -LO https://raw.githubusercontent.com/traeok/moorse/main/compose.yaml
docker compose up -d
```

The dashboard is now available at `http://127.0.0.1:7070` with zero
configuration. To publish it on your tailnet with HTTPS:

```bash
sudo tailscale serve --bg 7070
```

Your dashboard will be reachable at `https://<machine>.<tailnet>.ts.net` only
from your tailnet.

## macOS

Docker on macOS runs inside a Linux VM, so a containerized moorse reports the
VM's vitals instead of the Mac's. Run it natively — it detects Docker Desktop,
OrbStack and Colima sockets automatically.

### Homebrew

```bash
brew install traeok/tap/moorse
brew services start moorse
```

The dashboard is on `http://127.0.0.1:7070` (publish with
`tailscale serve --bg 7070`).

- **Config:** `$(brew --prefix)/etc/moorse/moorse.yaml`
- **Secrets:** `$(brew --prefix)/etc/moorse/.env`
- **Logs:** `$(brew --prefix)/var/log/moorse/moorse.log`

For CPU temperature and GPU metrics on Apple Silicon, also install
[macmon](https://github.com/vladkens/macmon):

```bash
brew install macmon
```

### Standalone binary (without Homebrew)

Download the `darwin-arm64` or `darwin-x64` tarball from
[GitHub Releases](https://github.com/traeok/moorse/releases), extract `moorse`
into your `PATH` (for example `~/.local/bin/moorse`), and run:

```bash
moorse service install
```

This creates `~/.config/moorse` and registers a LaunchAgent that starts at
login. Manage it with:

```bash
moorse service status
moorse service restart
moorse service stop
moorse service uninstall
```

A manual LaunchAgent template is also available in
[`contrib/macos/dev.moorse.plist`](../contrib/macos/dev.moorse.plist).

### Keeping the dashboard in Docker on a Mac

If you prefer to run the dashboard container in Docker while still reading real
Mac vitals, run native moorse as an agent and point the containerized dashboard
at it.

1. Add an agent token to the Mac's `.env` and restart the native service:

   ```bash
   (umask 077; echo "MOORSE_AGENT_TOKEN=$(openssl rand -hex 32)" >> "$(brew --prefix)/etc/moorse/.env")
   brew services restart moorse
   ```

2. Put the same token in the dashboard's `.env` as `MAC_AGENT_TOKEN` and add the
   Mac to `config/moorse.yaml`:

   ```yaml
   machines:
     - id: mac
       url: http://host.docker.internal:7070
       token: ${MAC_AGENT_TOKEN}
   ```

3. Run the container without the Docker socket or host mount:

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

## Demo mode

Want to try moorse on made-up data before connecting a machine? With
[Bun](https://bun.sh):

```bash
bun install && bun run build && bun run start:demo
```

## Hardware and container engines

- **GPU metrics:** supports AMD (`/sys`), NVIDIA (`nvidia-smi` via the NVIDIA
  Container Toolkit), and Apple Silicon (`macmon`).
- **Podman:** Podman's Docker-compatible socket works via `DOCKER_HOST` (see
  [Configuration](configuration.md#environment-variables)).
