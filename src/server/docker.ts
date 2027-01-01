import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";
import type { ContainerAction, LogLine } from "../shared/types";
import { ByteLines } from "./log-lines";
import type { ShellOptions, ShellSession } from "./shell";

/**
 * A small client for the parts of the Docker Engine API the dashboard uses.
 * Talks to a unix socket or a tcp:// address, so a socket proxy works too.
 */

export interface DockerListEntry {
  Id: string;
  Names: string[];
  Image: string;
  ImageID?: string;
  State: string;
  Status: string;
  Created: number;
  Labels: Record<string, string> | null;
  Ports: { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }[] | null;
}

export interface DockerNetworkEndpoint {
  Aliases?: string[] | null;
  Links?: string[] | null;
  IPAMConfig?: Record<string, unknown> | null;
  DriverOpts?: Record<string, string> | null;
  MacAddress?: string;
  NetworkID?: string;
  EndpointID?: string;
  Gateway?: string;
  IPAddress?: string;
}

export interface DockerInspect {
  Id: string;
  Name?: string;
  Image?: string;
  RestartCount?: number;
  Config?: {
    Tty?: boolean;
    Image?: string;
    Hostname?: string;
    Domainname?: string;
    MacAddress?: string;
    [key: string]: unknown;
  };
  HostConfig?: {
    NetworkMode?: string;
    AutoRemove?: boolean;
    [key: string]: unknown;
  };
  NetworkSettings?: {
    Networks?: Record<string, DockerNetworkEndpoint>;
  };
  State?: {
    Running?: boolean;
    Restarting?: boolean;
    StartedAt?: string;
    FinishedAt?: string;
    ExitCode?: number;
    OOMKilled?: boolean;
    Health?: { Status?: string };
  };
}

export interface DockerImageInspect {
  Id: string;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Os?: string;
  Architecture?: string;
  Variant?: string;
}

export interface DockerDistribution {
  Descriptor?: {
    mediaType?: string;
    digest?: string;
    size?: number;
  };
  Platforms?: {
    architecture?: string;
    os?: string;
    variant?: string;
  }[];
}

export interface DockerStats {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: Record<string, number>;
  };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
}

export class DockerError extends Error {
  override name = "DockerError";
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d) /;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escape codes is the point
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\r/g;

/** Splits "2026-01-02T03:04:05.123456789Z message" into a time and the text. */
export function parseLogLine(raw: string, stream: LogLine["stream"]): LogLine {
  const match = TIMESTAMP.exec(raw);
  if (!match) return { t: null, stream, text: raw.replace(ANSI, "") };
  const millis = (match[2] ?? "").slice(0, 3).padEnd(3, "0");
  const t = Date.parse(`${match[1]}.${millis}${match[3]}`);
  return {
    t: Number.isNaN(t) ? null : t,
    stream,
    text: raw.slice(match[0].length).replace(ANSI, ""),
  };
}

/**
 * Turns Docker's multiplexed log stream into lines. Each frame is an 8-byte
 * header (stream id, three zero bytes, big-endian length) and a payload;
 * containers with a TTY skip the framing and send raw bytes.
 */
export class LogDemuxer {
  private header = new Uint8Array(8);
  private headerBytes = 0;
  private remaining = 0;
  private partial = { stdout: new ByteLines(64 * 1024), stderr: new ByteLines(64 * 1024) };

  constructor(private readonly tty: boolean) {}

  push(chunk: Uint8Array): LogLine[] {
    const lines: LogLine[] = [];
    if (this.tty) {
      this.text("stdout", chunk, lines);
      return lines;
    }
    // Feed payloads straight to the line reader, even if a large frame is incomplete.
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.remaining) {
        const count = Math.min(8 - this.headerBytes, chunk.length - offset);
        this.header.set(chunk.subarray(offset, offset + count), this.headerBytes);
        this.headerBytes += count;
        offset += count;
        if (this.headerBytes < 8) break;
        this.remaining = new DataView(this.header.buffer).getUint32(4);
        this.headerBytes = 0;
      }
      const count = Math.min(this.remaining, chunk.length - offset);
      const stream = this.header[0] === 2 ? "stderr" : "stdout";
      this.text(stream, chunk.subarray(offset, offset + count), lines);
      offset += count;
      this.remaining -= count;
    }
    return lines;
  }

  /** Whatever was left without a trailing newline when the stream ended. */
  flush(): LogLine[] {
    const lines: LogLine[] = [];
    for (const stream of ["stdout", "stderr"] as const) {
      const text = this.partial[stream].flush();
      if (text) lines.push(parseLogLine(text, stream));
    }
    return lines;
  }

  private text(stream: LogLine["stream"], bytes: Uint8Array, out: LogLine[]): void {
    for (const { text, truncated } of this.partial[stream].push(bytes)) {
      const line = parseLogLine(text, stream);
      if (truncated) line.text += "… [truncated]";
      out.push(line);
    }
  }
}

