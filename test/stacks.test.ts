import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app";
import { parseConfig, readEnv } from "../src/server/config";
import { Hub } from "../src/server/hub";
import {
  StackConflictError,
  StackForbiddenError,
  StackManager,
  StackNotFoundError,
  StackValidationError,
} from "../src/server/stacks";
import { extractEnvKeys, MASK_DOTS, parseEnvLines, redactEnvContent } from "../src/shared/env";
import type { DashState, StackDetail, StackEnvResponse } from "../src/shared/types";

describe(".env parsing and redaction", () => {
  const sample = [
    "# Database configuration",
    "DB_USER=postgres",
    'DB_PASSWORD="super=secret#1" # inline comment',
    "export API_TOKEN='tok_12345'",
    "EMPTY_VAR=",
    "PLAIN=hello world # trailing note",
    "",
  ].join("\n");

  test("extracts unique variable keys without leaking values", () => {
    expect(extractEnvKeys(sample)).toEqual([
      "DB_USER",
      "DB_PASSWORD",
      "API_TOKEN",
      "EMPTY_VAR",
      "PLAIN",
    ]);
  });

  test("parses value spans accurately while preserving inline comments", () => {
    const entries = parseEnvLines(sample).filter((l) => l.kind === "entry");
    expect(entries.map((e) => [e.key, e.value, e.hasValue])).toEqual([
      ["DB_USER", "postgres", true],
      ["DB_PASSWORD", '"super=secret#1"', true],
      ["API_TOKEN", "'tok_12345'", true],
      ["EMPTY_VAR", "", false],
      ["PLAIN", "hello world", true],
    ]);
  });

  test("redacts every non-empty value while keeping comments, keys and empty entries", () => {
    const redacted = redactEnvContent(sample);
    expect(redacted).toContain("# Database configuration");
    expect(redacted).toContain(`DB_USER=${MASK_DOTS}`);
    expect(redacted).toContain(`DB_PASSWORD=${MASK_DOTS} # inline comment`);
    expect(redacted).toContain(`export API_TOKEN=${MASK_DOTS}`);
    expect(redacted).toContain("EMPTY_VAR=");
    expect(redacted).toContain(`PLAIN=${MASK_DOTS} # trailing note`);
    expect(redacted).not.toContain("postgres");
    expect(redacted).not.toContain("super=secret#1");
    expect(redacted).not.toContain("tok_12345");
    expect(redacted).not.toContain("hello world");
  });
});

