# Configuration

Everything is optional — with no config file, moorse shows the local machine and
every container on it.

To customize it, copy [`config/moorse.example.yaml`](../config/moorse.example.yaml)
to `config/moorse.yaml` (or `$(brew --prefix)/etc/moorse/moorse.yaml` /
`~/.config/moorse/moorse.yaml` on macOS) and edit it. Changes reload
automatically on save; invalid edits are logged and ignored.

Anywhere a string appears in `moorse.yaml`, write `${NAME}` to substitute an
environment variable from `.env` or the process environment so secrets stay out
of the config file.

## Containers

Add labels to containers, or set the same keys under `containers.overrides` in
`moorse.yaml` (overrides win over labels):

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

To hide containers by pattern or disable automatic published-port links:

```yaml
containers:
  hide:
    - "*-init"
    - buildx_buildkit_*
  portLinks: true
```

Custom icon files placed in `config/icons/` (`.svg`, `.png`, `.jpg`, `.webp`,
`.avif`, `.ico`) can be referenced as `/icons/<filename>`. When no icon is set,
moorse draws a monogram from the name.

## Services

Watch any HTTP or TCP endpoint, whether or not it runs in a container. Each
service keeps its recent history drawn as Morse (dot for up, dash for down):

```yaml
services:
  - name: Home Assistant
    url: https://home.your-tailnet.ts.net
    check: http://127.0.0.1:8123/manifest.json # optional: check a different URL than the link
    expect: 200 # 200, "200-299", or "200,204,301-302"
    group: Home
  - name: Router
    url: https://192.168.1.1
    insecure: true # accept self-signed certificates
    interval: 1m
    timeout: 3s
    method: HEAD
  - name: NAS shares
    tcp: nas.lan:445
```

HTTP checks pass on status `< 400` unless `expect` is set. Checks run from the
host network, so `127.0.0.1` and LAN hostnames resolve normally.

## Compose stacks

moorse discovers running Docker Compose stacks from container labels
automatically. To view, edit (`compose.yaml` and `.env`), create, and deploy
stacks directly from the dashboard, point `stacks.dir` (or `MOORSE_STACKS`) at a
directory containing one subfolder per stack:

```yaml
stacks:
  dir: /stacks
```

When running moorse in Docker, mount your host stacks directory at the same path
(see [`compose.yaml`](../compose.yaml)). `.env` values are automatically
redacted for read-only viewers.

## Image updates

moorse periodically checks container registries for newer image digests and lets
authorized viewers update containers from the dashboard:

```yaml
updates:
  enabled: true
  interval: 6h # 15m to 7d
```

Skip individual containers with `moorse.updates: "false"` or under
`containers.overrides`.

## Permissions

By default, anyone who can reach the dashboard can control containers, open
shells, update images, and deploy stacks. Restrict mutating actions to specific
Tailscale users (read from `tailscale serve` headers), or set
`actions.enabled: false` for a read-only dashboard:

```yaml
actions:
  enabled: true
  allow:
    - you@example.com
```

See [Security](security.md) for details on identity headers and access control.

## Layout and sampling

Adjust metric polling and in-memory retention under `sample`, or customize the
12×8 desktop tile grid under `layout` (supported types: `cpu`, `gpu`, `memory`,
`network`, `storage`, `host`, `containers`, `services`, `busiest`). See
[`config/moorse.example.yaml`](../config/moorse.example.yaml) for a full
annotated example.

## Environment variables

| Variable             | Default                       | Meaning                                                  |
| -------------------- | ----------------------------- | -------------------------------------------------------- |
| `MOORSE_HOST`        | `127.0.0.1`                   | Listen address                                           |
| `MOORSE_PORT`        | `7070`                        | Listen port                                              |
| `MOORSE_CONFIG`      | `config/moorse.yaml`          | Config file (`/config/moorse.yaml` in Docker)            |
| `MOORSE_STATE`       | next to config file           | Alerts state file path                                   |
| `MOORSE_HOST_ROOT`   | empty                         | Host `/` mount inside Docker                             |
| `MOORSE_STACKS`      | empty                         | Directory of Compose stacks (one subfolder per stack)    |
| `DOCKER_HOST`        | `unix:///var/run/docker.sock` | Engine API (`unix://`, `tcp://`, `http://`)              |
| `MOORSE_AGENT_TOKEN` | empty                         | Enables agent endpoints for another moorse               |
| `MOORSE_TRUST_PROXY` | off                           | Trust Tailscale identity headers from any peer           |
| `MOORSE_DEMO`        | off                           | Serve made-up demo data                                  |
