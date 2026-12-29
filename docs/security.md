# Security

moorse controls containers, opens interactive container shells, and (when
configured) edits and deploys Docker Compose stacks. Treat access to it like
access to the Docker socket.

## Network exposure

- Listens on `127.0.0.1` by default — put `tailscale serve` or another
  authenticating reverse proxy in front of it, and never expose port `7070`
  directly to the internet or an untrusted LAN.
- Tailscale identity headers (`Tailscale-User-Login`, `Tailscale-User-Name`) are
  trusted only when the connection arrives from loopback, unless
  `MOORSE_TRUST_PROXY` is explicitly enabled.

## Access control

- Restrict mutating actions to specific Tailscale users with `actions.allow`, or
  disable all mutations with `actions.enabled: false` (see
  [Configuration](configuration.md#permissions)).
- Read-only viewers cannot start/stop/update containers, open shells, reveal
  stack `.env` secrets, or edit/deploy stacks.

## Request and cross-site protection

- All mutating HTTP endpoints require the custom `X-Moorse: 1` header and reject
  cross-site requests (`Sec-Fetch-Site` must be `same-origin`).
- Interactive shell WebSocket upgrades enforce `Sec-Fetch-Site: same-origin` and
  match the `Origin` header against the request host.
- Responses include strict security headers (`Content-Security-Policy`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`).

## Host and container boundaries

- Host `/` is mounted read-only (`:ro,rslave`) inside Docker for disk, OS and
  sensor metrics.
- moorse detects its own container and refuses to stop, pause or update itself
  (or bring down its own Compose stack).
- Compose stack editing is strictly confined to the configured `stacks.dir`
  directory (`MOORSE_STACKS`), with path containment checks that follow symlinks.
- Agent endpoints (`/api/agent/*`) are completely disabled unless
  `MOORSE_AGENT_TOKEN` is set, and tokens are compared in constant time.
- If you want to further limit Docker API access, point `DOCKER_HOST` at a
  Docker socket proxy.
