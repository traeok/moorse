import { describe, expect, test } from "bun:test";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { lintComposeYaml } from "../src/client/editor/composeLint";
import { createComposeCompletionSource } from "../src/client/editor/composeSchema";
import type { ContainerInfo, StackSummary } from "../src/shared/types";

const page = globalThis as unknown as { document?: unknown };
const stood = page.document === undefined;
if (stood) page.document = { documentElement: { dataset: {} } };
const { stackStatus } = await import("../src/client/StackSheet");
if (stood) delete page.document;

function complete(doc: string, envKeys: string[] = [], explicit = true) {
  const pos = doc.indexOf("|");
  const clean = doc.replace("|", "");
  const state = EditorState.create({ doc: clean });
  const source = createComposeCompletionSource(() => envKeys);
  const result = source(new CompletionContext(state, pos, explicit));
  return result?.options.map((o) => o.label) ?? [];
}

describe("Docker Compose autocomplete", () => {
  test("suggests top-level keys at column 0", () => {
    const labels = complete("ser|");
    expect(labels).toContain("services");
    expect(labels).toContain("volumes");
    expect(labels).toContain("networks");
  });

  test("suggests service-level keys under a service", () => {
    const labels = complete("services:\n  web:\n    im|");
    expect(labels).toContain("image");
    expect(labels).toContain("restart");
    expect(labels).toContain("healthcheck");
  });

  test("suggests enum values for restart, pull_policy, and network_mode", () => {
    expect(complete("services:\n  web:\n    restart: un|")).toContain("unless-stopped");
    expect(complete("services:\n  web:\n    pull_policy: al|")).toContain("always");
    expect(complete("services:\n  web:\n    network_mode: ho|")).toContain("host");
  });

  test("suggests moorse.* labels under labels:", () => {
    const labels = complete("services:\n  web:\n    labels:\n      moor|");
    expect(labels).toContain("moorse.name");
    expect(labels).toContain("moorse.url");
    expect(labels).toContain("moorse.icon");
  });

  test("suggests sibling services under depends_on:", () => {
    const doc = [
      "services:",
      "  web:",
      "    depends_on:",
      "      - |",
      "  db:",
      "    image: postgres:16",
      "  cache:",
      "    image: valkey:8",
    ].join("\n");
    const labels = complete(doc);
    expect(labels).toEqual(["db", "cache"]);
  });

  test(`suggests .env variable names inside \${...} interpolations`, () => {
    const labels = complete(`services:\n  web:\n    environment:\n      - DB_PASS=\${DB_|}`, [
      "TZ",
      "DB_PASSWORD",
      "DB_USER",
    ]);
    expect(labels).toEqual(["TZ", "DB_PASSWORD", "DB_USER"]);
  });
});

describe("Compose YAML linter", () => {
  test("passes valid Compose files", () => {
    const res = lintComposeYaml("services:\n  web:\n    image: nginx:alpine\n");
    expect(res.summary).toEqual([]);
  });

  test("reports syntax errors with line numbers", () => {
    const res = lintComposeYaml("services:\n  web:\n    ports: [8080\n");
    expect(res.summary.some((s) => s.severity === "error")).toBe(true);
  });

  test("warns when top-level services key is missing", () => {
    const res = lintComposeYaml("networks:\n  front:\n");
    expect(
      res.summary.some((s) => s.severity === "warning" && s.message.includes("services")),
    ).toBe(true);
  });
});

describe("stackStatus", () => {
  const baseStack: StackSummary = {
    name: "media",
    file: "compose.yaml",
    hasEnv: true,
    readable: true,
    editable: true,
    self: false,
    busy: null,
    lastRun: null,
  };

  const ctr = (state: ContainerInfo["state"], health: ContainerInfo["health"] = null) =>
    ({ state, health, exitCode: state === "exited" ? 0 : null }) as ContainerInfo;

  test("reports running, not running, attention, and busy states", () => {
    expect(stackStatus(baseStack, [])).toMatchObject({ shape: "dash", label: "Not running" });
    expect(stackStatus(baseStack, [ctr("running")])).toMatchObject({
      shape: "dot",
      tone: "good",
      label: "1 running",
    });
    expect(stackStatus(baseStack, [ctr("running", "unhealthy")])).toMatchObject({
      shape: "dot",
      tone: "warn",
      label: "1 running",
    });
    expect(stackStatus({ ...baseStack, busy: "deploy" }, [ctr("running")])).toMatchObject({
      shape: "busy",
      label: "Deploying",
    });
  });
});
