import { resolve } from "node:path";
import type {
  ComposeAction,
  ComposeFileKind,
  ComposeRun,
  ContainerAction,
  ContainerInfo,
  ContainerUpdateResult,
  DockerStatus,
  FsUsage,
  LogLine,
  MachineInfo,
  ShellServerEvent,
  StackDetail,
  StackEnvResponse,
  StackSummary,
  SystemSample,
  UpdatesState,
} from "../shared/types";
import { readAgentState } from "./agent-state";
import type { Config, Env, MachineConfig } from "./config";
import { ContainerCollector, detectSelfId } from "./containers";
import { DockerClient, DockerError, findDockerSocket } from "./docker";
import { ByteLines, MAX_LOG_ROW_BYTES, readLogRow } from "./log-lines";
import type { ShellOptions, ShellSession } from "./shell";
import { StackManager } from "./stacks";
import { LinuxSystemReader, type VitalsReader } from "./system";
import { DarwinSystemReader } from "./system-darwin";
import { ContainerUpdateManager } from "./updates";
import { errorMessage, every, log } from "./util";

/** While Docker is not answering it is asked this often: what the alert engine is told must never be more than a few seconds old. */
const DOCKER_RETRY_MS = 5_000;

export type SourceEvent =
  | { type: "sys"; info: MachineInfo | null; sample: SystemSample; fs: FsUsage[] }
  | { type: "ctr"; docker: DockerStatus; containers: ContainerInfo[] }
  | { type: "stacks"; stacks: StackSummary[]; canCreateStack: boolean }
  | { type: "updates"; updates: UpdatesState }
  | { type: "status"; online: boolean; error: string | null };

export interface LogOptions {
  tail: number;
  follow: boolean;
  signal: AbortSignal;
}

/** Something that reports one machine's vitals and containers, and can act on them. */
export interface MachineSource {
  start(emit: (event: SourceEvent) => void): void;
  stop(): void;
  action(containerId: string, action: ContainerAction): Promise<void>;
  checkUpdates(containerId?: string): Promise<void>;
  updateContainer(containerId: string): Promise<ContainerUpdateResult>;
  logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]>;
  shell(containerId: string, options: ShellOptions): Promise<ShellSession>;
  stackDetail(name: string): Promise<StackDetail>;
  stackEnv(name: string, canReveal: boolean): Promise<StackEnvResponse>;
  saveStackFile(name: string, kind: ComposeFileKind, content: string): Promise<StackDetail>;
  createStack(name: string, compose: string, env?: string): Promise<StackDetail>;
  runStackAction(name: string, action: ComposeAction): Promise<ComposeRun>;
}

/** What one moorse hands another over `/api/agent/state`. */
export interface AgentState {
  info: MachineInfo | null;
  sample: SystemSample | null;
  fs: FsUsage[];
  docker: DockerStatus;
  containers: ContainerInfo[];
  stacks: StackSummary[];
  canCreateStack: boolean;
  updates: UpdatesState;
}

function createSystemReader(root: string, mounts?: string[]): VitalsReader {
  return process.platform === "darwin"
    ? new DarwinSystemReader(mounts)
    : new LinuxSystemReader(root, mounts);
}

/** The machine this process runs on: the OS for vitals, the Docker socket for containers. */
export class LocalSource implements MachineSource {
  private readonly system: VitalsReader;
  private readonly docker: DockerClient;
  private readonly stacks: StackManager;
  private readonly updates: ContainerUpdateManager;
  private collector: ContainerCollector | null = null;
  private stops: (() => void)[] = [];
  private emit: (event: SourceEvent) => void = () => {};
  private info: MachineInfo | null = null;
  private fs: FsUsage[] = [];
  private fsAt = 0;
  private dockerVersion: string | null = null;
  private dockerDownSince = 0;
  /** Asks a Docker that is not answering again, whatever the container loop's interval. */
  private dockerRetry: ReturnType<typeof setTimeout> | undefined;
  private initialCheckTimer: ReturnType<typeof setTimeout> | undefined;
  private initialCheckScheduled = false;
  private lastDocker: DockerStatus = { available: false, error: null };
  private lastContainers: ContainerInfo[] = [];
  private pollingContainers = false;
  private stopped = false;

