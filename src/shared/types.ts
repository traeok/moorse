/**
 * The wire contract between the server and the browser. Everything the
 * dashboard draws arrives in one of these shapes.
 */

export type ContainerState =
  | "running"
  | "exited"
  | "paused"
  | "restarting"
  | "created"
  | "dead"
  | "removing";

export type Health = "healthy" | "unhealthy" | "starting" | null;

export const CONTAINER_ACTIONS = ["start", "stop", "restart", "pause", "unpause"] as const;
export type ContainerAction = (typeof CONTAINER_ACTIONS)[number];

export const COMPOSE_ACTIONS = ["deploy", "update", "stop", "down"] as const;
export type ComposeAction = (typeof COMPOSE_ACTIONS)[number];

export type ComposeFileKind = "compose" | "env";
export type ComposeRunStatus = "running" | "done" | "failed";

export interface ComposeRunLine {
  /** Epoch milliseconds. */
  t: number;
  stream: "stdout" | "stderr" | "command";
  text: string;
}

export interface ComposeRun {
  action: ComposeAction;
  command: string;
  status: ComposeRunStatus;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  lines: ComposeRunLine[];
}

export interface StackSummary {
  /** Compose project / stack name (e.g. "media"). */
  name: string;
  /** Basename of the compose file (e.g. "compose.yaml"), or null if only seen via container labels. */
  file: string | null;
  /** Whether a `.env` file exists beside the compose file. */
  hasEnv: boolean;
  /** Whether the compose file can be read on this machine. */
  readable: boolean;
  /** Whether the stack files can be edited and compose commands executed. */
  editable: boolean;
  /** True when the container running moorse itself belongs to this stack. */
  self: boolean;
  /** Compose operation currently in flight on this stack, if any. */
  busy: ComposeAction | null;
  /** Most recent compose run for this stack, if any. */
  lastRun: ComposeRun | null;
}

export interface StackDetail extends StackSummary {
  /** Contents of the compose file, or null if not readable. */
  compose: string | null;
  /** Variable names defined in `.env` (keys only, never values), for `${VAR}` autocomplete. */
  envKeys: string[];
  /** Why the stack cannot be read or edited, when applicable. */
  reason: string | null;
}

export interface StackEnvResponse {
  /** Whether a `.env` file currently exists. */
  exists: boolean;
  /** False for read-only viewers, in which case values are redacted server-side. */
  canReveal: boolean;
  /** File content (with values redacted when `canReveal` is false). */
  content: string;
}

export interface PortMapping {
  host: number;
  container: number;
  proto: "tcp" | "udp";
}

export type ImageUpdateStatus =
  | "unknown"
  | "checking"
  | "up-to-date"
  | "available"
  | "pinned"
  | "local"
  | "error";

export interface ContainerUpdateInfo {
  status: ImageUpdateStatus;
  /** Local manifest digest (e.g. "sha256:..."), when known. */
  localDigest: string | null;
  /** Remote manifest digest from the registry, when known. */
  remoteDigest: string | null;
  /** Epoch milliseconds of the last check attempt. */
  checkedAt: number | null;
  /** Human-readable reason when status is "error". */
  error: string | null;
}

export type ContainerUpdatePhase =
  | "pulling"
  | "stopping"
  | "recreating"
  | "starting"
  | "done"
  | "failed";

export interface UpdatesState {
  /** Whether update checking is enabled on this machine. */
  enabled: boolean;
  /** True while an update check sweep is currently running. */
  checking: boolean;
  /** Epoch milliseconds of the last completed check sweep, if any. */
  lastCheckedAt: number | null;
  /** Containers currently being updated, keyed by container id. */
  updating: Record<string, ContainerUpdatePhase>;
}

export interface ContainerUpdateResult {
  ok: boolean;
  /** New container id after recreation (or existing id if unchanged). */
  containerId: string;
  /** How the update was executed. */
  method: "compose" | "docker" | "demo";
  /** Summary of the completed update. */
  message: string;
  /** Progress lines recorded during the update. */
  lines: string[];
}

export interface ContainerInfo {
  id: string;
  /** The Docker name, without the leading slash. */
  name: string;
  /** What the dashboard calls it: a `moorse.name` label, a config override, or the name. */
  label: string;
  image: string;
  state: ContainerState;
  health: Health;
  exitCode: number | null;
  /** The kernel killed it for running out of memory. */
  oomKilled: boolean;
  /** Left out of alerts, by a `moorse.alerts: "false"` label or a config override. */
  muted: boolean;
  /** Epoch milliseconds. */
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  restarts: number;
  /** Compose project, when the container belongs to one. */
  project: string | null;
  group: string | null;
  ports: PortMapping[];
  url: string | null;
  icon: string | null;
  /** True for the container moorse itself runs in. */
  self: boolean;
  /** Percent of one core, as `docker stats` reports it: 250 means two and a half cores. */
  cpu: number | null;
  /** Bytes, excluding reclaimable page cache. */
  mem: number | null;
  memLimit: number | null;
  /** Bytes per second. */
  netRx: number | null;
  netTx: number | null;
  cpuHistory: number[];
  memHistory: number[];
  /** Bytes per second, a reading at the same index in both. */
  netRxHistory: number[];
  netTxHistory: number[];
  /** Image update check state, or null when not checked / disabled. */
  update: ContainerUpdateInfo | null;
}