describe("StackManager on disk", () => {
  const dirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "moorse-stacks-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  test("discovers stacks, reads compose + env keys, saves files and validates YAML", async () => {
    const root = await makeTempDir();
    const mediaDir = join(root, "media");
    await mkdir(mediaDir);
    await writeFile(
      join(mediaDir, "compose.yaml"),
      "services:\n  jellyfin:\n    image: jellyfin/jellyfin:10.11\n",
    );
    await writeFile(join(mediaDir, ".env"), "TZ=UTC\nAPI_KEY=secret_value_123\n");

    const manager = new StackManager(root, "");
    const list = await manager.refresh([]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: "media",
      file: "compose.yaml",
      hasEnv: true,
      readable: true,
      editable: true,
    });

    const detail = await manager.detail("media");
    expect(detail.compose).toContain("jellyfin/jellyfin:10.11");
    expect(detail.envKeys).toEqual(["TZ", "API_KEY"]);
    // Secret values never appear in detail()
    expect(JSON.stringify(detail)).not.toContain("secret_value_123");

    const redacted = await manager.readEnvFile("media", false);
    expect(redacted.canReveal).toBe(false);
    expect(redacted.content).not.toContain("secret_value_123");
    expect(redacted.content).toContain(`API_KEY=${MASK_DOTS}`);

    const revealed = await manager.readEnvFile("media", true);
    expect(revealed.canReveal).toBe(true);
    expect(revealed.content).toContain("API_KEY=secret_value_123");

    // Rejects invalid YAML
    await expect(
      manager.saveFile("media", "compose", "services:\n  bad: [unclosed"),
    ).rejects.toThrow(StackValidationError);
    // Rejects non-mapping YAML
    await expect(manager.saveFile("media", "compose", "- just\n- a list\n")).rejects.toThrow(
      StackValidationError,
    );

    // Saves valid YAML and .env
    await manager.saveFile(
      "media",
      "compose",
      "services:\n  jellyfin:\n    image: jellyfin/jellyfin:10.12\n",
    );
    await manager.saveFile("media", "env", "TZ=America/New_York\nAPI_KEY=updated_secret\n");
    expect(await readFile(join(mediaDir, "compose.yaml"), "utf8")).toContain("10.12");
    expect((await manager.detail("media")).envKeys).toEqual(["TZ", "API_KEY"]);
  });

  test("creates new stacks and rejects invalid or duplicate names", async () => {
    const root = await makeTempDir();
    const manager = new StackManager(root, "");
    await manager.refresh([]);

    const created = await manager.create(
      "web-app",
      "services:\n  nginx:\n    image: nginx:alpine\n",
      "PORT=8080\n",
    );
    expect(created.name).toBe("web-app");
    expect(created.hasEnv).toBe(true);
    expect(created.envKeys).toEqual(["PORT"]);

    await expect(
      manager.create("web-app", "services:\n  nginx:\n    image: nginx:alpine\n"),
    ).rejects.toThrow(StackConflictError);

    await expect(
      manager.create("../escape", "services:\n  nginx:\n    image: nginx:alpine\n"),
    ).rejects.toThrow(StackValidationError);
  });

  test("blocks symlinks escaping the stack directory", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir();
    const secretFile = join(outside, "host-secret");
    await writeFile(secretFile, "TOP_SECRET=do-not-read\n");

    const stackDir = join(root, "sneaky");
    await mkdir(stackDir);
    await writeFile(join(stackDir, "compose.yaml"), "services:\n  a:\n    image: alpine\n");
    try {
      await symlink(secretFile, join(stackDir, ".env"));
    } catch {
      // Symlink creation may require elevated privileges on some Windows setups.
      return;
    }

    const manager = new StackManager(root, "");
    await manager.refresh([]);
    await expect(manager.readEnvFile("sneaky", true)).rejects.toThrow(StackForbiddenError);
  });

  test("runs compose actions, records output, and protects self stack from stop/down", async () => {
    const root = await makeTempDir();
    const dir = join(root, "moorse");
    await mkdir(dir);
    await writeFile(join(dir, "compose.yaml"), "services:\n  moorse:\n    image: moorse:latest\n");

    const calls: string[][] = [];
    const manager = new StackManager(root, "", async (args, opts) => {
      calls.push(args);
      opts.onLine("stdout", "Container moorse Started");
      return { exitCode: 0 };
    });

    await manager.refresh([
      {
        project: "moorse",
        workingDir: dir,
        configFiles: [join(dir, "compose.yaml")],
        self: true,
      },
    ]);

    await expect(manager.run("moorse", "stop")).rejects.toThrow(StackForbiddenError);
    await expect(manager.run("moorse", "down")).rejects.toThrow(StackForbiddenError);

    const run = await manager.run("moorse", "deploy");
    expect(run.status).toBe("done");
    expect(run.exitCode).toBe(0);
    expect(run.lines.some((l) => l.text.includes("Container moorse Started"))).toBe(true);
    expect(calls[0]).toEqual(["-f", "compose.yaml", "up", "--detach", "--remove-orphans"]);

    await expect(manager.detail("missing")).rejects.toThrow(StackNotFoundError);
  });
});

