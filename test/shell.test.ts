import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { createApp } from "../src/server/app";
import { parseConfig, readEnv } from "../src/server/config";
import { createDemoShell } from "../src/server/demo-shell";
import { DockerClient, DockerError } from "../src/server/docker";
import { Hub } from "../src/server/hub";
import {
  clampCols,
  clampRows,
  createShellWebSocketHandler,
  parseShellClientEvent,
  type ShellSocketData,
} from "../src/server/shell";
import { RemoteSource } from "../src/server/sources";
import type { DashState, ShellServerEvent } from "../src/shared/types";

const hubs: Hub[] = [];
const servers: { stop(force?: boolean): void }[] = [];
const netServers: Server[] = [];

afterAll(() => {
  for (const hub of hubs) hub.stop();
  for (const server of servers) server.stop(true);
  for (const server of netServers) server.close();
});

function demoDashboard(yaml = "", vars: Record<string, string> = {}) {
  const env = readEnv({ MOORSE_DEMO: "1", MOORSE_STATIC: "/nonexistent", ...vars });
  const hub = new Hub(parseConfig(yaml, "/nonexistent", {}), env);
  hub.start();
  hubs.push(hub);
  const app = createApp(hub, env);
  return { hub, app, env };
}

function serveApp(app: ReturnType<typeof createApp>) {
  const server = Bun.serve<ShellSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    websocket: createShellWebSocketHandler(),
    async fetch(request, srv) {
      let upgraded = false;
      const response = await app.fetch(request, {
        peer: srv.requestIP(request)?.address ?? null,
        upgrade: (req, data) => {
          upgraded = srv.upgrade(req, { data });
          return upgraded;
        },
      });
      if (upgraded) return undefined as unknown as Response;
      return response;
    },
  });
  servers.push(server);
  return server;
}

describe("shell protocol helpers", () => {
  test("clamps terminal dimensions to safe bounds", () => {
    expect(clampCols("120")).toBe(120);
    expect(clampCols("1")).toBe(80);
    expect(clampCols("9999")).toBe(500);
    expect(clampCols("nope")).toBe(80);
    expect(clampRows("40")).toBe(40);
    expect(clampRows("0")).toBe(24);
    expect(clampRows("999")).toBe(200);
  });

  test("parses valid resize events and rejects malformed payloads", () => {
    expect(parseShellClientEvent('{"type":"resize","cols":100,"rows":30}')).toEqual({
      type: "resize",
      cols: 100,
      rows: 30,
    });
    expect(parseShellClientEvent('{"type":"resize","cols":900,"rows":400}')).toEqual({
      type: "resize",
      cols: 500,
      rows: 200,
    });
    expect(parseShellClientEvent('{"type":"resize","cols":0,"rows":20}')).toBeNull();
    expect(parseShellClientEvent('{"type":"other"}')).toBeNull();
    expect(parseShellClientEvent("not json")).toBeNull();
  });
});

