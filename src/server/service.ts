import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { VERSION } from "./version";

export const LAUNCH_AGENT_LABEL = "dev.moorse";

export interface ServicePaths {
  configDir: string;
  configPath: string;
  envPath: string;
  logDir: string;
  logPath: string;
  plistPath: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ServiceDeps {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  programArguments: string[];
  run: (cmd: string[]) => CommandResult;
  out: (line: string) => void;
  err: (line: string) => void;
}

export function defaultServicePaths(home: string): ServicePaths {
  const configDir = join(home, ".config", "moorse");
  const logDir = join(home, "Library", "Logs", "moorse");
  return {
    configDir,
    configPath: join(configDir, "moorse.yaml"),
    envPath: join(configDir, ".env"),
    logDir,
    logPath: join(logDir, "moorse.log"),
    plistPath: join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`),
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Renders the macOS LaunchAgent plist for the given executable and user paths. */
export function renderPlist(programArguments: string[], paths: ServicePaths): string {
  const argsXml = programArguments
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(paths.configDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>MOORSE_HOST</key>
    <string>127.0.0.1</string>
    <key>MOORSE_CONFIG</key>
    <string>${escapeXml(paths.configPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(paths.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(paths.logPath)}</string>
</dict>
</plist>
`;
}

/** Resolves the command LaunchAgent should invoke for the current process. */
export function resolveProgramArguments(
  execPath: string = process.execPath,
  argv1: string | undefined = process.argv[1],
): string[] {
  // Single-file binaries compiled with `bun build --compile` run from /$bunfs/…
  if (!argv1 || argv1.startsWith("/$bunfs/") || argv1.startsWith("B:/~BUN/")) {
    return [resolve(execPath)];
  }
  return [resolve(execPath), resolve(argv1)];
}

function runCommand(cmd: string[]): CommandResult {
  const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function defaultDeps(): ServiceDeps {
  return {
    platform: process.platform,
    home: homedir(),
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    programArguments: resolveProgramArguments(),
    run: runCommand,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

export function usageText(): string {
  return `moorse ${VERSION}

Usage:
  moorse                         Start the dashboard server
  moorse --version               Print version
  moorse service <command>       Manage the macOS LaunchAgent

Service commands (macOS):
  install      Install and start the LaunchAgent (runs on login)
  uninstall    Stop and remove the LaunchAgent (keeps config)
  start        Start the LaunchAgent
  stop         Stop the LaunchAgent
  restart      Restart the LaunchAgent
  status       Show whether the LaunchAgent is running`;
}

/**
 * Handles CLI subcommands (`--version`, `--help`, `service ...`).
 * Returns an exit code when a subcommand was handled, or `null` to start the server.
 */
export function runCli(args: string[], overrides: Partial<ServiceDeps> = {}): number | null {
  if (args.length === 0) return null;

  const deps: ServiceDeps = { ...defaultDeps(), ...overrides };
  const [command, subcommand] = args;

  if (command === "--version" || command === "-v") {
    deps.out(`moorse ${VERSION}`);
    return 0;
  }

  if (command === "--help" || command === "-h") {
    deps.out(usageText());
    return 0;
  }

  if (command === "service") {
    return runServiceCommand(subcommand, deps);
  }

  deps.err(`Unknown command: ${command}\n`);
  deps.err(usageText());
  return 1;
}

function runServiceCommand(action: string | undefined, deps: ServiceDeps): number {
  if (!action || action === "--help" || action === "-h") {
    deps.out(usageText());
    return 0;
  }

  if (deps.platform !== "darwin") {
    deps.err("moorse service is only supported on macOS (launchd).");
    return 1;
  }

  const paths = defaultServicePaths(deps.home);
  const domain = `gui/${deps.uid}`;
  const target = `${domain}/${LAUNCH_AGENT_LABEL}`;

  switch (action) {
    case "install": {
      mkdirSync(paths.configDir, { recursive: true });
      mkdirSync(paths.logDir, { recursive: true });
      mkdirSync(dirname(paths.plistPath), { recursive: true });
      writeFileSync(paths.plistPath, renderPlist(deps.programArguments, paths), "utf8");

      // Unload any previous instance first so `install` is idempotent across upgrades.
      deps.run(["launchctl", "bootout", target]);

      const boot = deps.run(["launchctl", "bootstrap", domain, paths.plistPath]);
      if (boot.exitCode !== 0) {
        deps.err(`launchctl bootstrap failed: ${boot.stderr.trim() || boot.stdout.trim()}`);
        return 1;
      }

      const kick = deps.run(["launchctl", "kickstart", "-k", target]);
      if (kick.exitCode !== 0) {
        deps.err(`launchctl kickstart failed: ${kick.stderr.trim() || kick.stdout.trim()}`);
        return 1;
      }

      deps.out(`Installed and started ${LAUNCH_AGENT_LABEL}`);
      deps.out("  dashboard: http://127.0.0.1:7070");
      deps.out(`  config:    ${paths.configPath}`);
      deps.out(`  env:       ${paths.envPath}`);
      deps.out(`  log:       ${paths.logPath}`);
      return 0;
    }

    case "uninstall": {
      deps.run(["launchctl", "bootout", target]);
      if (existsSync(paths.plistPath)) rmSync(paths.plistPath);
      deps.out(`Removed ${LAUNCH_AGENT_LABEL} (config left in ${paths.configDir})`);
      return 0;
    }

    case "start": {
      if (!existsSync(paths.plistPath)) {
        deps.err(`Service is not installed. Run "moorse service install" first.`);
        return 1;
      }
      const print = deps.run(["launchctl", "print", target]);
      if (print.exitCode !== 0) {
        const boot = deps.run(["launchctl", "bootstrap", domain, paths.plistPath]);
        if (boot.exitCode !== 0) {
          deps.err(`launchctl bootstrap failed: ${boot.stderr.trim() || boot.stdout.trim()}`);
          return 1;
        }
      }
      const kick = deps.run(["launchctl", "kickstart", target]);
      if (kick.exitCode !== 0) {
        deps.err(`launchctl kickstart failed: ${kick.stderr.trim() || kick.stdout.trim()}`);
        return 1;
      }
      deps.out(`Started ${LAUNCH_AGENT_LABEL}`);
      return 0;
    }

    case "stop": {
      const result = deps.run(["launchctl", "bootout", target]);
      if (result.exitCode !== 0) {
        deps.err(`launchctl bootout failed: ${result.stderr.trim() || result.stdout.trim()}`);
        return 1;
      }
      deps.out(`Stopped ${LAUNCH_AGENT_LABEL}`);
      return 0;
    }

    case "restart": {
      const result = deps.run(["launchctl", "kickstart", "-k", target]);
      if (result.exitCode !== 0) {
        deps.err(`launchctl kickstart failed: ${result.stderr.trim() || result.stdout.trim()}`);
        return 1;
      }
      deps.out(`Restarted ${LAUNCH_AGENT_LABEL}`);
      return 0;
    }

    case "status": {
      const result = deps.run(["launchctl", "print", target]);
      if (result.exitCode !== 0) {
        deps.out(
          existsSync(paths.plistPath)
            ? `${LAUNCH_AGENT_LABEL} is installed but not running`
            : `${LAUNCH_AGENT_LABEL} is not installed`,
        );
        return 1;
      }
      const pidMatch = /\bpid\s*=\s*(\d+)/.exec(result.stdout);
      const stateMatch = /\bstate\s*=\s*(\S+)/.exec(result.stdout);
      const state = stateMatch?.[1] ?? "loaded";
      deps.out(
        pidMatch
          ? `${LAUNCH_AGENT_LABEL} is ${state} (pid ${pidMatch[1]})`
          : `${LAUNCH_AGENT_LABEL} is ${state}`,
      );
      return 0;
    }

    default:
      deps.err(`Unknown service command: ${action}\n`);
      deps.err(usageText());
      return 1;
  }
}