export interface MachineInfo {
  hostname: string;
  os: string;
  kernel: string;
  arch: string;
  cpuModel: string;
  cores: number;
  /** Epoch milliseconds. */
  bootTime: number;
  docker: string | null;
}

export interface FsUsage {
  mount: string;
  device: string;
  type: string;
  total: number;
  used: number;
  avail: number;
}

/** One GPU's reading. */
export interface GpuReading {
  /** What the system calls it, when it says: a model name, or only the maker. */
  name: string | null;
  /** 0 to 100. */
  usage: number;
  /** Bytes. */
  memUsed: number | null;
  memTotal: number | null;
  /** Degrees Celsius. */
  temp: number | null;
}

export interface SystemSample {
  t: number;
  /** 0 to 100 across every core. */
  cpu: number;
  cores: number[];
  load: [number, number, number];
  memUsed: number;
  memCache: number;
  memTotal: number;
  swapUsed: number;
  swapTotal: number;
  /** Bytes per second. */
  netRx: number;
  netTx: number;
  diskRead: number;
  diskWrite: number;
  /** Degrees Celsius. */
  temp: number | null;
  /** Every GPU that could be read; empty when there is none. */
  gpus: GpuReading[];
}

/** Column-oriented history, one entry per sample, oldest first. */
export interface SeriesHistory {
  t: number[];
  cpu: number[];
  mem: number[];
  netRx: number[];
  netTx: number[];
  diskRead: number[];
  diskWrite: number[];
  /** The busiest GPU's usage, 0 for a sample without one. */
  gpu: number[];
}

export interface DockerStatus {
  available: boolean;
  error: string | null;
}

export interface MachineState {
  id: string;
  name: string;
  /** Hostname used to link published ports. Null means "whatever the browser used". */
  host: string | null;
  remote: boolean;
  online: boolean;
  error: string | null;
  info: MachineInfo | null;
  sample: SystemSample | null;
  fs: FsUsage[];
  history: SeriesHistory;
  docker: DockerStatus;
  containers: ContainerInfo[];
  stacks: StackSummary[];
  /** Whether new stacks can be created on this machine. */
  canCreateStack: boolean;
  /** Container image update check state and in-flight updates. */
  updates: UpdatesState;
}

export type ServiceStatus = "up" | "down" | "pending";

export interface ServicePoint {
  t: number;
  ok: boolean;
  /** Milliseconds; null when the check failed. */
  ms: number | null;
}

export interface ServiceState {
  id: string;
  name: string;
  kind: "http" | "tcp";
  /** Where a click goes. */
  url: string | null;
  /** What the check talks to, shortened for display. */
  target: string;
  group: string | null;
  icon: string | null;
  status: ServiceStatus;
  latency: number | null;
  /** Why the last check failed. */
  message: string | null;
  /** Epoch milliseconds of the last change of status. */
  since: number | null;
  history: ServicePoint[];
}

export type TileType =
  | "cpu"
  | "gpu"
  | "memory"
  | "network"
  | "storage"
  | "host"
  | "containers"
  | "services"
  | "busiest";

export interface TileSpec {
  type: TileType;
  /** 1-based grid placement on the 12 by 8 desktop grid. */
  col?: number;
  row?: number;
  w: number;
  h: number;
}

export interface DashState {
  title: string;
  version: string;
  demo: boolean;
  /** Milliseconds between vitals samples. */
  interval: number;
  /** Milliseconds of history the server keeps. */
  window: number;
  /** The Tailscale login of the viewer, when `tailscale serve` supplies one. */
  user: string | null;
  /** Whether this viewer may start, stop and restart containers. */
  canAct: boolean;
  portLinks: boolean;
  layout: TileSpec[] | null;
  machines: MachineState[];
  services: ServiceState[];
}

/** Server-sent events on `/api/stream`. */
export type StreamEvent =
  | { type: "init"; state: DashState }
  | {
      type: "sys";
      id: string;
      info: MachineInfo | null;
      sample: SystemSample;
      fs: FsUsage[];
    }
  | { type: "ctr"; id: string; docker: DockerStatus; containers: ContainerInfo[] }
  | { type: "stacks"; id: string; stacks: StackSummary[]; canCreateStack: boolean }
  | { type: "updates"; id: string; updates: UpdatesState }
  | { type: "status"; id: string; online: boolean; error: string | null }
  | { type: "svc"; service: ServiceState };

export interface LogLine {
  /** Epoch milliseconds, when Docker supplied a timestamp. */
  t: number | null;
  stream: "stdout" | "stderr";
  text: string;
}

export interface ApiError {
  error: string;
}

/** Control frames sent from the browser to `/api/machines/:machine/containers/:container/shell`. */
export type ShellClientEvent = { type: "resize"; cols: number; rows: number };

/** Control frames sent from the server over the shell WebSocket; raw PTY output uses binary frames. */
export type ShellServerEvent =
  | { type: "ready"; shell: string }
  | { type: "exit"; code: number | null }
  | { type: "error"; message: string };