  constructor(
    machine: MachineConfig,
    private readonly config: Config,
    env: Env,
  ) {
    this.system = createSystemReader(env.hostRoot, machine.mounts);
    this.docker = new DockerClient(env.dockerHost ?? findDockerSocket);
    const stacksDir = config.stacks.dir ? resolve(config.dir, config.stacks.dir) : env.stacksDir;
    this.stacks = new StackManager(stacksDir, env.hostRoot, undefined, () => {
      if (!this.stopped) {
        this.emit({
          type: "stacks",
          stacks: this.stacks.summaries(),
          canCreateStack: this.stacks.canCreateStack,
        });
      }
    });
    this.updates = new ContainerUpdateManager(this.docker, config.updates.enabled, () => {
      if (this.stopped) return;
      this.emit({ type: "updates", updates: this.updates.state() });
      if (this.lastDocker.available && this.lastContainers.length > 0) {
        this.emit({
          type: "ctr",
          docker: this.lastDocker,
          containers: this.attachUpdates(this.lastContainers),
        });
      }
    });
  }

  start(emit: (event: SourceEvent) => void): void {
    this.emit = emit;
    const interval = this.config.sample.interval;

    void (async () => {
      const selfId = await detectSelfId();
      if (this.stopped) return;
      this.collector = new ContainerCollector(this.docker, this.config.containers, selfId);
      await this.system.sample().catch(() => {});
      // Stopped while starting: timers set now would never be cleared.
      if (this.stopped) return;
      this.emit({ type: "updates", updates: this.updates.state() });
      this.stops.push(
        every(interval, () => this.sampleSystem(), false),
        every(Math.max(interval * 2, 4000), () => this.pollContainers()),
        every(600_000, () => this.refreshInfo()),
      );
      if (this.config.updates.enabled) {
        this.stops.push(every(this.config.updates.interval, () => this.checkUpdates(), false));
      }
    })();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.dockerRetry);
    clearTimeout(this.initialCheckTimer);
    for (const stop of this.stops) stop();
    this.stops = [];
    this.system.stop();
  }

  private attachUpdates(containers: ContainerInfo[]): ContainerInfo[] {
    return containers.map((container) => ({
      ...container,
      update: this.updates.forContainer(container.id),
    }));
  }

  private async refreshInfo(): Promise<void> {
    this.info = { ...(await this.system.info()), docker: this.dockerVersion };
  }

  private async sampleSystem(): Promise<void> {
    const sample = await this.system.sample();
    if (this.stopped) return;
    if (sample.t - this.fsAt > 30_000) {
      this.fs = await this.system.filesystems();
      this.fsAt = sample.t;
    }
    if (!this.info) await this.refreshInfo();
    if (this.stopped) return;
    this.emit({ type: "sys", info: this.info, sample, fs: this.fs });
    this.emit({ type: "status", online: true, error: null });
  }

  /** @param retry asked by the retry timer, which keeps its own time */
  private async pollContainers(retry = false): Promise<void> {
    if (!this.collector || this.pollingContainers || this.stopped) return;
    // While Docker is unreachable, the retry timer asks it again; the loop does not ask sooner.
    // Less than none has passed when the clock was set back: that counts as expired.
    const downFor = Date.now() - this.dockerDownSince;
    if (!retry && this.dockerDownSince && downFor >= 0 && downFor < DOCKER_RETRY_MS) return;
    this.pollingContainers = true;
    try {
      const containers = await this.collector.poll();
      if (this.stopped) return;
      if (this.dockerVersion === null) {
        this.dockerVersion = await this.docker.version().catch(() => null);
        if (this.info) this.info = { ...this.info, docker: this.dockerVersion };
      }
      if (this.stopped) return;
      this.dockerDownSince = 0;
      clearTimeout(this.dockerRetry);
      this.updates.prune(new Set(containers.map((c) => c.id)));
      this.lastDocker = { available: true, error: null };
      this.lastContainers = containers;
      this.emit({
        type: "ctr",
        docker: this.lastDocker,
        containers: this.attachUpdates(containers),
      });
      if (this.config.updates.enabled && !this.initialCheckScheduled && containers.length > 0) {
        this.initialCheckScheduled = true;
        this.initialCheckTimer = setTimeout(() => {
          if (!this.stopped) void this.checkUpdates();
        }, 3000);
      }
      const stacks = await this.stacks.refresh(this.collector.composeProjects());
      if (!this.stopped) {
        this.emit({ type: "stacks", stacks, canCreateStack: this.stacks.canCreateStack });
      }
    } catch (error) {
      if (this.stopped) return;
      if (!this.dockerDownSince) log("warn", "Docker unavailable:", error);
      this.dockerDownSince = Date.now();
      this.dockerVersion = null;
      clearTimeout(this.dockerRetry);
      this.dockerRetry = setTimeout(() => void this.pollContainers(true), DOCKER_RETRY_MS);
      const message = error instanceof DockerError ? error.message : errorMessage(error);
      this.lastDocker = { available: false, error: message };
      this.lastContainers = [];
      this.emit({ type: "ctr", docker: this.lastDocker, containers: [] });
      const stacks = await this.stacks.refresh([]);
      if (!this.stopped) {
        this.emit({ type: "stacks", stacks, canCreateStack: this.stacks.canCreateStack });
      }
    } finally {
      this.pollingContainers = false;
    }
  }

  async action(containerId: string, action: ContainerAction): Promise<void> {
    await this.docker.action(containerId, action);
    this.dockerDownSince = 0;
    void this.pollContainers();
  }

  async checkUpdates(containerId?: string): Promise<void> {
    if (!this.collector) return;
    const targets = this.collector.updateTargets();
    if (containerId) {
      const target = targets.find((t) => t.id === containerId);
      if (!target) return;
      await this.updates.checkOne(target);
      return;
    }
    await this.updates.checkAll(targets);
  }

  async updateContainer(containerId: string): Promise<ContainerUpdateResult> {
    const target = this.collector?.updateTargets().find((t) => t.id === containerId);
    if (!target) throw new Error("No such container");
    const result = await this.updates.updateContainer(target, this.stacks);
    this.dockerDownSince = 0;
    await this.pollContainers();
    return result;
  }

  logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]> {
    return this.docker.logs(containerId, options);
  }

  shell(containerId: string, options: ShellOptions): Promise<ShellSession> {
    return this.docker.exec(containerId, options);
  }

  stackDetail(name: string): Promise<StackDetail> {
    return this.stacks.detail(name);
  }

  stackEnv(name: string, canReveal: boolean): Promise<StackEnvResponse> {
    return this.stacks.readEnvFile(name, canReveal);
  }

  saveStackFile(name: string, kind: ComposeFileKind, content: string): Promise<StackDetail> {
    return this.stacks.saveFile(name, kind, content);
  }

  createStack(name: string, compose: string, env?: string): Promise<StackDetail> {
    return this.stacks.create(name, compose, env);
  }

  async runStackAction(name: string, action: ComposeAction): Promise<ComposeRun> {
    const run = await this.stacks.run(name, action);
    this.dockerDownSince = 0;
    await this.pollContainers();
    if (action === "update" && run.status === "done" && this.config.updates.enabled) {
      const members = (this.collector?.updateTargets() ?? []).filter((t) => t.project === name);
      for (const member of members) void this.updates.checkOne(member);
    }
    return run;
  }
}

