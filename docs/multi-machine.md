# Multi-machine setup

moorse can monitor multiple machines from a single dashboard — side by side or
one at a time — by reading from a moorse instance running on each remote host.

![Two machines side by side with the services next to them](screenshot-machines.jpg)

## 1. Enable the agent on each remote machine

Run moorse on the remote machine, generate a token in its `.env`, restart it,
and publish it on your tailnet with `tailscale serve`:

```bash
(umask 077; echo "MOORSE_AGENT_TOKEN=$(openssl rand -hex 32)" >> .env)
docker compose up -d
sudo tailscale serve --bg 7070
```

On macOS, add `MOORSE_AGENT_TOKEN` to `$(brew --prefix)/etc/moorse/.env` (or
`~/.config/moorse/.env`) and restart the service.

The `/api/agent` endpoints stay disabled until `MOORSE_AGENT_TOKEN` is set.
Machines do not need to run the same version of moorse.

## 2. Add the remote machines to your main dashboard

Put each remote machine's token in your main dashboard's `.env` (for example
`NAS_AGENT_TOKEN=...`) and list the machines in `config/moorse.yaml`:

```yaml
machines:
  - id: local
  - id: nas
    name: nas
    url: https://nas.your-tailnet.ts.net
    token: ${NAS_AGENT_TOKEN}
```

Changes reload automatically on save.

## Per-machine options

Each entry under `machines` also accepts:

- `name`: display name (defaults to the machine's hostname)
- `host`: hostname used when generating links for published container ports
- `mounts`: list of mount points to display in the storage tile (e.g.
  `[/, /mnt/media]`)
- `alerts`: `false` to mute all alerts for the machine, or an object with
  `offline`, `containers`, and `mute` glob patterns (see [Alerts](alerts.md))

## Container log limits

moorse keeps the first 64 KiB of each Docker log line, marks longer lines
with `… [truncated]`, and resumes at the next newline on that stream.
This applies to both local and remote hosts running this version.

Agents send batches of lines as newline-delimited JSON. If a row exceeds
1 MiB or contains invalid log data, the dashboard stops that log stream
and names the machine in the error.
