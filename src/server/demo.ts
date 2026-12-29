import { extractEnvKeys, redactEnvContent } from "../shared/env";
import type {
  ComposeAction,
  ComposeFileKind,
  ComposeRun,
  ContainerAction,
  ContainerInfo,
  ContainerState,
  ContainerUpdateInfo,
  ContainerUpdatePhase,
  ContainerUpdateResult,
  FsUsage,
  GpuReading,
  Health,
  LogLine,
  MachineInfo,
  ServicePoint,
  ServiceState,
  StackDetail,
  StackEnvResponse,
  StackSummary,
} from "../shared/types";
import { createDemoShell } from "./demo-shell";
import type { ShellOptions, ShellSession } from "./shell";
import type { LogOptions, MachineSource, SourceEvent } from "./sources";
import {
  StackConflictError,
  StackNotFoundError,
  validateComposeYaml,
  validateStackName,
} from "./stacks";

/**
 * Demo mode: made-up machines, containers and services that move like real
 * ones. Everything downstream of a source (history, streaming, actions, logs)
 * runs exactly as it does against real hardware.
 */

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const TB = 1024 ** 4;

/** Small seeded generator so the demo looks the same on every start. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A value that wanders around a mean and drifts back to it. */
class Wander {
  private value: number;
  constructor(
    private readonly rand: () => number,
    private readonly mean: number,
    private readonly spread: number,
    private readonly pull = 0.08,
  ) {
    this.value = mean;
  }
  next(): number {
    const noise = (this.rand() + this.rand() + this.rand() - 1.5) * this.spread;
    this.value += (this.mean - this.value) * this.pull + noise;
    return this.value;
  }
}

interface DemoContainerSpec {
  name: string;
  label?: string;
  image: string;
  project: string | null;
  cpu: number;
  mem: number;
  ports?: [number, number][];
  url?: string;
  state?: ContainerState;
  health?: Health;
  exitCode?: number;
  net?: number;
  hasUpdate?: boolean;
}

interface DemoGpuSpec {
  name: string;
  memTotal: number;
  /** Percent busy between jobs. */
  usageMean: number;
  /** Share of the memory in use between jobs. */
  memMean: number;
  temp: number;
}

interface DemoMachineSpec {
  id: string;
  seed: number;
  info: Omit<MachineInfo, "bootTime">;
  uptimeDays: number;
  memTotal: number;
  swapTotal: number;
  cpuMean: number;
  memMean: number;
  netMean: number;
  temp: number;
  gpu?: DemoGpuSpec;
  fs: FsUsage[];
  containers: DemoContainerSpec[];
}

const link = (name: string) => `https://${name}.home.example`;