/** A machine read through another moorse's agent endpoints. */
export class RemoteSource implements MachineSource {
  private readonly base: string;
  private stopLoop: (() => void) | null = null;
  private emit: (event: SourceEvent) => void = () => {};
  private lastSampleAt = 0;
  private wasOnline: boolean | null = null;
  /** What was wrong with the last answer, when that is why the machine counts as unreachable. */
  private unreadable: string | null = null;
  /** Ids of the containers whose link was dropped from the last answer, and the log has said so. */
  private unlinked = new Set<string>();
  /** Aborted by stop(), which also hangs up on a poll still in flight. */
  private readonly stopping = new AbortController();

  constructor(
    private readonly machine: MachineConfig,
    private readonly interval: number,
  ) {
    this.base = (machine.url ?? "").replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    return this.machine.token ? { authorization: `Bearer ${this.machine.token}` } : {};
  }

  start(emit: (event: SourceEvent) => void): void {
    this.emit = emit;
    this.stopLoop = every(this.interval, () => this.poll());
  }

  stop(): void {
    this.stopLoop?.();
    this.stopping.abort();
  }

  private get stopped(): boolean {
    return this.stopping.signal.aborted;
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    try {
      const response = await fetch(`${this.base}/api/agent/state`, {
        headers: this.headers(),
        signal: AbortSignal.any([
          this.stopping.signal,
          AbortSignal.timeout(Math.max(this.interval * 2, 5000)),
        ]),
      });
      if (this.stopped) return;
      if (!response.ok) throw new Error(await failureText(response));
      const answer = readAgentState(await response.text());
      if (this.stopped) return;
      // Nothing of an answer that does not fit is used: the machine might as well not have answered.
      if (!answer.ok) {
        throw new UnreadableAnswer(
          `${this.name} sent an answer moorse could not read (${answer.problem})`,
        );
      }
      const { state } = answer;
      this.warnOfLinks(answer.unlinked);
      if (this.wasOnline !== true) {
        this.wasOnline = true;
        this.emit({ type: "status", online: true, error: null });
      }
      if (state.sample && state.sample.t !== this.lastSampleAt) {
        this.lastSampleAt = state.sample.t;
        // Restamp with our own clock so every machine shares one time axis.
        const sample = { ...state.sample, t: Date.now() };
        this.emit({ type: "sys", info: state.info, sample, fs: state.fs });
      }
      this.emit({ type: "ctr", docker: state.docker, containers: state.containers });
      this.emit({
        type: "stacks",
        stacks: state.stacks,
        canCreateStack: state.canCreateStack,
      });
      this.emit({ type: "updates", updates: state.updates });
    } catch (error) {
      // Stopped while the request was out: whatever came of it is not to be reported.
      if (this.stopped) return;
      // Said once per outage, and once more whenever an unreadable answer is wrong in a new way.
      const unreadable = error instanceof UnreadableAnswer ? error.message : null;
      if (this.wasOnline !== false || (unreadable !== null && unreadable !== this.unreadable)) {
        log("warn", `Machine ${this.machine.id} unreachable:`, error);
      }
      this.unreadable = unreadable;
      this.wasOnline = false;
      this.emit({ type: "status", online: false, error: describeRemoteFailure(error) });
    }
  }

