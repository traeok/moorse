import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  COMPOSE_ACTIONS,
  CONTAINER_ACTIONS,
  type ComposeAction,
  type ComposeFileKind,
  type ContainerAction,
  type StreamEvent,
} from "../shared/types";
import type { Env } from "./config";
import { DockerError } from "./docker";
import { ConflictError, ForbiddenError, type Hub, NotFoundError, type Viewer } from "./hub";
import { encodeLogRows } from "./log-lines";
import { clampCols, clampRows, type ShellSocketData } from "./shell";
import {
  StackConflictError,
  StackForbiddenError,
  StackNotFoundError,
  StackValidationError,
} from "./stacks";
import { StaticFiles } from "./static";
import { errorMessage, log } from "./util";

/** Per-request facts the HTTP server knows and the app cannot work out itself. */
export interface Bindings {
  /** Address of whoever opened the connection, or null if unknown. */
  peer: string | null;
  /** Upgrades a WebSocket request when served by `Bun.serve`. */
  upgrade?: (request: Request, data: ShellSocketData) => boolean;
}

type AppContext = Context<{ Bindings: Bindings }>;

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PING_MS = 15_000;
const MAX_QUEUE = 2000;

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": [
    "default-src 'self'",
    "img-src 'self' data: https:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 426,
    message: string,
  ) {
    super(message);
  }
}

/** Waits for something to arrive in a queue, or for a timeout, whichever comes first. */
class Signal {
  private wake: (() => void) | null = null;
  notify(): void {
    this.wake?.();
  }
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      const self = this;
      function done() {
        clearTimeout(timer);
        self.wake = null;
        resolve();
      }
      this.wake = done;
    });
  }
}

function isAction(value: string): value is ContainerAction {
  return (CONTAINER_ACTIONS as readonly string[]).includes(value);
}

function isComposeAction(value: string): value is ComposeAction {
  return (COMPOSE_ACTIONS as readonly string[]).includes(value);
}