describe("demo shell", () => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function openDemo() {
    const abort = new AbortController();
    let output = "";
    let exitCode: number | null | undefined;
    const session = createDemoShell(
      {
        name: "traefik",
        image: "traefik:v3.5",
        project: "edge",
        startedAt: Date.now() - 3_600_000,
        memBytes: 64 * 1024 * 1024,
      },
      {
        hostname: "atlas",
        os: "Debian GNU/Linux 13 (trixie)",
        kernel: "6.12.48-amd64",
        arch: "x64",
        cpuModel: "AMD Ryzen 7 5700X",
        cores: 16,
        docker: "29.1.2",
      },
      { cols: 80, rows: 24, signal: abort.signal },
    );
    session.onData((chunk) => {
      output += decoder.decode(chunk);
    });
    session.onExit((code) => {
      exitCode = code;
    });
    const send = (text: string) => session.write(encoder.encode(text));
    return {
      session,
      send,
      output: () => output,
      exitCode: () => exitCode,
      abort,
    };
  }

  test("emits banner, runs filesystem and inspection commands, and exits cleanly", () => {
    const sh = openDemo();
    expect(sh.output()).toContain("This is demo data: a pretend shell in traefik. Type help.");
    expect(sh.output()).toContain("root@traefik");

    sh.send("ls\r");
    expect(sh.output()).toContain("config");
    expect(sh.output()).toContain("etc");

    sh.send("cd config && pwd\r");
    sh.send("cd /config\r");
    sh.send("pwd\r");
    expect(sh.output()).toContain("/config");

    sh.send("cat traefik.yaml\r");
    expect(sh.output()).toContain("image: traefik:v3.5");

    sh.send("echo hello from xterm\r");
    expect(sh.output()).toContain("hello from xterm");

    sh.send("uname -a\r");
    expect(sh.output()).toContain("6.12.48-amd64");

    sh.send("exit 7\r");
    expect(sh.exitCode()).toBe(7);
  });

  test("handles backspace, Ctrl+C, history and Ctrl+D", () => {
    const sh = openDemo();
    sh.send("echx\x7fo hi\r");
    expect(sh.output()).toContain("\r\nhi\r\n");

    sh.send("partial\x03");
    expect(sh.output()).toContain("^C");

    // Up arrow recalls "echo hi"
    sh.send("\x1b[A\r");
    expect(sh.output().split("\r\nhi\r\n").length).toBeGreaterThanOrEqual(3);

    sh.send("\x04");
    expect(sh.exitCode()).toBe(0);
  });
});