describe("stacks HTTP endpoints", () => {
  const hubs: Hub[] = [];
  afterAll(() => {
    for (const hub of hubs) hub.stop();
  });

  function dashboard(yaml = "", vars: Record<string, string> = {}) {
    const env = readEnv({ MOORSE_DEMO: "1", MOORSE_STATIC: "/nonexistent", ...vars });
    const hub = new Hub(parseConfig(yaml, "/nonexistent", {}), env);
    hub.start();
    hubs.push(hub);
    const app = createApp(hub, env);
    const call = (path: string, init: RequestInit = {}, peer: string | null = "127.0.0.1") =>
      app.request(path, init, { peer });
    return { call };
  }

  const headers = { "x-moorse": "1", "content-type": "application/json" };

  test("exposes demo stacks without leaking .env secrets in /api/state or stack detail", async () => {
    const { call } = dashboard();
    const state = (await (await call("/api/state")).json()) as DashState;
    const atlas = state.machines.find((m) => m.id === "atlas");
    expect(atlas?.stacks.length).toBeGreaterThan(5);
    expect(atlas?.canCreateStack).toBe(true);

    // .env secret values must never appear in /api/state
    const stateText = JSON.stringify(state);
    expect(stateText).not.toContain("jf_9a4c8e21f7b04d16a3e95c10b8f24d71");

    const detail = (await (await call("/api/machines/atlas/stacks/media")).json()) as StackDetail;
    expect(detail.compose).toContain("jellyfin/jellyfin:10.11");
    expect(detail.envKeys).toContain("JELLYFIN_API_KEY");
    expect(JSON.stringify(detail)).not.toContain("jf_9a4c8e21f7b04d16a3e95c10b8f24d71");

    const envRes = (await (
      await call("/api/machines/atlas/stacks/media/env")
    ).json()) as StackEnvResponse;
    expect(envRes.canReveal).toBe(true);
    expect(envRes.content).toContain("JELLYFIN_API_KEY=jf_9a4c8e21f7b04d16a3e95c10b8f24d71");
  });

  test("read-only viewers get redacted .env and cannot save, create or deploy", async () => {
    const { call } = dashboard("actions:\n  enabled: false\n");
    const envRes = (await (
      await call("/api/machines/atlas/stacks/media/env")
    ).json()) as StackEnvResponse;
    expect(envRes.canReveal).toBe(false);
    expect(envRes.content).toContain(`JELLYFIN_API_KEY=${MASK_DOTS}`);
    expect(envRes.content).not.toContain("jf_9a4c8e21f7b04d16a3e95c10b8f24d71");

    const save = await call("/api/machines/atlas/stacks/media/files/compose", {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "services:\n  a:\n    image: alpine\n" }),
    });
    expect(save.status).toBe(403);

    const deploy = await call("/api/machines/atlas/stacks/media/deploy", {
      method: "POST",
      headers: { "x-moorse": "1" },
    });
    expect(deploy.status).toBe(403);
  });

  test("requires X-Moorse header and allows saving, creating and deploying stacks", async () => {
    const { call } = dashboard();

    const noHeader = await call("/api/machines/atlas/stacks/media/files/compose", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "services:\n  a:\n    image: alpine\n" }),
    });
    expect(noHeader.status).toBe(403);

    const save = await call("/api/machines/atlas/stacks/media/files/compose", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        content: "services:\n  jellyfin:\n    image: jellyfin/jellyfin:10.12\n",
      }),
    });
    expect(save.status).toBe(200);
    expect(((await save.json()) as StackDetail).compose).toContain("10.12");

    const created = await call("/api/machines/atlas/stacks", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "notes",
        compose: "services:\n  memos:\n    image: neosmemo/memos:latest\n",
        env: "MEMOS_PORT=5230\n",
      }),
    });
    expect(created.status).toBe(201);
    expect(((await created.json()) as StackDetail).name).toBe("notes");

    const deploy = await call("/api/machines/atlas/stacks/notes/deploy", {
      method: "POST",
      headers: { "x-moorse": "1" },
    });
    expect(deploy.status).toBe(200);
    const body = (await deploy.json()) as { ok: boolean; run: { status: string } };
    expect(body.ok).toBe(true);
    expect(body.run.status).toBe("done");
  });
});
