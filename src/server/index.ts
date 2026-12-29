import { existsSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { Alerts, Ntfy } from "./alerts";
import { createApp } from "./app";
import { type Config, ConfigError, loadConfig, readEnv } from "./config";
import { Hub } from "./hub";
import { runCli } from "./service";
import { createShellWebSocketHandler, type ShellSocketData } from "./shell";
import { log } from "./util";
import { VERSION } from "./version";

const cliExit = runCli(process.argv.slice(2));
if (cliExit !== null) process.exit(cliExit);

const env = readEnv();
// Long-lived, so open alerts and undelivered notices outlast a config reload.
const alerts = env.demo ? null : new Alerts(new Ntfy(), env.statePath);

async function readConfig(): Promise<Config> {
  try {
    return await loadConfig(env.configPath);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(`${env.configPath}\n${error.message}`);
    }
    throw error;
  }
}

function build(config: Config) {
  alerts?.configure(config);
  const hub = new Hub(config, env, alerts);
  hub.start();
  return { hub, app: createApp(hub, env) };
}

let runtime: ReturnType<typeof build>;
try {
  runtime = build(await readConfig());
} catch (error) {
  log("error", "Could not start:", error);
  process.exit(1);
}

const server = Bun.serve<ShellSocketData>({
  hostname: env.host,
  port: env.port,
  // Live streams send a ping every 15 seconds, well inside this.
  idleTimeout: 120,
  websocket: createShellWebSocketHandler(),
  async fetch(request, server) {
    let upgraded = false;
    const response = await runtime.app.fetch(request, {
      peer: server.requestIP(request)?.address ?? null,
      upgrade: (req, data) => {
        upgraded = server.upgrade(req, { data });
        return upgraded;
      },
    });
    if (upgraded) return undefined as unknown as Response;
    return response;
  },
});

log("info", `moorse ${VERSION} listening on http://${server.hostname}:${server.port}`);
alerts?.start();
if (env.demo) log("info", "Demo mode: showing made-up machines, containers and services");
else if (!existsSync(env.configPath)) {
  log("info", `No config at ${env.configPath}; showing this machine with the defaults`);
}

// Pick up edits to the config file without a restart. Editors often replace the
// file rather than write into it, so the directory is what gets watched.
const configDir = dirname(env.configPath);
if (existsSync(configDir)) {
  let pending: ReturnType<typeof setTimeout> | undefined;
  watch(configDir, (_event, file) => {
    if (file !== basename(env.configPath)) return;
    clearTimeout(pending);
    pending = setTimeout(async () => {
      try {
        const config = await readConfig();
        const previous = runtime;
        runtime = build(config);
        previous.hub.stop();
        log("info", "Config reloaded");
      } catch (error) {
        log("error", "Config not reloaded, keeping the previous one:", error);
      }
    }, 300);
  });
}

function shutdown() {
  alerts?.stop();
  runtime.hub.stop();
  void server.stop(true);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