function isComposeFileKind(value: string): value is ComposeFileKind {
  return value === "compose" || value === "env";
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp(hub: Hub, env: Env) {
  const app = new Hono<{ Bindings: Bindings }>();
  const assets = new StaticFiles(env.staticDir);
  const icons = new StaticFiles(join(hub.config.dir, "icons"), {
    cache: false,
    allowed: /^\.(svg|png|jpe?g|webp|avif|ico)$/,
  });
  const { actions } = hub.config;

  /**
   * Who is asking. `tailscale serve` adds identity headers, but anyone who can
   * reach the port directly could forge them, so they only count when the
   * request came through a proxy on this machine.
   */
  function viewer(c: AppContext): Viewer {
    const fromProxy = env.trustProxy || LOOPBACK.has(c.env?.peer ?? "");
    const login = fromProxy ? (c.req.header("tailscale-user-login")?.toLowerCase() ?? null) : null;
    const name = fromProxy ? (c.req.header("tailscale-user-name") ?? null) : null;
    const allowed = actions.allow.length === 0 || (login !== null && actions.allow.includes(login));
    return { user: name ?? login, canAct: actions.enabled && allowed };
  }

  function assertCanMutate(c: AppContext): void {
    // A custom header cannot be sent across origins without a preflight we never
    // approve, which keeps other sites from clicking these buttons for the viewer.
    if (c.req.header("x-moorse") !== "1") throw new HttpError(403, "Missing X-Moorse header");
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin") throw new HttpError(403, "Cross-site requests are refused");
    if (!viewer(c).canAct) throw new HttpError(403, "This dashboard is read-only for you");
  }

  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
  });

  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    if (error instanceof NotFoundError || error instanceof StackNotFoundError) {
      return c.json({ error: error.message }, 404);
    }
    if (error instanceof ForbiddenError || error instanceof StackForbiddenError) {
      return c.json({ error: error.message }, 403);
    }
    if (error instanceof ConflictError || error instanceof StackConflictError) {
      return c.json({ error: error.message }, 409);
    }
    if (error instanceof StackValidationError) return c.json({ error: error.message }, 400);
    if (error instanceof DockerError) {
      const status = error.status === 404 ? 404 : error.status === 409 ? 409 : 502;
      return c.json({ error: error.message }, status);
    }
    log("error", `${c.req.method} ${c.req.path} failed:`, error);
    return c.json({ error: errorMessage(error) }, 500);
  });

  app.get("/api/health", (c) => c.json({ ok: true }));

  app.get("/api/state", (c) => {
    c.header("cache-control", "no-store");
    return c.json(hub.snapshot(viewer(c)));
  });

  app.get("/api/stream", (c) => {
    const who = viewer(c);
    c.header("cache-control", "no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      const queue: StreamEvent[] = [];
      const signal = new Signal();
      let open = true;
      const close = () => {
        open = false;
        signal.notify();
      };
      const unsubscribe = hub.subscribe((event) => {
        queue.push(event);
        // A browser that stopped reading gets cut off; it will reconnect and start fresh.
        if (queue.length > MAX_QUEUE) close();
        else signal.notify();
      });
      const unregister = hub.onClose(close);
      stream.onAbort(close);

      try {
        const init: StreamEvent = { type: "init", state: hub.snapshot(who) };
        await stream.writeSSE({ data: JSON.stringify(init), retry: 1500 });
        while (open) {
          if (queue.length === 0) {
            await signal.wait(PING_MS);
            if (open && queue.length === 0) await stream.write(": ping\n\n");
            continue;
          }
          for (const event of queue.splice(0)) {
            await stream.writeSSE({ data: JSON.stringify(event) });
          }
        }
      } finally {
        unsubscribe();
        unregister();
      }
    });
  });

  app.post("/api/machines/:machine/updates/check", async (c) => {
    assertCanMutate(c);
    const body = (await c.req.json().catch(() => null)) as { containerId?: unknown } | null;
    const containerId = typeof body?.containerId === "string" ? body.containerId : undefined;
    await hub.checkUpdates(c.req.param("machine"), containerId);
    c.header("cache-control", "no-store");
    return c.json({ ok: true });
  });

  app.post("/api/machines/:machine/containers/:container/update", async (c) => {
    assertCanMutate(c);
    const result = await hub.updateContainer(c.req.param("machine"), c.req.param("container"));
    log(
      "info",
      `updated ${c.req.param("container").slice(0, 12)} -> ${result.containerId.slice(0, 12)} on ${c.req.param("machine")} (${result.method})`,
    );
    c.header("cache-control", "no-store");
    return c.json(result);
  });

  app.post("/api/machines/:machine/containers/:container/:action", async (c) => {
    assertCanMutate(c);

    const action = c.req.param("action");
    if (!isAction(action)) throw new HttpError(400, `Unknown action "${action}"`);
    await hub.action(c.req.param("machine"), c.req.param("container"), action);
    log("info", `${action} ${c.req.param("container").slice(0, 12)} on ${c.req.param("machine")}`);
    return c.json({ ok: true });
  });

  app.get("/api/machines/:machine/stacks/:stack", async (c) => {
    c.header("cache-control", "no-store");
    const detail = await hub.stackDetail(c.req.param("machine"), c.req.param("stack"));
    return c.json(detail);
  });

  app.get("/api/machines/:machine/stacks/:stack/env", async (c) => {
    c.header("cache-control", "no-store");
    const canReveal = viewer(c).canAct;
    const envFile = await hub.stackEnv(c.req.param("machine"), c.req.param("stack"), canReveal);
    return c.json(envFile);
  });

  app.put("/api/machines/:machine/stacks/:stack/files/:file", async (c) => {
    assertCanMutate(c);
    const kind = c.req.param("file");
    if (!isComposeFileKind(kind)) throw new HttpError(400, `Unknown file "${kind}"`);
    const body = (await c.req.json().catch(() => null)) as { content?: unknown } | null;
    if (!body || typeof body.content !== "string") {
      throw new HttpError(400, "Expected JSON body with string content");
    }
    const detail = await hub.saveStackFile(
      c.req.param("machine"),
      c.req.param("stack"),
      kind,
      body.content,
    );
    log("info", `saved ${kind} for stack ${c.req.param("stack")} on ${c.req.param("machine")}`);
    c.header("cache-control", "no-store");
    return c.json(detail);
  });

  app.post("/api/machines/:machine/stacks", async (c) => {
    assertCanMutate(c);
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      compose?: unknown;
      env?: unknown;
    } | null;
    if (!body || typeof body.name !== "string" || typeof body.compose !== "string") {
      throw new HttpError(400, "Expected JSON body with name and compose");
    }
    const envContent = typeof body.env === "string" ? body.env : "";
    const detail = await hub.createStack(
      c.req.param("machine"),
      body.name,
      body.compose,
      envContent,
    );
    log("info", `created stack ${detail.name} on ${c.req.param("machine")}`);
    c.header("cache-control", "no-store");
    return c.json(detail, 201);
  });

  app.post("/api/machines/:machine/stacks/:stack/:action", async (c) => {
    assertCanMutate(c);
    const action = c.req.param("action");
    if (!isComposeAction(action)) throw new HttpError(400, `Unknown compose action "${action}"`);
    const run = await hub.runStackAction(c.req.param("machine"), c.req.param("stack"), action);
    log("info", `compose ${action} ${c.req.param("stack")} on ${c.req.param("machine")}`);
    c.header("cache-control", "no-store");
    return c.json({ ok: run.status === "done", run });
  });

  app.get("/api/machines/:machine/containers/:container/logs", (c) => {
    const tail = Math.min(2000, Math.max(1, Number(c.req.query("tail")) || 200));
    const follow = c.req.query("follow") !== "false";
    const abort = new AbortController();
    const lines = hub.logs(c.req.param("machine"), c.req.param("container"), {
      tail,
      follow,
      signal: abort.signal,
    });
    c.header("cache-control", "no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => abort.abort());
      const unregister = hub.onClose(() => abort.abort());
      try {
        for await (const batch of lines) {
          if (abort.signal.aborted) break;
          await stream.writeSSE({ data: JSON.stringify(batch) });
        }
        await stream.writeSSE({ event: "end", data: "{}" });
      } catch (error) {
        if (!abort.signal.aborted) {
          await stream.writeSSE({
            event: "failed",
            data: JSON.stringify({ error: errorMessage(error) }),
          });
        }
      } finally {
        unregister();
        abort.abort();
      }
    });
  });

  app.get("/api/machines/:machine/containers/:container/shell", (c) => {
    // WebSockets cannot send custom headers, so verify same-origin via Sec-Fetch-Site and Origin.
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin") throw new HttpError(403, "Cross-site requests are refused");
    const origin = c.req.header("origin");
    if (!origin) throw new HttpError(403, "Missing Origin header");
    const fromProxy = env.trustProxy || LOOPBACK.has(c.env?.peer ?? "");
    const forwardedHost = fromProxy
      ? c.req.header("x-forwarded-host")?.split(",")[0]?.trim()
      : undefined;
    const expectedHost = (
      forwardedHost ||
      c.req.header("host") ||
      new URL(c.req.url).host
    ).toLowerCase();
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      throw new HttpError(403, "Invalid Origin header");
    }
    if (originHost !== expectedHost) throw new HttpError(403, "Cross-origin requests are refused");
    if (!viewer(c).canAct) throw new HttpError(403, "This dashboard is read-only for you");

    const machineId = c.req.param("machine");
    const containerId = c.req.param("container");
    hub.checkShell(machineId, containerId);

    if (!c.env?.upgrade) throw new HttpError(426, "WebSocket upgrade required");
    const upgraded = c.env.upgrade(c.req.raw, {
      machineId,
      containerId,
      cols: clampCols(c.req.query("cols")),
      rows: clampRows(c.req.query("rows")),
      viaAgent: false,
      hub,
    });
    if (!upgraded) throw new HttpError(426, "WebSocket upgrade required");
    return new Response(null);
  });

  // The agent endpoints let another moorse show this machine. Off unless a token is set.
  app.use("/api/agent/*", async (c, next) => {
    if (!env.agentToken) throw new HttpError(404, "The agent is not enabled on this machine");
    const given = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    if (!sameToken(given, env.agentToken)) throw new HttpError(401, "Bad token");
    await next();
  });

  app.get("/api/agent/state", (c) => {
    const state = hub.agentState();
    if (!state) throw new HttpError(404, "This moorse has no local machine");
    c.header("cache-control", "no-store");
    return c.json(state);
  });

  app.post("/api/agent/updates/check", async (c) => {
    if (!actions.enabled) throw new HttpError(403, "Actions are turned off on that machine");
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const body = (await c.req.json().catch(() => null)) as { containerId?: unknown } | null;
    const containerId = typeof body?.containerId === "string" ? body.containerId : undefined;
    await hub.checkUpdates(machine, containerId);
    c.header("cache-control", "no-store");
    return c.json({ ok: true });
  });

  app.post("/api/agent/containers/:container/update", async (c) => {
    if (!actions.enabled) throw new HttpError(403, "Actions are turned off on that machine");
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const result = await hub.updateContainer(machine, c.req.param("container"));
    log(
      "info",
      `updated ${c.req.param("container").slice(0, 12)} -> ${result.containerId.slice(0, 12)} (via agent)`,
    );
    c.header("cache-control", "no-store");
    return c.json(result);
  });

  app.post("/api/agent/containers/:container/:action", async (c) => {
    if (!actions.enabled) throw new HttpError(403, "Actions are turned off on that machine");
    const action = c.req.param("action");
    if (!isAction(action)) throw new HttpError(400, `Unknown action "${action}"`);
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    await hub.action(machine, c.req.param("container"), action);
    log("info", `${action} ${c.req.param("container").slice(0, 12)} (via agent)`);
    return c.json({ ok: true });
  });

  app.get("/api/agent/containers/:container/logs", (c) => {
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const abort = new AbortController();
    c.req.raw.signal.addEventListener("abort", () => abort.abort());
    const lines = hub.logs(machine, c.req.param("container"), {
      tail: Math.min(2000, Math.max(1, Number(c.req.query("tail")) || 200)),
      follow: c.req.query("follow") !== "false",
      signal: abort.signal,
    });
    const unregister = hub.onClose(() => abort.abort());
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await lines.next();
          if (done) {
            unregister();
            controller.close();
          } else {
            for (const row of encodeLogRows(value)) controller.enqueue(row);
          }
        } catch (error) {
          unregister();
          controller.error(error);
        }
      },
      cancel() {
        unregister();
        abort.abort();
      },
    });
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" },
    });
  });

  app.get("/api/agent/containers/:container/shell", (c) => {
    if (!actions.enabled) throw new HttpError(403, "Actions are turned off on that machine");
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const containerId = c.req.param("container");
    hub.checkShell(machine, containerId);

    if (!c.env?.upgrade) throw new HttpError(426, "WebSocket upgrade required");
    const upgraded = c.env.upgrade(c.req.raw, {
      machineId: machine,
      containerId,
      cols: clampCols(c.req.query("cols")),
      rows: clampRows(c.req.query("rows")),
      viaAgent: true,
      hub,
    });
    if (!upgraded) throw new HttpError(426, "WebSocket upgrade required");
    return new Response(null);
  });

  app.get("/api/agent/stacks/:stack", async (c) => {
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    c.header("cache-control", "no-store");
    return c.json(await hub.stackDetail(machine, c.req.param("stack")));
  });

  app.get("/api/agent/stacks/:stack/env", async (c) => {
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const canReveal = actions.enabled && c.req.query("redacted") !== "1";
    c.header("cache-control", "no-store");
    return c.json(await hub.stackEnv(machine, c.req.param("stack"), canReveal));
  });

  app.put("/api/agent/stacks/:stack/files/:file", async (c) => {
    if (!actions.enabled) throw new HttpError(403, "Actions are turned off on that machine");
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const kind = c.req.param("file");
    if (!isComposeFileKind(kind)) throw new HttpError(400, `Unknown file "${kind}"`);
    const body = (await c.req.json().catch(() => null)) as { content?: unknown } | null;
    if (!body || typeof body.content !== "string") {
      throw new HttpError(400, "Expected JSON body with string content");
    }
    const detail = await hub.saveStackFile(machine, c.req.param("stack"), kind, body.content);
    log("info", `saved ${kind} for stack ${c.req.param("stack")} (via agent)`);
    c.header("cache-control", "no-store");
    return c.json(detail);
  });

  app.post("/api/agent/stacks", async (c) => {
    if (!actions.enabled) throw new HttpError(403, "Actions are turned off on that machine");
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      compose?: unknown;
      env?: unknown;
    } | null;
    if (!body || typeof body.name !== "string" || typeof body.compose !== "string") {
      throw new HttpError(400, "Expected JSON body with name and compose");
    }
    const detail = await hub.createStack(
      machine,
      body.name,
      body.compose,
      typeof body.env === "string" ? body.env : "",
    );
    log("info", `created stack ${detail.name} (via agent)`);
    c.header("cache-control", "no-store");
    return c.json(detail, 201);
  });

  app.post("/api/agent/stacks/:stack/:action", async (c) => {
    if (!actions.enabled) throw new HttpError(403, "Actions are turned off on that machine");
    const machine = hub.localMachineId;
    if (!machine) throw new HttpError(404, "This moorse has no local machine");
    const action = c.req.param("action");
    if (!isComposeAction(action)) throw new HttpError(400, `Unknown compose action "${action}"`);
    const run = await hub.runStackAction(machine, c.req.param("stack"), action);
    log("info", `compose ${action} ${c.req.param("stack")} (via agent)`);
    c.header("cache-control", "no-store");
    return c.json({ ok: run.status === "done", run });
  });

  app.all("/api/*", () => {
    throw new HttpError(404, "No such endpoint");
  });

  app.get("/icons/*", async (c) => {
    const response = await icons.serve(c.req.path.slice("/icons".length), c.req.raw);
    if (!response) throw new HttpError(404, "No such icon");
    response.headers.set("cache-control", "public, max-age=3600");
    return response;
  });

  app.get("*", async (c) => {
    const path = c.req.path;
    const file = await assets.serve(path, c.req.raw, path.startsWith("/assets/"));
    if (file) return file;
    // Anything that is not a file is a client-side route, except a missing asset.
    if (/\.[a-z0-9]+$/i.test(path)) throw new HttpError(404, "Not found");
    const index = await assets.serve("/index.html", c.req.raw);
    if (index) return index;
    return c.text(
      "moorse is running, but the interface has not been built. Run `bun run build`, or use `bun run dev`.",
      503,
    );
  });

  return app;
}
