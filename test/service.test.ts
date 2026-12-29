import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CommandResult,
  defaultServicePaths,
  LAUNCH_AGENT_LABEL,
  renderPlist,
  resolveProgramArguments,
  runCli,
  type ServiceDeps,
} from "../src/server/service";
import { VERSION } from "../src/server/version";

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "moorse-service-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(
  overrides: Partial<ServiceDeps> = {},
  responder: (cmd: string[]) => CommandResult = () => ({ exitCode: 0, stdout: "", stderr: "" }),
) {
  const home = overrides.home ?? makeHome();
  const commands: string[][] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const deps: Partial<ServiceDeps> = {
    platform: "darwin",
    home,
    uid: 501,
    programArguments: ["/Users/alice/.local/bin/moorse"],
    run: (cmd) => {
      commands.push(cmd);
      return responder(cmd);
    },
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    ...overrides,
  };
  return { home, commands, stdout, stderr, deps };
}

describe("runCli", () => {
  test("returns null with no arguments so the server starts normally", () => {
    expect(runCli([])).toBeNull();
  });

  test("prints version for --version and -v", () => {
    const h = createHarness();
    expect(runCli(["--version"], h.deps)).toBe(0);
    expect(h.stdout).toEqual([`moorse ${VERSION}`]);
  });

  test("prints help for --help", () => {
    const h = createHarness();
    expect(runCli(["--help"], h.deps)).toBe(0);
    expect(h.stdout.join("\n")).toContain("moorse service <command>");
  });

  test("rejects unknown commands", () => {
    const h = createHarness();
    expect(runCli(["bogus"], h.deps)).toBe(1);
    expect(h.stderr[0]).toContain("Unknown command: bogus");
  });

  test("refuses service commands on non-macOS platforms", () => {
    const h = createHarness({ platform: "linux" });
    expect(runCli(["service", "install"], h.deps)).toBe(1);
    expect(h.stderr[0]).toContain("only supported on macOS");
    expect(h.commands).toEqual([]);
  });
});

describe("moorse service", () => {
  test("install creates directories, writes plist, and bootstraps + kickstarts", () => {
    const h = createHarness();
    const paths = defaultServicePaths(h.home);

    expect(runCli(["service", "install"], h.deps)).toBe(0);
    expect(existsSync(paths.configDir)).toBe(true);
    expect(existsSync(paths.logDir)).toBe(true);
    expect(existsSync(paths.plistPath)).toBe(true);

    const plist = readFileSync(paths.plistPath, "utf8");
    expect(plist).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`);
    expect(plist).toContain("<string>/Users/alice/.local/bin/moorse</string>");
    expect(plist).toContain(`<string>${paths.configDir}</string>`);
    expect(plist).toContain(`<string>${paths.configPath}</string>`);
    expect(plist).toContain(`<string>${paths.logPath}</string>`);

    expect(h.commands).toEqual([
      ["launchctl", "bootout", `gui/501/${LAUNCH_AGENT_LABEL}`],
      ["launchctl", "bootstrap", "gui/501", paths.plistPath],
      ["launchctl", "kickstart", "-k", `gui/501/${LAUNCH_AGENT_LABEL}`],
    ]);
  });

  test("uninstall boots out and removes plist while keeping config directory", () => {
    const h = createHarness();
    const paths = defaultServicePaths(h.home);
    expect(runCli(["service", "install"], h.deps)).toBe(0);
    h.commands.length = 0;

    expect(runCli(["service", "uninstall"], h.deps)).toBe(0);
    expect(existsSync(paths.plistPath)).toBe(false);
    expect(existsSync(paths.configDir)).toBe(true);
    expect(h.commands).toEqual([["launchctl", "bootout", `gui/501/${LAUNCH_AGENT_LABEL}`]]);
  });

  test("status parses state and pid from launchctl print", () => {
    const h = createHarness({}, () => ({
      exitCode: 0,
      stdout: "gui/501/dev.moorse = {\n\tstate = running\n\tpid = 4242\n}",
      stderr: "",
    }));

    expect(runCli(["service", "status"], h.deps)).toBe(0);
    expect(h.stdout).toEqual(["dev.moorse is running (pid 4242)"]);
  });

  test("status reports not installed when plist is absent and launchctl fails", () => {
    const h = createHarness({}, () => ({ exitCode: 113, stdout: "", stderr: "Could not find" }));
    expect(runCli(["service", "status"], h.deps)).toBe(1);
    expect(h.stdout).toEqual(["dev.moorse is not installed"]);
  });

  test("restart calls launchctl kickstart -k", () => {
    const h = createHarness();
    expect(runCli(["service", "restart"], h.deps)).toBe(0);
    expect(h.commands).toEqual([["launchctl", "kickstart", "-k", `gui/501/${LAUNCH_AGENT_LABEL}`]]);
  });
});

describe("renderPlist & resolveProgramArguments", () => {
  test("escapes XML special characters in paths", () => {
    const paths = defaultServicePaths("/Users/a&b/<home>");
    const xml = renderPlist(["/opt/moorse & co/bin/moorse"], paths);
    expect(xml).toContain("/opt/moorse &amp; co/bin/moorse");
    expect(xml).toContain("/Users/a&amp;b/&lt;home&gt;/.config/moorse");
  });

  test("treats /$bunfs/ argv1 as a compiled single-file executable", () => {
    expect(resolveProgramArguments("/usr/local/bin/moorse", "/$bunfs/root/moorse")).toEqual([
      "/usr/local/bin/moorse",
    ]);
  });

  test("includes script path when running under bun directly", () => {
    expect(resolveProgramArguments("/usr/local/bin/bun", "/app/dist/server.js")).toEqual([
      "/usr/local/bin/bun",
      "/app/dist/server.js",
    ]);
  });
});