describe("shell HTTP authorization and validation", () => {
  async function ids(app: ReturnType<typeof createApp>) {
    const res = await app.request("/api/state", {}, { peer: "127.0.0.1" });
    const state = (await res.json()) as DashState;
    const atlas = state.machines[0];
    const running = atlas?.containers.find((c) => c.state === "running");
    const stopped = atlas?.containers.find((c) => c.state !== "running");
    if (!atlas || !running || !stopped) throw new Error("Expected demo containers");
    return { machineId: atlas.id, runningId: running.id, stoppedId: stopped.id };
  }

  test("requires same-origin headers and rejects cross-origin requests", async () => {
    const { app } = demoDashboard();
    const { machineId, runningId } = await ids(app);
    const path = `/api/machines/${machineId}/containers/${runningId}/shell`;

    // Missing Origin
    expect((await app.request(path, {}, { peer: "127.0.0.1" })).status).toBe(403);
    // Mismatched Origin
    expect(
      (
        await app.request(
          path,
          { headers: { host: "localhost:7070", origin: "https://evil.example" } },
          { peer: "127.0.0.1" },
        )
      ).status,
    ).toBe(403);
    // Cross-site Sec-Fetch-Site
    expect(
      (
        await app.request(
          path,
          {
            headers: {
              host: "localhost:7070",
              origin: "http://localhost:7070",
              "sec-fetch-site": "cross-site",
            },
          },
          { peer: "127.0.0.1" },
        )
      ).status,
    ).toBe(403);
  });

  test("enforces canAct, container existence and running state", async () => {
    const { app: readOnly } = demoDashboard("actions:\n  enabled: false\n");
    const { machineId, runningId, stoppedId } = await ids(readOnly);
    const okHeaders = { host: "localhost:7070", origin: "http://localhost:7070" };

    expect(
      (
        await readOnly.request(
          `/api/machines/${machineId}/containers/${runningId}/shell`,
          { headers: okHeaders },
          { peer: "127.0.0.1" },
        )
      ).status,
    ).toBe(403);

    const { app } = demoDashboard();
    expect(
      (
        await app.request(
          `/api/machines/${machineId}/containers/missing/shell`,
          { headers: okHeaders },
          { peer: "127.0.0.1" },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(
          `/api/machines/${machineId}/containers/${stoppedId}/shell`,
          { headers: okHeaders },
          { peer: "127.0.0.1" },
        )
      ).status,
    ).toBe(409);
    // Without a WebSocket upgrade handler (plain HTTP request), returns 426.
    expect(
      (
        await app.request(
          `/api/machines/${machineId}/containers/${runningId}/shell`,
          { headers: okHeaders },
          { peer: "127.0.0.1" },
        )
      ).status,
    ).toBe(426);
  });

  test("agent shell requires bearer token and actions enabled", async () => {
    const { app } = demoDashboard("actions:\n  enabled: false\n", {
      MOORSE_AGENT_TOKEN: "secret-shell-token",
    });
    const { runningId } = await ids(app);
    expect(
      (await app.request(`/api/agent/containers/${runningId}/shell`, {}, { peer: "127.0.0.1" }))
        .status,
    ).toBe(401);
    expect(
      (
        await app.request(
          `/api/agent/containers/${runningId}/shell`,
          { headers: { authorization: "Bearer secret-shell-token" } },
          { peer: "127.0.0.1" },
        )
      ).status,
    ).toBe(403);
  });
});

describe("live WebSocket shell end-to-end", () => {
  test("browser connects to demo shell, runs commands, resizes and exits", async () => {
    const { app } = demoDashboard();
    const server = serveApp(app);
    const state = (await (
      await fetch(`http://127.0.0.1:${server.port}/api/state`)
    ).json()) as DashState;
    const atlas = state.machines[0];
    const traefik = atlas?.containers.find((c) => c.name === "traefik");
    if (!atlas || !traefik) throw new Error("Expected traefik container");

    const ws = new WebSocket(
      `ws://127.0.0.1:${server.port}/api/machines/${atlas.id}/containers/${traefik.id}/shell?cols=90&rows=30`,
      { headers: { origin: `http://127.0.0.1:${server.port}` } } as unknown as string[],
    );
    ws.binaryType = "arraybuffer";

    const events: ShellServerEvent[] = [];
    let stdout = "";
    const decoder = new TextDecoder();

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WebSocket shell test timed out")), 5000);
      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          const parsed = JSON.parse(event.data) as ShellServerEvent;
          events.push(parsed);
          if (parsed.type === "ready") {
            ws.send(JSON.stringify({ type: "resize", cols: 110, rows: 35 }));
            ws.send(new TextEncoder().encode("echo hello from ws\rexit\r"));
          } else if (parsed.type === "exit") {
            clearTimeout(timeout);
            resolve();
          }
        } else if (event.data instanceof ArrayBuffer) {
          stdout += decoder.decode(new Uint8Array(event.data));
        }
      };
      ws.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("WebSocket error"));
      };
    });
    ws.close();

    expect(events[0]).toEqual({ type: "ready", shell: "demo" });
    expect(events.at(-1)).toEqual({ type: "exit", code: 0 });
    expect(stdout).toContain("This is demo data: a pretend shell in traefik.");
    expect(stdout).toContain("hello from ws");
  });

  test("RemoteSource bridges shell sessions through an agent WebSocket", async () => {
    const token = "agent-shell-token";
    const { app } = demoDashboard("", { MOORSE_AGENT_TOKEN: token });
    const agent = serveApp(app);
    const state = (await (
      await fetch(`http://127.0.0.1:${agent.port}/api/state`)
    ).json()) as DashState;
    const traefik = state.machines[0]?.containers.find((c) => c.name === "traefik");
    if (!traefik) throw new Error("Expected traefik container");

    const remote = new RemoteSource(
      { id: "remote-atlas", url: `http://127.0.0.1:${agent.port}`, token },
      2000,
    );
    const abort = new AbortController();
    const session = await remote.shell(traefik.id, { cols: 80, rows: 24, signal: abort.signal });
    expect(session.shell).toBe("demo");

    let output = "";
    const decoder = new TextDecoder();
    const exited = new Promise<number | null>((resolve) => {
      session.onExit((code) => resolve(code));
    });
    session.onData((chunk) => {
      output += decoder.decode(chunk);
    });

    session.resize(100, 30);
    session.write(new TextEncoder().encode("hostname\rexit 0\r"));

    expect(await exited).toBe(0);
    expect(output).toContain("traefik");
    remote.stop();
  });
});