interface Endpoint {
  base: string;
  unix?: string;
}

function parseHost(host: string): Endpoint {
  if (host.startsWith("unix://")) {
    return { base: "http://docker", unix: host.slice("unix://".length) };
  }
  if (host.startsWith("/")) return { base: "http://docker", unix: host };
  if (host.startsWith("tcp://")) return { base: `http://${host.slice("tcp://".length)}` };
  if (/^https?:\/\//.test(host)) return { base: host.replace(/\/+$/, "") };
  throw new DockerError(`Unsupported DOCKER_HOST "${host}"`);
}

const DEFAULT_SOCKET = "/var/run/docker.sock";
/** Docker Desktop, OrbStack and Colima keep their sockets in the home folder. */
const MAC_SOCKETS = [
  ".docker/run/docker.sock",
  ".orbstack/run/docker.sock",
  ".colima/default/docker.sock",
];

/**
 * The socket to use when DOCKER_HOST is unset. On a Mac the engine may start
 * after moorse does, so this is asked again for every request.
 */
export function findDockerSocket(
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
  exists: (path: string) => boolean = existsSync,
): string {
  if (platform !== "darwin" || exists(DEFAULT_SOCKET)) return DEFAULT_SOCKET;
  return MAC_SOCKETS.map((path) => join(home, path)).find(exists) ?? DEFAULT_SOCKET;
}

export class DockerClient {
  private readonly endpoint: () => Endpoint;

  /** Takes an address, or a function that is asked for one before every request. */
  constructor(host: string | (() => string)) {
    if (typeof host === "function") {
      this.endpoint = () => parseHost(host());
    } else {
      const fixed = parseHost(host);
      this.endpoint = () => fixed;
    }
  }

  private async request(
    path: string,
    init: {
      method?: string;
      timeout?: number;
      signal?: AbortSignal;
      body?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const signals = [init.signal, init.timeout ? AbortSignal.timeout(init.timeout) : undefined];
    const signal = AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined));
    const { base, unix } = this.endpoint();
    let response: Response;
    try {
      response = await fetch(base + path, {
        method: init.method ?? "GET",
        signal,
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(unix ? { unix } : {}),
      });
    } catch (error) {
      throw new DockerError(describeFailure(error, unix));
    }
    if (response.status >= 400) {
      let message = response.statusText;
      try {
        const body = (await response.json()) as { message?: string };
        if (body.message) message = body.message;
      } catch {
        // Not JSON; the status text will do.
      }
      throw new DockerError(message, response.status);
    }
    return response;
  }

  private async json<T>(path: string, timeout = 8000): Promise<T> {
    return (await (await this.request(path, { timeout })).json()) as T;
  }

  async version(): Promise<string> {
    return (await this.json<{ Version?: string }>("/version")).Version ?? "unknown";
  }

  list(): Promise<DockerListEntry[]> {
    return this.json<DockerListEntry[]>("/containers/json?all=true");
  }

  async inspect(id: string): Promise<DockerInspect> {
    return this.json<DockerInspect>(`/containers/${checkId(id)}/json`);
  }

  /** A single reading; CPU percent needs two of these, so the caller keeps the previous one. */
  async stats(id: string): Promise<DockerStats> {
    return this.json<DockerStats>(`/containers/${checkId(id)}/stats?stream=false&one-shot=true`);
  }

  async action(id: string, action: ContainerAction): Promise<void> {
    const query = action === "stop" || action === "restart" ? "?t=10" : "";
    // 304 means it was already in that state, which is as good as done.
    const response = await this.request(`/containers/${checkId(id)}/${action}${query}`, {
      method: "POST",
      timeout: 30_000,
    });
    await response.body?.cancel();
  }

  async inspectImage(nameOrId: string): Promise<DockerImageInspect> {
    return this.json<DockerImageInspect>(`/images/${encodeURIComponent(nameOrId)}/json`, 8000);
  }

  async distribution(ref: string): Promise<DockerDistribution> {
    return this.json<DockerDistribution>(`/distribution/${encodeURIComponent(ref)}/json`, 15_000);
  }

  /**
   * Pulls an image via `POST /images/create` and drains Docker's NDJSON progress
   * stream, throwing if the daemon reports an error frame.
   */
  async pullImage(
    fromImage: string,
    tag: string,
    onProgress?: (line: string) => void,
  ): Promise<void> {
    const query = new URLSearchParams({ fromImage, tag });
    const response = await this.request(`/images/create?${query}`, {
      method: "POST",
      timeout: 300_000,
    });
    if (!response.body) return;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let lastStatus = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          let frame: {
            status?: string;
            id?: string;
            error?: string;
            errorDetail?: { message?: string };
          };
          try {
            frame = JSON.parse(trimmed) as typeof frame;
          } catch {
            continue;
          }
          const err = frame.errorDetail?.message ?? frame.error;
          if (err) throw new DockerError(err);
          if (frame.status && onProgress) {
            // Skip noisy per-byte layer progress frames; keep meaningful milestones.
            const noisy = /^(Downloading|Extracting|Waiting|Verifying Checksum)$/i.test(
              frame.status,
            );
            if (!noisy) {
              const text = frame.id ? `${frame.id}: ${frame.status}` : frame.status;
              if (text !== lastStatus) {
                lastStatus = text;
                onProgress(text);
              }
            }
          }
        }
      }
      const rest = buffer.trim();
      if (rest) {
        try {
          const frame = JSON.parse(rest) as { error?: string; errorDetail?: { message?: string } };
          const err = frame.errorDetail?.message ?? frame.error;
          if (err) throw new DockerError(err);
        } catch (error) {
          if (error instanceof DockerError) throw error;
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  async renameContainer(id: string, name: string): Promise<void> {
    const query = new URLSearchParams({ name });
    const response = await this.request(`/containers/${checkId(id)}/rename?${query}`, {
      method: "POST",
      timeout: 15_000,
    });
    await response.body?.cancel();
  }

  async createContainer(
    name: string,
    body: Record<string, unknown>,
  ): Promise<{ Id: string; Warnings?: string[] }> {
    const query = new URLSearchParams({ name });
    const response = await this.request(`/containers/create?${query}`, {
      method: "POST",
      timeout: 30_000,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await response.json()) as { Id: string; Warnings?: string[] };
  }

  async removeContainer(id: string, force = false): Promise<void> {
    const query = force ? "?force=true" : "";
    const response = await this.request(`/containers/${checkId(id)}${query}`, {
      method: "DELETE",
      timeout: 30_000,
    });
    await response.body?.cancel();
  }

  async connectNetwork(
    network: string,
    containerId: string,
    endpointConfig?: Record<string, unknown>,
  ): Promise<void> {
    const response = await this.request(`/networks/${encodeURIComponent(network)}/connect`, {
      method: "POST",
      timeout: 15_000,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Container: checkId(containerId),
        ...(endpointConfig ? { EndpointConfig: endpointConfig } : {}),
      }),
    });
    await response.body?.cancel();
  }

  async *logs(
    id: string,
    options: { tail: number; follow: boolean; signal?: AbortSignal },
  ): AsyncGenerator<LogLine[]> {
    const tty = (await this.inspect(id)).Config?.Tty === true;
    const query = new URLSearchParams({
      stdout: "true",
      stderr: "true",
      timestamps: "true",
      tail: String(options.tail),
      follow: String(options.follow),
    });
    const response = await this.request(`/containers/${checkId(id)}/logs?${query}`, {
      signal: options.signal,
    });
    if (!response.body) return;
    const demux = new LogDemuxer(tty);
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = demux.push(value);
        if (lines.length > 0) yield lines;
      }
      const rest = demux.flush();
      if (rest.length > 0) yield rest;
    } catch (error) {
      if (!options.signal?.aborted)
        throw new DockerError(describeFailure(error, this.endpoint().unix));
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  /**
   * Opens an interactive TTY shell inside a running container via Docker's
   * `/containers/{id}/exec` + raw HTTP `Upgrade: tcp` hijack on `/exec/{id}/start`.
   */
  async exec(id: string, options: ShellOptions): Promise<ShellSession> {
    const safeContainer = checkId(id);
    // Prefer bash when installed (completion, history, colors), falling back to ash/sh on Alpine.
    const cmd = [
      "sh",
      "-c",
      "if command -v bash >/dev/null 2>&1; then exec bash; elif command -v ash >/dev/null 2>&1; then exec ash; else exec sh; fi",
    ];
    const created = await this.request(`/containers/${safeContainer}/exec`, {
      method: "POST",
      timeout: 10_000,
      signal: options.signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Env: ["TERM=xterm-256color", "COLORTERM=truecolor"],
        Cmd: cmd,
      }),
    });
    const { Id: execId } = (await created.json()) as { Id?: string };
    if (!execId || !SAFE_ID.test(execId)) {
      throw new DockerError("Docker did not return an exec id");
    }

    const endpoint = this.endpoint();
    const { socket, leftover } = await this.hijackExecStart(endpoint, execId, options);

    const dataListeners: ((chunk: Uint8Array) => void)[] = [];
    const exitListeners: ((code: number | null, error?: string) => void)[] = [];
    const pending: Uint8Array[] = [];
    if (leftover.byteLength > 0) pending.push(leftover);

    let closed = false;
    let exited: { code: number | null; error?: string } | null = null;

    const emitData = (chunk: Uint8Array) => {
      if (closed || chunk.byteLength === 0) return;
      if (dataListeners.length === 0) {
        pending.push(chunk);
        return;
      }
      for (const listener of dataListeners) listener(chunk);
    };

    const emitExit = (code: number | null, error?: string) => {
      if (exited) return;
      closed = true;
      exited = { code, error };
      for (const listener of exitListeners) listener(code, error);
    };

    const resize = (cols: number, rows: number) => {
      if (closed) return;
      void this.request(`/exec/${execId}/resize?h=${rows}&w=${cols}`, {
        method: "POST",
        timeout: 4000,
      })
        .then((res) => res.body?.cancel())
        .catch(() => {});
    };

    const close = () => {
      if (closed) return;
      closed = true;
      socket.destroy();
    };

    // Older Docker engines ignore ConsoleSize on /start, so send a resize once attached.
    resize(options.cols, options.rows);

    const onAbort = () => close();
    options.signal.addEventListener("abort", onAbort, { once: true });

    socket.on("data", (chunk: Buffer) => {
      emitData(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    });

    socket.on("error", (error: Error) => {
      options.signal.removeEventListener("abort", onAbort);
      if (!closed) emitExit(null, describeFailure(error, endpoint.unix));
    });

    socket.on("close", () => {
      options.signal.removeEventListener("abort", onAbort);
      if (closed || exited) return;
      void this.inspectExecExit(execId).then((code) => emitExit(code));
    });

    return {
      shell: "sh",
      write(data) {
        if (!closed && !socket.destroyed) socket.write(data);
      },
      resize,
      close,
      onData(listener) {
        dataListeners.push(listener);
        if (pending.length > 0) {
          for (const chunk of pending.splice(0)) listener(chunk);
        }
      },
      onExit(listener) {
        exitListeners.push(listener);
        if (exited) listener(exited.code, exited.error);
      },
    };
  }

  private async inspectExecExit(execId: string): Promise<number | null> {
    try {
      const info = await this.json<{ ExitCode?: number }>(`/exec/${execId}/json`, 2000);
      return typeof info.ExitCode === "number" ? info.ExitCode : null;
    } catch {
      return null;
    }
  }

  /**
   * Opens a raw connection to the Docker socket and performs the HTTP/1.1
   * `Upgrade: tcp` handshake for `/exec/{id}/start`.
   */
  private hijackExecStart(
    endpoint: Endpoint,
    execId: string,
    options: ShellOptions,
  ): Promise<{ socket: Socket; leftover: Uint8Array }> {
    return new Promise((resolve, reject) => {
      if (options.signal.aborted) {
        reject(new DockerError("Shell cancelled"));
        return;
      }

      const payload = JSON.stringify({
        Detach: false,
        Tty: true,
        ConsoleSize: [options.rows, options.cols],
      });
      const url = new URL(endpoint.base);
      const hostHeader = endpoint.unix ? "docker" : url.host;
      const requestBytes = [
        `POST /exec/${execId}/start HTTP/1.1`,
        `Host: ${hostHeader}`,
        "Content-Type: application/json",
        "Connection: Upgrade",
        "Upgrade: tcp",
        `Content-Length: ${Buffer.byteLength(payload)}`,
        "",
        payload,
      ].join("\r\n");

      const socket: Socket = endpoint.unix
        ? createConnection({ path: endpoint.unix })
        : url.protocol === "https:"
          ? connectTls({
              host: url.hostname,
              port: Number(url.port) || 443,
              servername: url.hostname,
            })
          : createConnection({ host: url.hostname, port: Number(url.port) || 80 });

      let settled = false;
      let raw: Buffer = Buffer.alloc(0);
      let status: number | null = null;
      let headerEnd = -1;
      const timer = setTimeout(() => {
        fail(new DockerError("Docker did not answer in time"));
      }, 10_000);

      const cleanup = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("end", onEnd);
        socket.off("close", onClose);
      };

      const fail = (error: DockerError) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.destroy();
        reject(error);
      };

      const onAbort = () => fail(new DockerError("Shell cancelled"));
      options.signal.addEventListener("abort", onAbort, { once: true });

      const parseErrorBody = (statusCode: number, bodyText: string) => {
        let message = `Docker exec failed (${statusCode})`;
        try {
          const parsed = JSON.parse(bodyText.trim()) as { message?: string };
          if (parsed.message) message = parsed.message;
        } catch {
          const clean = bodyText.trim();
          if (clean) message = clean;
        }
        return new DockerError(message, statusCode);
      };

      const onData = (chunk: Buffer) => {
        raw = raw.length === 0 ? chunk : Buffer.concat([raw, chunk]);
        if (headerEnd === -1) {
          headerEnd = raw.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (raw.length > 65_536) fail(new DockerError("Malformed response from Docker"));
            return;
          }
          const head = raw.subarray(0, headerEnd).toString("utf8");
          const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
          status = statusMatch ? Number(statusMatch[1]) : 500;
          if (status === 101) {
            settled = true;
            cleanup();
            const rest = raw.subarray(headerEnd + 4);
            resolve({
              socket,
              leftover: new Uint8Array(rest.buffer, rest.byteOffset, rest.byteLength),
            });
            return;
          }
        }
        if (status !== null && status !== 101 && raw.length > headerEnd + 4) {
          const bodyText = raw.subarray(headerEnd + 4).toString("utf8");
          if (bodyText.includes("}") || bodyText.length > 4096) {
            fail(parseErrorBody(status, bodyText));
          }
        }
      };

      const onError = (error: Error) => {
        fail(new DockerError(describeFailure(error, endpoint.unix)));
      };

      const onEnd = () => {
        if (status !== null && status !== 101) {
          fail(parseErrorBody(status, raw.subarray(headerEnd + 4).toString("utf8")));
        } else {
          fail(new DockerError("Docker closed the shell before it started"));
        }
      };

      const onClose = () => {
        if (!settled) onEnd();
      };

      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("end", onEnd);
      socket.on("close", onClose);
      socket.on("connect", () => {
        socket.write(requestBytes);
      });
    });
  }
}

function checkId(id: string): string {
  if (!SAFE_ID.test(id)) throw new DockerError("Invalid container id", 400);
  return id;
}

function describeFailure(error: unknown, socket: string | undefined): string {
  const code = (error as { code?: string } | null)?.code ?? "";
  const text = error instanceof Error ? error.message : String(error);
  if (code === "EACCES" || /permission denied|EACCES/i.test(text)) {
    return `Permission denied on ${socket ?? "the Docker API"}`;
  }
  if (code === "ENOENT" || /ENOENT|no such file/i.test(text)) {
    return `No Docker socket at ${socket ?? "the configured address"}`;
  }
  if (code === "ECONNREFUSED" || /ECONNREFUSED|refused/i.test(text)) {
    return "Docker is not accepting connections";
  }
  if (/timed? ?out|TimeoutError/i.test(text) || (error as Error | null)?.name === "TimeoutError") {
    return "Docker did not answer in time";
  }
  return text || "Could not reach Docker";
}