export const DEMO_MACHINES: DemoMachineSpec[] = [
  {
    id: "atlas",
    seed: 7,
    info: {
      hostname: "atlas",
      os: "Debian GNU/Linux 13 (trixie)",
      kernel: "6.12.48-amd64",
      arch: "x64",
      cpuModel: "AMD Ryzen 7 5700X",
      cores: 16,
      docker: "29.1.2",
    },
    uptimeDays: 41.3,
    memTotal: 64 * GB,
    swapTotal: 8 * GB,
    cpuMean: 17,
    memMean: 0.41,
    netMean: 2.4 * MB,
    temp: 52,
    gpu: {
      name: "NVIDIA GeForce RTX 3060",
      memTotal: 12 * GB,
      usageMean: 6,
      memMean: 0.18,
      temp: 41,
    },
    fs: [
      {
        mount: "/",
        device: "/dev/nvme0n1p2",
        type: "ext4",
        total: 476 * GB,
        used: 198 * GB,
        avail: 254 * GB,
      },
      {
        mount: "/mnt/media",
        device: "/dev/md0",
        type: "xfs",
        total: 14.5 * TB,
        used: 9.9 * TB,
        avail: 4.6 * TB,
      },
      {
        mount: "/mnt/backup",
        device: "/dev/sdc1",
        type: "ext4",
        total: 3.6 * TB,
        used: 3.2 * TB,
        avail: 0.4 * TB,
      },
    ],
    containers: [
      {
        name: "traefik",
        label: "Traefik",
        image: "traefik:v3.5",
        project: "edge",
        cpu: 0.6,
        mem: 62 * MB,
        ports: [
          [80, 80],
          [443, 443],
        ],
        net: 900_000,
      },
      {
        name: "jellyfin",
        label: "Jellyfin",
        image: "jellyfin/jellyfin:10.11",
        project: "media",
        cpu: 38,
        mem: 1.9 * GB,
        ports: [[8096, 8096]],
        url: link("jellyfin"),
        health: "healthy",
        net: 1_400_000,
        hasUpdate: true,
      },
      {
        name: "immich-server",
        label: "Immich",
        image: "ghcr.io/immich-app/immich-server:v2.3",
        project: "immich",
        cpu: 4.2,
        mem: 720 * MB,
        ports: [[2283, 2283]],
        url: link("photos"),
        health: "healthy",
        net: 120_000,
      },
      {
        name: "immich-ml",
        label: "Immich ML",
        image: "ghcr.io/immich-app/immich-machine-learning:v2.3",
        project: "immich",
        cpu: 11,
        mem: 2.3 * GB,
        health: "healthy",
      },
      {
        name: "immich-postgres",
        label: "Immich Postgres",
        image: "ghcr.io/immich-app/postgres:16",
        project: "immich",
        cpu: 1.4,
        mem: 410 * MB,
        health: "healthy",
      },
      {
        name: "immich-valkey",
        label: "Immich Valkey",
        image: "valkey/valkey:8",
        project: "immich",
        cpu: 0.3,
        mem: 21 * MB,
        health: "healthy",
      },
      {
        name: "homeassistant",
        label: "Home Assistant",
        image: "ghcr.io/home-assistant/home-assistant:2026.12",
        project: "home",
        cpu: 2.6,
        mem: 610 * MB,
        ports: [[8123, 8123]],
        url: link("home"),
        net: 46_000,
      },
      {
        name: "mosquitto",
        label: "Mosquitto",
        image: "eclipse-mosquitto:2",
        project: "home",
        cpu: 0.1,
        mem: 9 * MB,
        ports: [[1883, 1883]],
      },
      {
        name: "paperless",
        label: "Paperless",
        image: "ghcr.io/paperless-ngx/paperless-ngx:2.20",
        project: "docs",
        cpu: 1.1,
        mem: 880 * MB,
        ports: [[8000, 8000]],
        url: link("paperless"),
        health: "healthy",
      },
      {
        name: "vaultwarden",
        label: "Vaultwarden",
        image: "vaultwarden/server:1.35",
        project: "vault",
        cpu: 0.1,
        mem: 58 * MB,
        ports: [[8222, 80]],
        url: link("vault"),
        health: "healthy",
      },
      {
        name: "forgejo",
        label: "Forgejo",
        image: "codeberg.org/forgejo/forgejo:13",
        project: "dev",
        cpu: 0.9,
        mem: 240 * MB,
        ports: [
          [3000, 3000],
          [2222, 22],
        ],
        url: link("git"),
      },
      {
        name: "grafana",
        label: "Grafana",
        image: "grafana/grafana:12.3",
        project: "observe",
        cpu: 0.7,
        mem: 190 * MB,
        ports: [[3001, 3000]],
        url: link("grafana"),
        hasUpdate: true,
      },
      {
        name: "prometheus",
        label: "Prometheus",
        image: "prom/prometheus:v3.8",
        project: "observe",
        cpu: 2.2,
        mem: 530 * MB,
        ports: [[9090, 9090]],
      },
      {
        name: "adguard",
        label: "AdGuard Home",
        image: "adguard/adguardhome:v0.107",
        project: "edge",
        cpu: 0.8,
        mem: 140 * MB,
        ports: [
          [53, 53],
          [3002, 3000],
        ],
        url: link("dns"),
        net: 24_000,
      },
      {
        name: "miniflux",
        label: "Miniflux",
        image: "miniflux/miniflux:2.2",
        project: "reading",
        cpu: 0.2,
        mem: 44 * MB,
        ports: [[8085, 8080]],
        url: link("rss"),
        health: "unhealthy",
      },
      {
        name: "restic-nightly",
        label: "Restic nightly",
        image: "restic/restic:0.18",
        project: "backup",
        cpu: 0,
        mem: 0,
        state: "exited",
        exitCode: 0,
      },
    ],
  },
  {
    id: "nas",
    seed: 23,
    info: {
      hostname: "nas",
      os: "Ubuntu 24.04.3 LTS",
      kernel: "6.8.0-88-generic",
      arch: "x64",
      cpuModel: "Intel N100",
      cores: 4,
      docker: "28.5.1",
    },
    uptimeDays: 118.6,
    memTotal: 16 * GB,
    swapTotal: 2 * GB,
    cpuMean: 9,
    memMean: 0.33,
    netMean: 0.5 * MB,
    temp: 44,
    fs: [
      {
        mount: "/",
        device: "/dev/sda2",
        type: "ext4",
        total: 117 * GB,
        used: 22 * GB,
        avail: 89 * GB,
      },
      {
        mount: "/tank",
        device: "tank",
        type: "zfs",
        total: 21.8 * TB,
        used: 13.1 * TB,
        avail: 8.7 * TB,
      },
    ],
    containers: [
      {
        name: "samba",
        label: "Samba",
        image: "ghcr.io/servercontainers/samba:a3.22",
        project: "shares",
        cpu: 1.2,
        mem: 96 * MB,
        ports: [[445, 445]],
        net: 320_000,
      },
      {
        name: "syncthing",
        label: "Syncthing",
        image: "syncthing/syncthing:2.0",
        project: "sync",
        cpu: 3.1,
        mem: 210 * MB,
        ports: [[8384, 8384]],
        url: link("sync"),
        health: "healthy",
        net: 90_000,
      },
      {
        name: "scrutiny",
        label: "Scrutiny",
        image: "ghcr.io/analogj/scrutiny:v0.8",
        project: "disks",
        cpu: 0.2,
        mem: 74 * MB,
        ports: [[8080, 8080]],
        url: link("disks"),
      },
      {
        name: "rest-server",
        label: "Restic REST",
        image: "restic/rest-server:0.14",
        project: "backup",
        cpu: 0.4,
        mem: 38 * MB,
        ports: [[8001, 8000]],
      },
      {
        name: "node-exporter",
        label: "Node exporter",
        image: "prom/node-exporter:v1.10",
        project: "observe",
        cpu: 0.1,
        mem: 18 * MB,
        ports: [[9100, 9100]],
      },
    ],
  },
];

