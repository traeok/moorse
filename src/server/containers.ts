import { readFile } from "node:fs/promises";
import { isIncompleteLink, isUnsafeLink } from "../shared/links";
import type { ContainerInfo, ContainerState, Health, PortMapping } from "../shared/types";
import type { Config } from "./config";
import type { DockerClient, DockerInspect, DockerListEntry, DockerStats } from "./docker";
import { globToRegExp, log, mapPool } from "./util";

const STATES: ContainerState[] = [
  "running",
  "exited",
  "paused",
  "restarting",
  "created",
  "dead",
  "removing",
];

/** Reads health out of the status line, e.g. "Up 2 hours (healthy)". */
export function parseHealth(status: string): Health {
  if (/\(healthy\)/.test(status)) return "healthy";
  if (/\(unhealthy\)/.test(status)) return "unhealthy";
  if (/health: starting/.test(status)) return "starting";
  return null;
}

export function parsePorts(ports: DockerListEntry["Ports"]): PortMapping[] {
  const seen = new Map<string, PortMapping>();
  for (const port of ports ?? []) {
    if (!port.PublicPort) continue;
    const proto = port.Type === "udp" ? "udp" : "tcp";
    // The same mapping is listed once for IPv4 and once for IPv6.
    seen.set(`${port.PublicPort}/${proto}`, {
      host: port.PublicPort,
      container: port.PrivatePort,
      proto,
    });
  }
  return [...seen.values()].sort((a, b) => a.host - b.host);
}

function parseTime(value: string | undefined): number | null {
  if (!value || value.startsWith("0001-")) return null;
  const t = Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isNaN(t) ? null : t;
}

export interface UsageCounters {
  cpuTotal: number;
  cpuSystem: number;
  rx: number;
  tx: number;
  at: number;
}

export interface Usage {
  cpu: number | null;
  mem: number | null;
  memLimit: number | null;
  netRx: number | null;
  netTx: number | null;
  counters: UsageCounters;
}

/** Derives rates from one stats reading and the counters kept from the previous one. */
export function computeUsage(
  stats: DockerStats,
  prev: UsageCounters | undefined,
  now: number,
): Usage {
  const cpuTotal = stats.cpu_stats?.cpu_usage?.total_usage ?? 0;
  const cpuSystem = stats.cpu_stats?.system_cpu_usage ?? 0;
  const online =
    stats.cpu_stats?.online_cpus || stats.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;

  let cpu: number | null = null;
  if (prev) {
    const used = cpuTotal - prev.cpuTotal;
    const system = cpuSystem - prev.cpuSystem;
    if (system > 0 && used >= 0) cpu = (used / system) * online * 100;
  }

  const memory = stats.memory_stats;
  let mem: number | null = null;
  if (memory?.usage !== undefined) {
    const cache = memory.stats?.inactive_file ?? memory.stats?.total_inactive_file ?? 0;
    mem = Math.max(0, memory.usage - cache);
  }

  let rx = 0;
  let tx = 0;
  const networks = Object.values(stats.networks ?? {});
  for (const network of networks) {
    rx += network.rx_bytes ?? 0;
    tx += network.tx_bytes ?? 0;
  }
  const seconds = prev ? (now - prev.at) / 1000 : 0;
  const hasNet = networks.length > 0 && seconds > 0;

  return {
    cpu,
    mem,
    memLimit: memory?.limit && memory.limit < 2 ** 50 ? memory.limit : null,
    netRx: hasNet && prev ? Math.max(0, (rx - prev.rx) / seconds) : null,
    netTx: hasNet && prev ? Math.max(0, (tx - prev.tx) / seconds) : null,
    counters: { cpuTotal, cpuSystem, rx, tx, at: now },
  };
}

const SELF_MOUNTS = new Set(["/etc/hostname", "/etc/hosts", "/etc/resolv.conf"]);

/**
 * Reads this container's id out of /proc/self/mountinfo. The engine bind-mounts
 * /etc/hostname and friends from a directory named after the container. Only
 * those lines count: with the host's root mounted, the table also lists every
 * other container's directories.
 */
export function selfIdFromMountinfo(text: string): string | null {
  for (const line of text.split("\n")) {
    // id, parent, major:minor, root, mount point, ...
    const fields = line.split(" ");
    if (!SELF_MOUNTS.has(fields[4] ?? "")) continue;
    const match = /\/([0-9a-f]{64})\//.exec(fields[3] ?? "");
    if (match) return match[1] as string;
  }
  return null;
}