describe("DockerClient.exec over raw HTTP Upgrade: tcp", () => {
  test("creates exec, upgrades socket, streams raw PTY I/O, resizes and reads exit code", async () => {
    const seen: string[] = [];

    const mockDocker = createServer((socket) => {
      let upgraded = false;
      let buf: Buffer = Buffer.alloc(0);

      socket.on("data", (chunk: Buffer) => {
        if (upgraded) {
          const text = chunk.toString("utf8");
          if (text.includes("exit")) {
            socket.write("bye\r\n");
            socket.end();
          } else {
            socket.write(`echo:${text}`);
          }
          return;
        }

        buf = Buffer.concat([buf, chunk]);
        const headEnd = buf.indexOf("\r\n\r\n");
        if (headEnd === -1) return;
        const head = buf.subarray(0, headEnd).toString("utf8");
        const [reqLine] = head.split("\r\n");
        seen.push(reqLine ?? "");

        if (reqLine?.startsWith("POST /containers/abc123/exec ")) {
          const body = JSON.stringify({ Id: "exec999" });
          socket.end(
            `HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
          );
          return;
        }

        if (reqLine?.startsWith("POST /exec/exec999/start ")) {
          upgraded = true;
          socket.write(
            "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n# ",
          );
          return;
        }

        if (reqLine?.startsWith("POST /exec/exec999/resize")) {
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
          return;
        }

        if (reqLine?.startsWith("GET /exec/exec999/json ")) {
          const body = JSON.stringify({ ExitCode: 0 });
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
          );
          return;
        }

        const body = JSON.stringify({ message: "Not found" });
        socket.end(
          `HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });

    await new Promise<void>((resolve) => mockDocker.listen(0, "127.0.0.1", resolve));
    netServers.push(mockDocker);
    const address = mockDocker.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");

    const client = new DockerClient(`tcp://127.0.0.1:${address.port}`);
    const abort = new AbortController();
    const session = await client.exec("abc123", { cols: 80, rows: 24, signal: abort.signal });

    let output = "";
    const decoder = new TextDecoder();
    const exited = new Promise<number | null>((resolve) => {
      session.onExit((code) => resolve(code));
    });
    session.onData((chunk) => {
      output += decoder.decode(chunk);
    });

    session.resize(120, 40);
    session.write(new TextEncoder().encode("ping"));
    await Bun.sleep(40);
    session.write(new TextEncoder().encode("exit"));

    expect(await exited).toBe(0);
    expect(output).toContain("# ");
    expect(output).toContain("echo:ping");
    expect(output).toContain("bye");
    expect(seen.some((line) => line.includes("/exec/exec999/resize?h=40&w=120"))).toBe(true);
  });

  test("surfaces Docker error message when exec start fails with non-101 status", async () => {
    const mockDocker = createServer((socket) => {
      socket.on("data", (chunk) => {
        const reqLine = chunk.toString("utf8").split("\r\n")[0] ?? "";
        if (reqLine.startsWith("POST /containers/distroless/exec ")) {
          const body = JSON.stringify({ Id: "exec404" });
          socket.end(
            `HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
          );
        } else if (reqLine.startsWith("POST /exec/exec404/start ")) {
          const body = JSON.stringify({
            message:
              'OCI runtime exec failed: exec failed: "sh": executable file not found in $PATH',
          });
          socket.end(
            `HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
          );
        }
      });
    });

    await new Promise<void>((resolve) => mockDocker.listen(0, "127.0.0.1", resolve));
    netServers.push(mockDocker);
    const address = mockDocker.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");

    const client = new DockerClient(`tcp://127.0.0.1:${address.port}`);
    const err = await client
      .exec("distroless", { cols: 80, rows: 24, signal: new AbortController().signal })
      .catch((e) => e);
    expect(err).toBeInstanceOf(DockerError);
    expect(err.status).toBe(404);
    expect(err.message).toContain("executable file not found");
  });
});