/** A GPU that idles along, with now and then a job (a transcode, a model) working it hard. */
class DemoGpu {
  private readonly rand: () => number;
  private readonly usage: Wander;
  private readonly mem: Wander;
  private readonly temp: Wander;
  private job = 0;
  private jobHeight = 0;
  private lift = 0;

  constructor(
    private readonly spec: DemoGpuSpec,
    seed: number,
  ) {
    // A generator of its own, so the rest of the machine moves as it did before it had a GPU.
    this.rand = mulberry32(seed);
    this.usage = new Wander(this.rand, spec.usageMean, 2.4, 0.06);
    this.mem = new Wander(this.rand, spec.memMean, 0.006, 0.03);
    this.temp = new Wander(this.rand, spec.temp, 0.4, 0.1);
  }

  next(): GpuReading {
    if (this.job > 0) this.job--;
    else if (this.rand() < 0.008) {
      this.job = 15 + Math.floor(this.rand() * 45);
      this.jobHeight = 45 + this.rand() * 50;
    }
    this.lift += ((this.job > 0 ? this.jobHeight : 0) - this.lift) * 0.35;
    const { memTotal } = this.spec;
    const memShare = clamp(this.mem.next() + (this.lift / 100) * 0.45, 0.05, 0.97);
    // Whole numbers, and memory in whole MiB, as nvidia-smi gives them.
    return {
      name: this.spec.name,
      usage: Math.round(clamp(this.usage.next() + this.lift, 0, 100)),
      memUsed: Math.round((memShare * memTotal) / MB) * MB,
      memTotal,
      temp: Math.round(this.temp.next() + this.lift * 0.3),
    };
  }
}

interface DemoContainer {
  spec: DemoContainerSpec;
  id: string;
  state: ContainerState;
  health: Health;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  restarts: number;
  cpu: Wander;
  mem: Wander;
  net: Wander;
  update: ContainerUpdateInfo;
}

interface DemoStack {
  name: string;
  file: string;
  compose: string;
  env: string;
  hasEnv: boolean;
  busy: ComposeAction | null;
  lastRun: ComposeRun | null;
}

/** Realistic sample `.env` files so the censoring & reveal UX is rich out of the box in demo mode. */
const DEMO_ENVS: Record<string, string> = {
  media: [
    "# Media stack environment",
    "TZ=America/New_York",
    "PUID=1000",
    "PGID=1000",
    "MEDIA_DIR=/mnt/media",
    "JELLYFIN_PUBLISHED_URL=https://jellyfin.home.example",
    "JELLYFIN_API_KEY=jf_9a4c8e21f7b04d16a3e95c10b8f24d71",
    "",
  ].join("\n"),
  immich: [
    "# Immich photo library secrets",
    "TZ=America/New_York",
    "UPLOAD_LOCATION=/mnt/media/photos",
    "DB_USERNAME=postgres",
    "DB_DATABASE_NAME=immich",
    "DB_PASSWORD=im_pg_7xK9mQ2vR4nL8pW1zB5c",
    "REDIS_PASSWORD=im_vk_3tF6hJ0yD9sA4uN2eM8q",
    "JWT_SECRET=0f94a2b7c3e18d6590fa31c8e24b7d1a5e83c90f4a21b6d3",
    "",
  ].join("\n"),
  home: [
    "TZ=America/New_York",
    "MQTT_USER=homeassistant",
    "MQTT_PASSWORD=ha_mqtt_8wP3rK5vX1mZ9qL2",
    "HASS_LONG_LIVED_TOKEN=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.demo.signature",
    "",
  ].join("\n"),
  docs: [
    "PAPERLESS_TIME_ZONE=America/New_York",
    "PAPERLESS_URL=https://paperless.home.example",
    "PAPERLESS_SECRET_KEY=pl_sec_4nD8vR2kM6xQ1wB9pH3tJ7yF5cL0",
    "PAPERLESS_OCR_LANGUAGE=eng",
    "",
  ].join("\n"),
  vault: [
    "DOMAIN=https://vault.home.example",
    "SIGNUPS_ALLOWED=false",
    "ADMIN_TOKEN=$argon2id$v=19$m=65540,t=3,p=4$demoHashValueKeepSecret",
    "SMTP_HOST=smtp.home.example",
    "SMTP_PASSWORD=vw_smtp_5qW9zX3cV7bN1mK4",
    "",
  ].join("\n"),
  dev: [
    "TZ=America/New_York",
    "FORGEJO__security__SECRET_KEY=fg_sec_2hJ6kL0mN4pQ8rS2tU6vW0xY4zA8",
    "FORGEJO__database__PASSWD=fg_db_9cV3bN7mK1jH5gF9dS3a",
    "",
  ].join("\n"),
  observe: [
    "GF_SECURITY_ADMIN_USER=admin",
    "GF_SECURITY_ADMIN_PASSWORD=gf_adm_6rT0yU4iO8pA2sD6fG0h",
    "PROMETHEUS_RETENTION=30d",
    "",
  ].join("\n"),
  edge: [
    "CF_DNS_API_TOKEN=cf_dns_1zX5cV9bN3mK7jH1gF5dS9aP3oI7uY1",
    "ACME_EMAIL=ops@home.example",
    "",
  ].join("\n"),
  reading: [
    "BASE_URL=https://rss.home.example",
    "DATABASE_URL=postgres://miniflux:mf_pg_8uI2oP6aS0dF4gH8@db/miniflux",
    "ADMIN_PASSWORD=mf_adm_3eR7tY1uI5oP9aS3",
    "",
  ].join("\n"),
  backup: [
    "RESTIC_REPOSITORY=rest:http://nas:8001/atlas",
    "RESTIC_PASSWORD=rs_enc_7qW1eR5tY9uI3oP7aS1dF5gH9jK3",
    "BACKUP_RETENTION_DAYS=30",
    "",
  ].join("\n"),
  shares: [
    "TZ=America/New_York",
    "SAMBA_USER=media",
    "SAMBA_PASS=smb_share_4mN8bV2cX6zL0kJ4",
    "",
  ].join("\n"),
  sync: ["PUID=1000", "PGID=1000", "SYNCTHING_API_KEY=st_api_5pO9iU3yT7rE1wQ5aS9dF3gH", ""].join(
    "\n",
  ),
  disks: ["TZ=America/New_York", "SCRUTINY_NOTIFY_TOKEN=sc_ntf_2aS6dF0gH4jK8lZ2xC6v", ""].join(
    "\n",
  ),
};