/** Finds the id of the container this process runs in, if it runs in one. */
export async function detectSelfId(): Promise<string | null> {
  try {
    const id = selfIdFromMountinfo(await readFile("/proc/self/mountinfo", "utf8"));
    if (id) return id;
  } catch {
    // Not on Linux, or /proc is unavailable.
  }
  try {
    // cgroup v1 names the container in the path.
    const match = /\/(?:docker[/-])?([0-9a-f]{64})(?:\.scope)?$/m.exec(
      await readFile("/proc/self/cgroup", "utf8"),
    );
    if (match) return match[1] as string;
  } catch {
    // No cgroup file to read.
  }
  return null;
}

interface Tracked {
  inspect: DockerInspect | null;
  inspectKey: string;
  counters?: UsageCounters;
  usage: Omit<Usage, "counters"> | null;
  /** Its `moorse.url` label was refused, and the log has said so. */
  warnedLink?: boolean;
}

export interface ComposeProjectMeta {
  project: string;
  workingDir: string | null;
  configFiles: string[];
  self: boolean;
}

export interface ContainerUpdateTarget {
  id: string;
  name: string;
  label: string;
  /** Image reference from Config.Image (or list Image), e.g. "jellyfin/jellyfin:10.11". */
  imageRef: string;
  /** Current local image sha256 ID used by the container, when known. */
  imageId: string | null;
  project: string | null;
  service: string | null;
  self: boolean;
  updatesEnabled: boolean;
}

/** Lists containers and keeps the per-container state needed to turn counters into rates. */
export class ContainerCollector {
  private tracked = new Map<string, Tracked>();
  private projects = new Map<string, ComposeProjectMeta>();
  private targets: ContainerUpdateTarget[] = [];
  private readonly hidden: RegExp[];

  constructor(
    private readonly docker: DockerClient,
    private readonly settings: Config["containers"],
    private readonly selfId: string | null,
  ) {
    this.hidden = settings.hide.map(globToRegExp);
  }