  /** The machine as the config names it. */
  private get name(): string {
    return this.machine.name ?? this.machine.id;
  }

  /**
   * Says once per container that its link was dropped. A container that is gone, or whose
   * link is fine again, is forgotten, as the local collector forgets one that is removed.
   */
  private warnOfLinks(unlinked: ContainerInfo[]): void {
    for (const container of unlinked) {
      if (this.unlinked.has(container.id)) continue;
      // The name is the other machine's to choose: quoted, so it cannot break out of its line.
      const name = JSON.stringify(container.name.slice(0, 100));
      log(
        "warn",
        `Ignoring the link ${this.name} sent for ${name}: a link cannot be a javascript:, data: or vbscript: address`,
      );
    }
    this.unlinked = new Set(unlinked.map((container) => container.id));
  }

  async action(containerId: string, action: ContainerAction): Promise<void> {
    const response = await fetch(
      `${this.base}/api/agent/containers/${encodeURIComponent(containerId)}/${action}`,
      { method: "POST", headers: this.headers(), signal: AbortSignal.timeout(40_000) },
    );
    if (!response.ok) throw new Error(await failureText(response));
    void this.poll();
  }

  async checkUpdates(containerId?: string): Promise<void> {
    const response = await fetch(`${this.base}/api/agent/updates/check`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify(containerId ? { containerId } : {}),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(await failureText(response));
    await this.poll();
  }

  async updateContainer(containerId: string): Promise<ContainerUpdateResult> {
    const response = await fetch(
      `${this.base}/api/agent/containers/${encodeURIComponent(containerId)}/update`,
      { method: "POST", headers: this.headers(), signal: AbortSignal.timeout(300_000) },
    );
    if (!response.ok) throw new Error(await failureText(response));
    const result = (await response.json()) as ContainerUpdateResult;
    await this.poll();
    return result;
  }

  async *logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]> {
    const query = new URLSearchParams({
      tail: String(options.tail),
      follow: String(options.follow),
    });
    const response = await fetch(
      `${this.base}/api/agent/containers/${encodeURIComponent(containerId)}/logs?${query}`,
      { headers: this.headers(), signal: options.signal },
    );
    if (!response.ok || !response.body) throw new Error(await failureText(response));
    // The agent streams newline-delimited JSON, one batch of lines per row.
    const reader = response.body.getReader();
    const rows = new ByteLines(MAX_LOG_ROW_BYTES);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const { text, truncated } of rows.push(value)) {
          if (truncated) throw new Error(`${this.name} sent a log row larger than 1 MiB`);
          if (text.trim()) yield readLogRow(text, this.name);
        }
      }
      const last = rows.flush();
      if (last.trim()) yield readLogRow(last, this.name);
    } catch (error) {
      if (!options.signal.aborted) throw error;
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  shell(containerId: string, options: ShellOptions): Promise<ShellSession> {
    const wsBase = this.base.replace(/^http(?=:\/\/)/i, "ws").replace(/^https(?=:\/\/)/i, "wss");
    const query = new URLSearchParams({
      cols: String(options.cols),
      rows: String(options.rows),
    });
    const url = `${wsBase}/api/agent/containers/${encodeURIComponent(containerId)}/shell?${query}`;

    return new Promise((resolve, reject) => {
      if (options.signal.aborted) {
        reject(new Error("Shell cancelled"));
        return;
      }

      // Bun's WebSocket accepts `{ headers }`; DOM's lib types only list subprotocols.
      const ws = new WebSocket(url, { headers: this.headers() } as unknown as string[]);
      ws.binaryType = "arraybuffer";

      let settled = false;
      let closed = false;
      const dataListeners: ((chunk: Uint8Array) => void)[] = [];
      const exitListeners: ((code: number | null, error?: string) => void)[] = [];
      const pending: Uint8Array[] = [];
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

      const close = () => {
        if (closed) return;
        closed = true;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000);
        }
      };

      const onAbort = () => {
        close();
        if (!settled) {
          settled = true;
          reject(new Error("Shell cancelled"));
        }
      };
      options.signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          close();
          reject(new Error("The remote agent did not answer in time"));
        }
      }, 10_000);

      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          let parsed: ShellServerEvent;
          try {
            parsed = JSON.parse(event.data) as ShellServerEvent;
          } catch {
            return;
          }
          if (parsed.type === "ready" && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve({
              shell: parsed.shell,
              write(data) {
                if (!closed && ws.readyState === WebSocket.OPEN) ws.send(new Uint8Array(data));
              },
              resize(cols, rows) {
                if (!closed && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: "resize", cols, rows }));
                }
              },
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
            });
          } else if (parsed.type === "error") {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              close();
              reject(new Error(parsed.message));
            } else {
              emitExit(null, parsed.message);
            }
          } else if (parsed.type === "exit") {
            emitExit(parsed.code);
          }
          return;
        }
        if (event.data instanceof ArrayBuffer) {
          emitData(new Uint8Array(event.data));
        } else if (event.data instanceof Uint8Array) {
          emitData(event.data);
        }
      };

      ws.onerror = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        if (!settled) {
          settled = true;
          reject(new Error("Could not open a shell on the remote agent"));
        } else if (!closed) {
          emitExit(null, "Lost connection to the remote agent");
        }
      };

      ws.onclose = () => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        if (!settled) {
          settled = true;
          reject(new Error("The remote agent refused the shell connection"));
        } else if (!closed && !exited) {
          emitExit(null);
        }
      };
    });
  }

  async stackDetail(name: string): Promise<StackDetail> {
    const response = await fetch(`${this.base}/api/agent/stacks/${encodeURIComponent(name)}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(await failureText(response));
    return (await response.json()) as StackDetail;
  }

  async stackEnv(name: string, canReveal: boolean): Promise<StackEnvResponse> {
    const query = canReveal ? "" : "?redacted=1";
    const response = await fetch(
      `${this.base}/api/agent/stacks/${encodeURIComponent(name)}/env${query}`,
      {
        headers: this.headers(),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) throw new Error(await failureText(response));
    return (await response.json()) as StackEnvResponse;
  }

  async saveStackFile(name: string, kind: ComposeFileKind, content: string): Promise<StackDetail> {
    const response = await fetch(
      `${this.base}/api/agent/stacks/${encodeURIComponent(name)}/files/${kind}`,
      {
        method: "PUT",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ content }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) throw new Error(await failureText(response));
    void this.poll();
    return (await response.json()) as StackDetail;
  }

  async createStack(name: string, compose: string, env?: string): Promise<StackDetail> {
    const response = await fetch(`${this.base}/api/agent/stacks`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ name, compose, env }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(await failureText(response));
    void this.poll();
    return (await response.json()) as StackDetail;
  }

  async runStackAction(name: string, action: ComposeAction): Promise<ComposeRun> {
    const response = await fetch(
      `${this.base}/api/agent/stacks/${encodeURIComponent(name)}/${action}`,
      {
        method: "POST",
        headers: this.headers(),
        signal: AbortSignal.timeout(300_000),
      },
    );
    if (!response.ok) throw new Error(await failureText(response));
    const body = (await response.json()) as { run: ComposeRun };
    void this.poll();
    return body.run;
  }
}

/** The agent answered, but not with a state this moorse can use. */
class UnreadableAnswer extends Error {
  override name = "UnreadableAnswer";
}

const MAX_ERROR_BYTES = 8192;
const MAX_ERROR_LENGTH = 512;

async function failureText(response: Response): Promise<string> {
  const fallback = `The agent answered ${response.status}`;
  const reader = response.body?.getReader();
  try {
    if (response.status === 401 || response.status === 403) return "The agent rejected the token";
    if (response.status === 404) return "No moorse agent at that address";
    if (!reader) return fallback;
    const bytes = new Uint8Array(MAX_ERROR_BYTES);
    let used = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.length > bytes.length) return fallback;
      bytes.set(value, used);
      used += value.length;
    }
    const body = JSON.parse(new TextDecoder().decode(bytes.subarray(0, used)));
    if (typeof body?.error !== "string") return fallback;
    const message = body.error.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
    if (message.length > MAX_ERROR_LENGTH) return `${message.slice(0, MAX_ERROR_LENGTH - 1)}…`;
    return message || fallback;
  } catch {
    return fallback;
  } finally {
    reader?.cancel().catch(() => {});
  }
}

function describeRemoteFailure(error: unknown): string {
  const name = (error as Error | null)?.name ?? "";
  const code = (error as { code?: string } | null)?.code ?? "";
  if (name === "TimeoutError") return "Not answering";
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return "Connection refused";
  if (code === "ENOTFOUND") return "Host not found";
  const text = errorMessage(error);
  return /unable to connect|fetch failed/i.test(text) ? "Unreachable" : text;
}