function buildDemoCompose(project: string, containers: DemoContainerSpec[]): string {
  const lines: string[] = ["services:"];
  const envKeys = extractEnvKeys(DEMO_ENVS[project] ?? "");
  for (const c of containers) {
    lines.push(`  ${c.name}:`);
    lines.push(`    image: ${c.image}`);
    lines.push(`    container_name: ${c.name}`);
    lines.push(`    restart: ${c.state === "exited" ? "no" : "unless-stopped"}`);
    if (c.ports && c.ports.length > 0) {
      lines.push("    ports:");
      for (const [host, ctr] of c.ports) {
        lines.push(`      - "${host}:${ctr}"`);
      }
    }
    if (envKeys.length > 0 && c === containers[0]) {
      lines.push("    env_file:");
      lines.push("      - .env");
      lines.push("    environment:");
      for (const key of envKeys.slice(0, 3)) {
        lines.push(`      - ${key}=\${${key}}`);
      }
    }
    if (c.label || c.url) {
      lines.push("    labels:");
      if (c.label) lines.push(`      moorse.name: ${c.label}`);
      if (c.url) lines.push(`      moorse.url: ${c.url}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export class DemoSource implements MachineSource {
  private readonly rand: () => number;
  private readonly cpu: Wander;
  private readonly mem: Wander;
  private readonly net: Wander;
  private readonly temp: Wander;
  private readonly gpu: DemoGpu | null;
  private readonly containers: DemoContainer[];
  private readonly stacks = new Map<string, DemoStack>();
  private readonly bootTime: number;
  private coreBias: number[];
  private burst = 0;
  private burstHeight = 0;
  private lift = 0;
  private checkingUpdates = false;
  private lastCheckedAt: number | null;
  private updating = new Map<string, ContainerUpdatePhase>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private emit: (event: SourceEvent) => void = () => {};

  constructor(
    private readonly spec: DemoMachineSpec,
    private readonly interval: number,
    private readonly window: number,
  ) {
    this.rand = mulberry32(spec.seed);
    const now = Date.now();
    this.bootTime = now - spec.uptimeDays * 86_400_000;
    this.lastCheckedAt = now - 14 * 60_000;
    this.cpu = new Wander(this.rand, spec.cpuMean, 1.1, 0.03);
    this.mem = new Wander(this.rand, spec.memMean, 0.004, 0.02);
    this.net = new Wander(this.rand, spec.netMean, spec.netMean * 0.09, 0.04);
    this.temp = new Wander(this.rand, spec.temp, 0.5, 0.1);
    this.gpu = spec.gpu ? new DemoGpu(spec.gpu, spec.seed + 1000) : null;
    this.coreBias = Array.from({ length: spec.info.cores }, () => 0.4 + this.rand() * 1.2);
    const hex64 = () =>
      Array.from({ length: 64 }, () => Math.floor(this.rand() * 16).toString(16)).join("");
    this.containers = spec.containers.map((c, index) => {
      const localDigest = `sha256:${hex64()}`;
      const remoteDigest = c.hasUpdate ? `sha256:${hex64()}` : localDigest;
      return {
        spec: c,
        id: hex64(),
        state: c.state ?? "running",
        health: c.health ?? null,
        exitCode: c.exitCode ?? null,
        startedAt: now - (0.2 + this.rand() * Math.min(spec.uptimeDays, 30)) * 86_400_000,
        finishedAt: c.state === "exited" ? now - 6.4 * 3_600_000 : null,
        restarts: index % 7 === 3 ? 2 : 0,
        cpu: new Wander(this.rand, c.cpu, Math.max(0.03, c.cpu * 0.09), 0.08),
        mem: new Wander(this.rand, c.mem, c.mem * 0.006, 0.03),
        net: new Wander(this.rand, c.net ?? 4000, (c.net ?? 4000) * 0.15, 0.1),
        update: {
          status: c.hasUpdate ? "available" : "up-to-date",
          localDigest,
          remoteDigest,
          checkedAt: this.lastCheckedAt,
          error: null,
        },
      };
    });

    // Build a realistic Compose stack for every project represented on this demo machine.
    const byProject = new Map<string, DemoContainerSpec[]>();
    for (const c of spec.containers) {
      if (!c.project) continue;
      const list = byProject.get(c.project) ?? [];
      list.push(c);
      byProject.set(c.project, list);
    }
    for (const [project, list] of byProject) {
      const env = DEMO_ENVS[project] ?? "";
      this.stacks.set(project, {
        name: project,
        file: "compose.yaml",
        compose: buildDemoCompose(project, list),
        env,
        hasEnv: env.length > 0,
        busy: null,
        lastRun: null,
      });
    }
  }

  start(emit: (event: SourceEvent) => void): void {
    this.emit = emit;
    const now = Date.now();
    // Fill the whole history window up front so the charts open with something to show.
    const steps = Math.floor(this.window / this.interval);
    const containerEvery = Math.max(1, Math.round(4000 / this.interval));
    for (let i = steps; i > 0; i--) {
      const t = now - i * this.interval;
      this.tickSystem(t);
      if (i % containerEvery === 0 && i <= 150 * containerEvery) this.tickContainers();
    }
    emit({ type: "status", online: true, error: null });
    this.emitStacks();
    this.emitUpdates();
    this.timers.push(
      setInterval(() => this.tickSystem(Date.now()), this.interval),
      setInterval(() => this.tickContainers(), Math.max(this.interval * 2, 4000)),
    );
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  private tickSystem(t: number): void {
    const { spec } = this;
    // Every so often something heavy kicks in for a little while.
    if (this.burst > 0) this.burst--;
    else if (this.rand() < 0.006) {
      this.burst = 12 + Math.floor(this.rand() * 30);
      this.burstHeight = 16 + this.rand() * 22;
    }
    // Ease in and out of the burst so it reads as a job starting and finishing.
    this.lift += ((this.burst > 0 ? this.burstHeight : 0) - this.lift) * 0.3;
    const lift = this.lift;
    const cpu = clamp(this.cpu.next() + lift, 0.5, 100);
    if (this.rand() < 0.05) {
      this.coreBias = this.coreBias.map((b) => clamp(b + (this.rand() - 0.5) * 0.5, 0.15, 2.2));
    }
    const biasSum = this.coreBias.reduce((a, b) => a + b, 0) / this.coreBias.length;
    const cores = this.coreBias.map((bias) =>
      clamp((cpu * bias) / biasSum + (this.rand() - 0.5) * 5, 0, 100),
    );
    const memUsed = clamp(this.mem.next(), 0.1, 0.95) * spec.memTotal;
    const rx = Math.max(800, this.net.next() + (lift / 30) * spec.netMean * 1.6);
    const load = (cpu / 100) * spec.info.cores;
    this.emit({
      type: "sys",
      info: { ...spec.info, bootTime: this.bootTime },
      sample: {
        t,
        cpu,
        cores,
        load: [round(load * 1.05, 2), round(load * 0.9, 2), round(load * 0.82, 2)],
        memUsed,
        memCache: spec.memTotal * 0.36,
        memTotal: spec.memTotal,
        swapUsed: spec.swapTotal * 0.04,
        swapTotal: spec.swapTotal,
        netRx: rx,
        netTx: Math.max(400, rx * (0.3 + this.rand() * 0.04)),
        diskRead: Math.max(0, (this.rand() - 0.6) * 18 * MB) + (lift / 30) * 40 * MB,
        diskWrite: Math.max(0, (this.rand() - 0.4) * 6 * MB),
        temp: round(this.temp.next() + lift * 0.25, 1),
        gpus: this.gpu ? [this.gpu.next()] : [],
      },
      fs: spec.fs,
    });
  }

  private tickContainers(): void {
    const containers = this.containers.map((c): ContainerInfo => {
      const live = c.state === "running";
      const busy = c.spec.cpu > 20 ? 1 + (this.lift / 30) * 1.4 : 1;
      const net = live && c.spec.net ? Math.max(0, c.net.next()) : null;
      return {
        id: c.id,
        name: c.spec.name,
        label: c.spec.label ?? c.spec.name,
        image: c.spec.image,
        state: c.state,
        health: live ? c.health : null,
        exitCode: c.exitCode,
        oomKilled: false,
        muted: false,
        startedAt: c.startedAt,
        finishedAt: c.finishedAt,
        createdAt: c.startedAt - 86_400_000,
        restarts: c.restarts,
        project: c.spec.project,
        group: null,
        ports: (c.spec.ports ?? []).map(([host, container]) => ({ host, container, proto: "tcp" })),
        url: c.spec.url ?? null,
        icon: null,
        self: false,
        cpu: live ? round(Math.max(0, c.cpu.next() * busy), 1) : c.state === "paused" ? 0 : null,
        mem: live || c.state === "paused" ? Math.max(4 * MB, c.mem.next()) : null,
        memLimit: null,
        netRx: net,
        netTx: net === null ? null : net * 0.4,
        cpuHistory: [],
        memHistory: [],
        netRxHistory: [],
        netTxHistory: [],
        update: c.update,
      };
    });
    this.emit({ type: "ctr", docker: { available: true, error: null }, containers });
  }

  private find(id: string): DemoContainer {
    const container = this.containers.find((c) => c.id === id);
    if (!container) throw new Error("No such container");
    return container;
  }

  async action(containerId: string, action: ContainerAction): Promise<void> {
    const c = this.find(containerId);
    await Bun.sleep(action === "restart" ? 300 : 500 + this.rand() * 400);
    const now = Date.now();
    if (action === "stop") {
      c.state = "exited";
      c.exitCode = 0;
      c.finishedAt = now;
    } else if (action === "start" || action === "unpause") {
      if (action === "start") c.startedAt = now;
      c.state = "running";
      c.exitCode = null;
    } else if (action === "pause") {
      c.state = "paused";
    } else {
      c.state = "restarting";
      this.tickContainers();
      await Bun.sleep(1200);
      c.state = "running";
      c.exitCode = null;
      c.startedAt = Date.now();
      c.restarts++;
    }
    this.tickContainers();
  }

  private emitUpdates(): void {
    this.emit({
      type: "updates",
      updates: {
        enabled: true,
        checking: this.checkingUpdates,
        lastCheckedAt: this.lastCheckedAt,
        updating: Object.fromEntries(this.updating),
      },
    });
  }

  async checkUpdates(containerId?: string): Promise<void> {
    if (containerId) {
      const c = this.find(containerId);
      const prev = c.update;
      c.update = { ...prev, status: "checking" };
      this.tickContainers();
      await Bun.sleep(450);
      const checkedAt = Date.now();
      c.update = { ...prev, checkedAt };
      this.lastCheckedAt = checkedAt;
      this.tickContainers();
      this.emitUpdates();
      return;
    }

    if (this.checkingUpdates) return;
    this.checkingUpdates = true;
    this.emitUpdates();
    await Bun.sleep(650);
    const checkedAt = Date.now();
    for (const c of this.containers) {
      c.update = { ...c.update, checkedAt };
    }
    this.lastCheckedAt = checkedAt;
    this.checkingUpdates = false;
    this.tickContainers();
    this.emitUpdates();
  }

  async updateContainer(containerId: string): Promise<ContainerUpdateResult> {
    const c = this.find(containerId);
    if (this.updating.has(containerId)) {
      throw new Error(`${c.spec.label ?? c.spec.name} is already updating`);
    }
    const label = c.spec.label ?? c.spec.name;
    const lines: string[] = [];
    const setPhase = (phase: ContainerUpdatePhase) => {
      this.updating.set(containerId, phase);
      this.emitUpdates();
    };

    try {
      setPhase("pulling");
      lines.push(`Pulling ${c.spec.image}…`);
      await Bun.sleep(550);
      lines.push(`Pulled ${c.spec.image} (${(c.update.remoteDigest ?? "").slice(0, 19)})`);

      const wasRunning = c.state === "running" || c.state === "restarting";
      if (wasRunning) {
        setPhase("stopping");
        lines.push(`Stopping ${c.spec.name}…`);
        await Bun.sleep(280);
      }

      setPhase("recreating");
      lines.push(`Recreating ${c.spec.name}…`);
      await Bun.sleep(360);

      const nextId = Array.from({ length: 64 }, () =>
        Math.floor(this.rand() * 16).toString(16),
      ).join("");
      c.id = nextId;
      const digest = c.update.remoteDigest ?? c.update.localDigest;
      c.update = {
        status: "up-to-date",
        localDigest: digest,
        remoteDigest: digest,
        checkedAt: Date.now(),
        error: null,
      };

      if (wasRunning) {
        setPhase("starting");
        lines.push(`Starting ${c.spec.name}…`);
        await Bun.sleep(260);
        c.state = "running";
        c.exitCode = null;
        c.startedAt = Date.now();
      }
      lines.push(`Updated ${label} (demo mode: no real containers changed).`);
      this.tickContainers();
      return {
        ok: true,
        containerId: nextId,
        method: "demo",
        message: `Updated ${label}`,
        lines,
      };
    } finally {
      this.updating.delete(containerId);
      this.emitUpdates();
    }
  }

  async *logs(containerId: string, options: LogOptions): AsyncGenerator<LogLine[]> {
    const c = this.find(containerId);
    const now = Date.now();
    const backlog: LogLine[] = [];
    for (let i = options.tail; i > 0; i--) backlog.push(this.logLine(c, now - i * 4200));
    yield backlog;
    if (!options.follow || c.state !== "running") return;
    while (!options.signal.aborted) {
      await Bun.sleep(700 + Math.random() * 2600);
      if (options.signal.aborted || c.state !== "running") return;
      yield [this.logLine(c, Date.now())];
    }
  }

  private logLine(c: DemoContainer, t: number): LogLine {
    const r = Math.random();
    const ms = (1 + Math.random() * 40).toFixed(1);
    const paths = [
      "/api/health",
      "/api/v1/status",
      "/",
      "/metrics",
      "/api/items?limit=50",
      "/static/app.js",
    ];
    const path = paths[Math.floor(Math.random() * paths.length)];
    if (r < 0.04) {
      return {
        t,
        stream: "stderr",
        text: `level=warn msg="slow upstream response" duration=${(1 + Math.random() * 3).toFixed(2)}s`,
      };
    }
    if (r < 0.62) {
      return {
        t,
        stream: "stdout",
        text: `level=info msg="request completed" method=GET path=${path} status=200 duration=${ms}ms`,
      };
    }
    if (r < 0.8) {
      return {
        t,
        stream: "stdout",
        text: `level=info msg="scheduled task finished" task=cleanup took=${ms}ms`,
      };
    }
    if (r < 0.93) {
      return {
        t,
        stream: "stdout",
        text: `level=debug msg="cache refreshed" entries=${Math.floor(Math.random() * 900)} service=${c.spec.name}`,
      };
    }
    return {
      t,
      stream: "stdout",
      text: `level=info msg="client connected" remote=100.92.14.${Math.floor(Math.random() * 250)}`,
    };
  }

  async shell(containerId: string, options: ShellOptions): Promise<ShellSession> {
    const c = this.find(containerId);
    if (c.state !== "running") throw new Error("Container is not running");
    return createDemoShell(
      {
        name: c.spec.name,
        image: c.spec.image,
        project: c.spec.project,
        startedAt: c.startedAt,
        memBytes: c.spec.mem,
      },
      this.spec.info,
      options,
    );
  }

  private emitStacks(): void {
    const stacks: StackSummary[] = [...this.stacks.values()]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
      .map((s) => ({
        name: s.name,
        file: s.file,
        hasEnv: s.hasEnv,
        readable: true,
        editable: true,
        self: false,
        busy: s.busy,
        lastRun: s.lastRun,
      }));
    this.emit({ type: "stacks", stacks, canCreateStack: true });
  }

  private requireStack(name: string): DemoStack {
    const stack = this.stacks.get(name);
    if (!stack) throw new StackNotFoundError(`No stack "${name}"`);
    return stack;
  }

  private toDetail(stack: DemoStack): StackDetail {
    return {
      name: stack.name,
      file: stack.file,
      hasEnv: stack.hasEnv,
      readable: true,
      editable: true,
      self: false,
      busy: stack.busy,
      lastRun: stack.lastRun,
      compose: stack.compose,
      envKeys: extractEnvKeys(stack.env),
      reason: null,
    };
  }

  async stackDetail(name: string): Promise<StackDetail> {
    return this.toDetail(this.requireStack(name));
  }

  async stackEnv(name: string, canReveal: boolean): Promise<StackEnvResponse> {
    const stack = this.requireStack(name);
    return {
      exists: stack.hasEnv,
      canReveal,
      content: canReveal ? stack.env : redactEnvContent(stack.env),
    };
  }

  async saveStackFile(name: string, kind: ComposeFileKind, content: string): Promise<StackDetail> {
    const stack = this.requireStack(name);
    if (kind === "compose") {
      validateComposeYaml(content);
      stack.compose = content;
    } else {
      stack.env = content;
      stack.hasEnv = true;
    }
    this.emitStacks();
    return this.toDetail(stack);
  }

  async createStack(nameInput: string, compose: string, envContent = ""): Promise<StackDetail> {
    const name = validateStackName(nameInput);
    if (this.stacks.has(name)) {
      throw new StackConflictError(`Stack "${name}" already exists`);
    }
    validateComposeYaml(compose);
    const stack: DemoStack = {
      name,
      file: "compose.yaml",
      compose,
      env: envContent,
      hasEnv: envContent.trim().length > 0,
      busy: null,
      lastRun: null,
    };
    this.stacks.set(name, stack);
    this.emitStacks();
    return this.toDetail(stack);
  }

  async runStackAction(name: string, action: ComposeAction): Promise<ComposeRun> {
    const stack = this.requireStack(name);
    if (stack.busy) {
      throw new StackConflictError(`Stack "${name}" is already running ${stack.busy}`);
    }
    const members = this.containers.filter((c) => c.spec.project === name);
    const command =
      action === "deploy"
        ? "docker compose up --detach"
        : action === "update"
          ? "docker compose pull && docker compose up --detach"
          : action === "stop"
            ? "docker compose stop"
            : "docker compose down";

    const run: ComposeRun = {
      action,
      command,
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      lines: [{ t: Date.now(), stream: "command", text: `$ ${command}` }],
    };
    stack.busy = action;
    stack.lastRun = run;
    this.emitStacks();

    const step = async (text: string, delay = 180) => {
      await Bun.sleep(delay);
      run.lines.push({ t: Date.now(), stream: "stdout", text });
      this.emitStacks();
    };

    if (action === "update") {
      for (const c of members) {
        await step(`✔ ${c.spec.name} Pulled (${c.spec.image})`, 220);
        const digest = c.update.remoteDigest ?? c.update.localDigest;
        c.update = {
          status: "up-to-date",
          localDigest: digest,
          remoteDigest: digest,
          checkedAt: Date.now(),
          error: null,
        };
      }
    }

    const now = Date.now();
    if (action === "deploy" || action === "update") {
      if (members.length === 0) {
        await step(`✔ Network ${name}_default Created`, 160);
        await step(`✔ Stack ${name} Ready`, 160);
      } else {
        for (const c of members) {
          c.state = "running";
          c.exitCode = null;
          c.startedAt = now;
          await step(`✔ Container ${c.spec.name} Started`, 180);
        }
      }
    } else if (action === "stop") {
      for (const c of members) {
        c.state = "exited";
        c.exitCode = 0;
        c.finishedAt = now;
        await step(`✔ Container ${c.spec.name} Stopped`, 160);
      }
    } else {
      for (const c of members) {
        c.state = "exited";
        c.exitCode = 0;
        c.finishedAt = now;
        await step(`✔ Container ${c.spec.name} Removed`, 160);
      }
      await step(`✔ Network ${name}_default Removed`, 140);
    }

    await step("Demo mode: simulated compose output (no host files changed).", 80);
    run.status = "done";
    run.exitCode = 0;
    run.finishedAt = Date.now();
    stack.busy = null;
    this.tickContainers();
    this.emitStacks();
    return run;
  }
}

interface DemoServiceSpec {
  name: string;
  kind: "http" | "tcp";
  url: string | null;
  target: string;
  group: string;
  ms: number;
  mode?: "down" | "flaky";
}

const DEMO_SERVICES: DemoServiceSpec[] = [
  {
    name: "Jellyfin",
    kind: "http",
    url: link("jellyfin"),
    target: "jellyfin.home.example",
    group: "Media",
    ms: 38,
  },
  {
    name: "Immich",
    kind: "http",
    url: link("photos"),
    target: "photos.home.example",
    group: "Media",
    ms: 52,
  },
  {
    name: "Home Assistant",
    kind: "http",
    url: link("home"),
    target: "home.home.example",
    group: "Home",
    ms: 24,
  },
  {
    name: "Paperless",
    kind: "http",
    url: link("paperless"),
    target: "paperless.home.example",
    group: "Home",
    ms: 71,
  },
  {
    name: "Vaultwarden",
    kind: "http",
    url: link("vault"),
    target: "vault.home.example/alive",
    group: "Home",
    ms: 12,
  },
  {
    name: "Forgejo",
    kind: "http",
    url: link("git"),
    target: "git.home.example",
    group: "Tools",
    ms: 44,
  },
  {
    name: "Grafana",
    kind: "http",
    url: link("grafana"),
    target: "grafana.home.example/api/health",
    group: "Tools",
    ms: 19,
    mode: "flaky",
  },
  {
    name: "Miniflux",
    kind: "http",
    url: link("rss"),
    target: "rss.home.example/healthcheck",
    group: "Tools",
    ms: 30,
    mode: "down",
  },
  { name: "AdGuard DNS", kind: "tcp", url: null, target: "10.0.0.2:53", group: "Network", ms: 2 },
  { name: "NAS shares", kind: "tcp", url: null, target: "nas:445", group: "Network", ms: 3 },
  {
    name: "Router",
    kind: "http",
    url: "https://router.home.example",
    target: "10.0.0.1",
    group: "Network",
    ms: 6,
  },
];

/** Stands in for the service monitor in demo mode, with the same surface. */
export class DemoServices {
  private states: ServiceState[];
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly rand = mulberry32(99);

  constructor(private readonly onChange: (state: ServiceState) => void) {
    const now = Date.now();
    this.states = DEMO_SERVICES.map((spec) => {
      const history: ServicePoint[] = [];
      for (let i = 60; i > 0; i--) {
        history.push(this.point(spec, now - i * 30_000, i));
      }
      const last = history[history.length - 1] as ServicePoint;
      const firstOfRun = [...history].reverse().findIndex((p) => p.ok !== last.ok);
      const since =
        history[history.length - (firstOfRun === -1 ? history.length : firstOfRun)]?.t ?? now;
      return {
        id: spec.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name: spec.name,
        kind: spec.kind,
        url: spec.url,
        target: spec.target,
        group: spec.group,
        icon: null,
        status: last.ok ? "up" : "down",
        latency: last.ms,
        message: last.ok ? null : "HTTP 502",
        since: spec.mode === "down" ? since : now - 9.2 * 86_400_000,
        history,
      };
    });
  }

  private point(spec: DemoServiceSpec, t: number, age: number): ServicePoint {
    let ok = true;
    if (spec.mode === "down") ok = age > 9;
    if (spec.mode === "flaky") ok = !(age === 41 || age === 40 || age === 22);
    const ms = ok ? Math.max(1, Math.round(spec.ms * (0.75 + this.rand() * 0.7))) : null;
    return { t, ok, ms };
  }

  start(): void {
    let index = 0;
    this.timer = setInterval(() => {
      const i = index++ % this.states.length;
      const state = this.states[i] as ServiceState;
      const spec = DEMO_SERVICES[i] as DemoServiceSpec;
      const point = this.point(spec, Date.now(), spec.mode === "down" ? 0 : 100);
      const next: ServiceState = {
        ...state,
        latency: point.ms,
        history: [...state.history.slice(-59), point],
      };
      this.states[i] = next;
      this.onChange(next);
    }, 2700);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  snapshot(): ServiceState[] {
    return this.states;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
