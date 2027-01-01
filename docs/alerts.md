# Alerts

moorse can send down and recovery push notifications through a self-hosted
[ntfy](https://ntfy.sh) server — once when something goes down, and once more
when it recovers, with nothing in between.

Alerts are off until `alerts.ntfy` is configured.

## Setup

Add your ntfy server to `config/moorse.yaml` and put `NTFY_TOKEN` in `.env` if
your server requires authentication to publish:

```yaml
alerts:
  ntfy:
    url: https://ntfy.your-tailnet.ts.net
    topic: moorse
    token: ${NTFY_TOKEN}
  link: https://server.your-tailnet.ts.net
  offlineAfter: 1m # 10s to 1h
```

`link` controls where tapping a notification opens (typically your dashboard
URL).

## Trigger and recovery rules

| What      | Down when                                                           | Back when                               |
| --------- | ------------------------------------------------------------------- | --------------------------------------- |
| Machine   | Agent unanswered for 1m (`offlineAfter`)                            | It answers                              |
| Docker    | Unanswered for 30s                                                  | It answers                              |
| Container | Non-zero/OOM exit (not `docker stop`/`kill`), crash-loop, unhealthy | Up for 30s, stopped cleanly, or removed |
| Service   | Two consecutive check failures                                      | A check succeeds                        |

If Docker restarts a container between polls, an increase in its restart count
triggers an alert even when it is already running again. The first reading of
each container ID sets the baseline. The alert names an out-of-memory kill
when Docker still reports it. Further restarts reset the 30-second recovery
wait without sending another alert.

## Muting

You can silence alerts at any level:

- **Per machine:** `alerts: false` or `alerts: { offline: true, containers: true, mute: [backup-*] }`
- **Per service:** `alerts: false`
- **Per container:** label `moorse.alerts: "false"` or `containers.overrides.<name>.alerts: false`

## State persistence

Open alerts and queued deliveries are saved to `alerts-state.json` next to your
config file so restarts do not lose alert state or send duplicates. If `/config`
is mounted read-only (`:ro`), point `MOORSE_STATE` at a writable file path.

## Monitoring the main machine itself

To get alerted when the machine running your main dashboard goes down, host
`ntfy` off-box (for example on a small cloud VM on your tailnet) and run a
second moorse there watching your main machine with container alerts disabled:

```yaml
machines:
  - id: main
    url: https://server.your-tailnet.ts.net
    token: ${MAIN_AGENT_TOKEN}
    alerts:
      containers: false
```