  /** One reading of every visible container. History is the hub's job, so those arrays stay empty. */
  async poll(): Promise<ContainerInfo[]> {
    const entries = await this.docker.list();
    const now = Date.now();
    const alive = new Set<string>();

    const visible = entries.filter((entry) => {
      const name = (entry.Names[0] ?? entry.Id).replace(/^\//, "");
      if (entry.Labels?.["moorse.hide"] === "true") return false;
      if (this.settings.overrides[name]?.hide) return false;
      return !this.hidden.some((pattern) => pattern.test(name));
    });

    await mapPool(visible, 6, async (entry) => {
      alive.add(entry.Id);
      let item = this.tracked.get(entry.Id);
      if (!item) {
        item = { inspect: null, inspectKey: "", usage: null };
        this.tracked.set(entry.Id, item);
      }

      // An automatic restart can begin and finish between two identical listings.
      // Only inspect gives us the restart count and OOM flag.
      const key = `${entry.State}|${parseHealth(entry.Status)}|${/\((\d+)\)/.exec(entry.Status)?.[1] ?? ""}`;
      if (entry.State === "running" || entry.State === "restarting" || key !== item.inspectKey) {
        try {
          item.inspect = await this.docker.inspect(entry.Id);
          item.inspectKey = key;
        } catch {
          // Removed between the list and the inspect; the next poll drops it.
        }
      }

      if (entry.State === "running" || entry.State === "paused") {
        try {
          const { counters, ...usage } = computeUsage(
            await this.docker.stats(entry.Id),
            item.counters,
            now,
          );
          item.counters = counters;
          item.usage = usage;
        } catch {
          item.usage = null;
        }
      } else {
        item.counters = undefined;
        item.usage = null;
      }
    });

    for (const id of this.tracked.keys()) if (!alive.has(id)) this.tracked.delete(id);

    // Record Compose project directories and config files from Docker labels.
    const nextProjects = new Map<string, ComposeProjectMeta>();
    for (const entry of entries) {
      const labels = entry.Labels ?? {};
      const project = labels["com.docker.compose.project"];
      if (!project) continue;
      const workingDir = labels["com.docker.compose.project.working_dir"]?.trim() || null;
      const rawFiles = labels["com.docker.compose.project.config_files"]?.trim() || "";
      const configFiles = rawFiles
        ? rawFiles
            .split(",")
            .map((file) => file.trim())
            .filter(Boolean)
        : [];
      const existing = nextProjects.get(project);
      const isSelf = entry.Id === this.selfId;
      if (!existing) {
        nextProjects.set(project, { project, workingDir, configFiles, self: isSelf });
      } else {
        if (!existing.workingDir && workingDir) existing.workingDir = workingDir;
        if (existing.configFiles.length === 0 && configFiles.length > 0) {
          existing.configFiles = configFiles;
        }
        if (isSelf) existing.self = true;
      }
    }
    this.projects = nextProjects;

    this.targets = visible.map((entry) => {
      const item = this.tracked.get(entry.Id);
      const labels = entry.Labels ?? {};
      const name = (entry.Names[0] ?? entry.Id.slice(0, 12)).replace(/^\//, "");
      const override = this.settings.overrides[name];
      const imageRef = item?.inspect?.Config?.Image || entry.Image;
      const imageId = item?.inspect?.Image || entry.ImageID || null;
      return {
        id: entry.Id,
        name,
        label: override?.name ?? labels["moorse.name"] ?? name,
        imageRef,
        imageId,
        project: labels["com.docker.compose.project"] ?? null,
        service: labels["com.docker.compose.service"] ?? null,
        self: entry.Id === this.selfId,
        updatesEnabled:
          override?.updates !== undefined ? override.updates : labels["moorse.updates"] !== "false",
      };
    });

    return visible
      .map((entry) => this.describe(entry))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  }

  /** Compose projects discovered from the most recent Docker container poll. */
  composeProjects(): ComposeProjectMeta[] {
    return [...this.projects.values()];
  }

  /** Visible containers with image metadata needed for update checks and recreation. */
  updateTargets(): ContainerUpdateTarget[] {
    return this.targets;
  }

  private describe(entry: DockerListEntry): ContainerInfo {
    const item = this.tracked.get(entry.Id);
    const labels = entry.Labels ?? {};
    const name = (entry.Names[0] ?? entry.Id.slice(0, 12)).replace(/^\//, "");
    const override = this.settings.overrides[name];
    const state = STATES.includes(entry.State as ContainerState)
      ? (entry.State as ContainerState)
      : "exited";
    const exit = /^Exited \((\d+)\)/.exec(entry.Status);
    const inspected = item?.inspect?.State;

    return {
      id: entry.Id,
      name,
      label: override?.name ?? labels["moorse.name"] ?? name,
      image: entry.Image.startsWith("sha256:") ? entry.Image.slice(7, 19) : entry.Image,
      state,
      health: parseHealth(entry.Status),
      exitCode: exit ? Number(exit[1]) : state === "exited" ? (inspected?.ExitCode ?? null) : null,
      oomKilled: inspected?.OOMKilled === true,
      muted:
        override?.alerts !== undefined ? !override.alerts : labels["moorse.alerts"] === "false",
      startedAt: parseTime(inspected?.StartedAt),
      finishedAt: parseTime(inspected?.FinishedAt),
      createdAt: entry.Created * 1000,
      restarts: item?.inspect?.RestartCount ?? 0,
      project: labels["com.docker.compose.project"] ?? null,
      group: override?.group ?? labels["moorse.group"] ?? null,
      ports: parsePorts(entry.Ports),
      url: override?.url ?? this.labelLink(name, labels["moorse.url"], item) ?? null,
      icon: override?.icon ?? labels["moorse.icon"] ?? null,
      self: entry.Id === this.selfId,
      cpu: item?.usage?.cpu ?? null,
      mem: item?.usage?.mem ?? null,
      memLimit: item?.usage?.memLimit ?? null,
      netRx: item?.usage?.netRx ?? null,
      netTx: item?.usage?.netTx ?? null,
      cpuHistory: [],
      memHistory: [],
      netRxHistory: [],
      netTxHistory: [],
      update: null,
    };
  }

  /**
   * The `moorse.url` label, unless it would run script or go nowhere. Whoever starts a container
   * writes its labels, so this one is not trusted the way the config file is.
   */
  private labelLink(
    name: string,
    url: string | undefined,
    item: Tracked | undefined,
  ): string | undefined {
    if (url === undefined || !(isUnsafeLink(url) || isIncompleteLink(url))) return url;
    if (item && !item.warnedLink) {
      item.warnedLink = true;
      log(
        "warn",
        isUnsafeLink(url)
          ? `Ignoring the moorse.url label on ${name}: a link cannot be a javascript:, data: or vbscript: address`
          : `Ignoring the moorse.url label on ${name}: write the whole address, as in http://localhost:8080`,
      );
    }
    return undefined;
  }
}
