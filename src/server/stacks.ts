import { existsSync } from "node:fs";
import {
  access,
  constants as fsConstants,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isMap, parseDocument } from "yaml";
import { extractEnvKeys, redactEnvContent } from "../shared/env";
import type {
  ComposeAction,
  ComposeFileKind,
  ComposeRun,
  ComposeRunLine,
  ContainerUpdatePhase,
  StackDetail,
  StackEnvResponse,
  StackSummary,
} from "../shared/types";
import type { ComposeProjectMeta } from "./containers";
import { errorMessage, log } from "./util";

/**
 * Discovers, reads, validates, edits, creates and runs Docker Compose stacks
 * on the local machine.
 */

export const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const COMPOSE_FILENAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
] as const;

const MAX_FILE_BYTES = 1024 * 1024; // 1 MiB
const MAX_RUN_LINES = 500;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escape codes from compose output
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\r/g;

export class StackNotFoundError extends Error {
  override name = "StackNotFoundError";
}

export class StackValidationError extends Error {
  override name = "StackValidationError";
}

export class StackForbiddenError extends Error {
  override name = "StackForbiddenError";
}

export class StackConflictError extends Error {
  override name = "StackConflictError";
}

interface ResolvedStack {
  name: string;
  /** Real/resolved directory on this filesystem, or null if not accessible. */
  dir: string | null;
  /** Basename of the compose file (e.g. "compose.yaml"), or null if unknown. */
  file: string | null;
  /** Full path to the compose file on this filesystem, or null if not accessible. */
  filePath: string | null;
  /** Host path reported by Docker labels when not accessible inside this process. */
  reportedPath: string | null;
  hasEnv: boolean;
  readable: boolean;
  editable: boolean;
  self: boolean;
  reason: string | null;
}

export interface ComposeCommandResult {
  exitCode: number | null;
}

export type ComposeRunner = (
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    onLine: (stream: "stdout" | "stderr", line: string) => void;
  },
) => Promise<ComposeCommandResult>;

/** Validates a stack name against strict filesystem-safe characters. */
export function validateStackName(name: string): string {
  const trimmed = name.trim();
  if (!STACK_NAME_RE.test(trimmed)) {
    throw new StackValidationError(
      "Stack name must start with a letter or digit and use only lowercase letters, digits, - and _",
    );
  }
  return trimmed;
}

/** Validates Compose YAML syntax and verifies the document is a YAML mapping. */
export function validateComposeYaml(source: string): void {
  if (Buffer.byteLength(source, "utf8") > MAX_FILE_BYTES) {
    throw new StackValidationError("Compose file exceeds the 1 MB limit");
  }
  const doc = parseDocument(source, { prettyErrors: true });
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    throw new StackValidationError(`Invalid YAML: ${first?.message ?? "syntax error"}`);
  }
  if (!isMap(doc.contents)) {
    throw new StackValidationError("Compose file must be a YAML mapping (for example, services:)");
  }
}

/** Checks that `target` stays inside `root` (following symlinks when they exist). */
async function ensureContained(root: string, target: string): Promise<string> {
  const realRoot = await realpath(root);
  const targetDir = dirname(target);
  const realTargetDir = await realpath(targetDir);
  const relDir = relative(realRoot, realTargetDir);
  if (relDir.startsWith("..") || isAbsolute(relDir)) {
    throw new StackForbiddenError("Path escapes the stack directory");
  }
  const candidate = join(realTargetDir, basename(target));
  if (existsSync(candidate)) {
    const realCandidate = await realpath(candidate);
    const relFile = relative(realRoot, realCandidate);
    if (relFile.startsWith("..") || isAbsolute(relFile)) {
      throw new StackForbiddenError("Symlink escapes the stack directory");
    }
    return realCandidate;
  }
  return candidate;
}

async function canRead(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function canWrite(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Default runner using `Bun.spawn(["docker", "compose", ...])`. */
async function defaultComposeRunner(
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    onLine: (stream: "stdout" | "stderr", line: string) => void;
  },
): Promise<ComposeCommandResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["docker", "compose", ...args], {
      cwd: options.cwd,
      env: options.env,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    options.onLine("stderr", `Could not start docker compose: ${errorMessage(error)}`);
    return { exitCode: 127 };
  }

  const pump = async (
    stream: ReadableStream<Uint8Array> | number | undefined,
    kind: "stdout" | "stderr",
  ) => {
    if (!stream || typeof stream === "number") return;
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          const clean = part.replace(ANSI, "").trimEnd();
          if (clean.length > 0) options.onLine(kind, clean);
        }
      }
      const rest = (buffer + decoder.decode()).replace(ANSI, "").trimEnd();
      if (rest.length > 0) options.onLine(kind, rest);
    } finally {
      reader.releaseLock();
    }
  };

  await Promise.all([pump(proc.stdout, "stdout"), pump(proc.stderr, "stderr")]);
  const exitCode = await proc.exited;
  return { exitCode };
}

export class StackManager {
  private stacks = new Map<string, ResolvedStack>();
  private busy = new Map<string, ComposeAction>();
  private runs = new Map<string, ComposeRun>();
  private lastProjects: ComposeProjectMeta[] = [];

  constructor(
    private readonly stacksDir: string | null,
    private readonly hostRoot: string,
    private readonly runner: ComposeRunner = defaultComposeRunner,
    private readonly onChange: () => void = () => {},
  ) {}

  get canCreateStack(): boolean {
    return this.stacksDir !== null;
  }

  /** Re-scans `stacksDir` and merges Compose projects reported by Docker labels. */
  async refresh(projects: ComposeProjectMeta[] = this.lastProjects): Promise<StackSummary[]> {
    this.lastProjects = projects;
    const found = new Map<string, ResolvedStack>();
    const projectByName = new Map(projects.map((p) => [p.project, p]));

    // 1. Scan configured stacks directory (one subfolder per stack).
    if (this.stacksDir && existsSync(this.stacksDir)) {
      try {
        const entries = await readdir(this.stacksDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          if (!STACK_NAME_RE.test(entry.name)) continue;
          const dir = join(this.stacksDir, entry.name);
          const dirStat = await stat(dir).catch(() => null);
          if (!dirStat?.isDirectory()) continue;

          const composeFile = await this.findComposeFile(dir);
          if (!composeFile) continue;

          const filePath = join(dir, composeFile);
          const readable = await canRead(filePath);
          const editable = readable && (await canWrite(filePath)) && (await canWrite(dir));
          const hasEnv = existsSync(join(dir, ".env"));
          const meta = projectByName.get(entry.name);

          found.set(entry.name, {
            name: entry.name,
            dir,
            file: composeFile,
            filePath,
            reportedPath: filePath,
            hasEnv,
            readable,
            editable,
            self: meta?.self ?? false,
            reason: editable
              ? null
              : readable
                ? "Compose file is read-only on disk"
                : "Compose file is not readable",
          });
        }
      } catch (error) {
        log("warn", `Could not scan stacks directory ${this.stacksDir}:`, error);
      }
    }

    // 2. Merge stacks discovered from Docker Compose labels on running/stopped containers.
    for (const meta of projects) {
      const existing = found.get(meta.project);
      if (existing) {
        if (meta.self) existing.self = true;
        continue;
      }

      const resolved = await this.resolveFromLabels(meta);
      found.set(meta.project, resolved);
    }

    this.stacks = found;
    return this.summaries();
  }

  private async findComposeFile(dir: string): Promise<string | null> {
    for (const candidate of COMPOSE_FILENAMES) {
      if (existsSync(join(dir, candidate))) return candidate;
    }
    return null;
  }

  /**
   * Attempts to map a Compose project's Docker labels (`config_files` / `working_dir`)
   * to an accessible file on this filesystem.
   */
  private async resolveFromLabels(meta: ComposeProjectMeta): Promise<ResolvedStack> {
    const reported =
      meta.configFiles[0] ?? (meta.workingDir ? join(meta.workingDir, "compose.yaml") : null);
    const candidates: string[] = [];
    if (meta.configFiles[0]) {
      candidates.push(meta.configFiles[0]);
      if (this.hostRoot) candidates.push(join(this.hostRoot, meta.configFiles[0]));
    }
    if (meta.workingDir) {
      for (const name of COMPOSE_FILENAMES) {
        candidates.push(join(meta.workingDir, name));
        if (this.hostRoot) candidates.push(join(this.hostRoot, meta.workingDir, name));
      }
    }

    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      const readable = await canRead(candidate);
      if (!readable) continue;
      const dir = dirname(candidate);
      const editable = (await canWrite(candidate)) && (await canWrite(dir));
      return {
        name: meta.project,
        dir,
        file: basename(candidate),
        filePath: candidate,
        reportedPath: reported,
        hasEnv: existsSync(join(dir, ".env")),
        readable: true,
        editable,
        self: meta.self,
        reason: editable
          ? null
          : "Mounted read-only; set stacks.dir (or MOORSE_STACKS) to a writable mount to edit",
      };
    }

    const fileName = reported ? basename(reported) : null;
    return {
      name: meta.project,
      dir: null,
      file: fileName,
      filePath: null,
      reportedPath: reported,
      hasEnv: false,
      readable: false,
      editable: false,
      self: meta.self,
      reason: reported
        ? `Compose file at ${reported} is not accessible from moorse. Mount the stacks directory and set stacks.dir or MOORSE_STACKS.`
        : "Compose file location is unknown for this stack.",
    };
  }

  summaries(): StackSummary[] {
    return [...this.stacks.values()]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
      .map((stack) => this.toSummary(stack));
  }

  private toSummary(stack: ResolvedStack): StackSummary {
    return {
      name: stack.name,
      file: stack.file,
      hasEnv: stack.hasEnv,
      readable: stack.readable,
      editable: stack.editable,
      self: stack.self,
      busy: this.busy.get(stack.name) ?? null,
      lastRun: this.runs.get(stack.name) ?? null,
    };
  }

  private requireStack(name: string): ResolvedStack {
    const stack = this.stacks.get(name);
    if (!stack) throw new StackNotFoundError(`No stack "${name}"`);
    return stack;
  }

  /** Reads `compose.yaml` and `.env` key names (never `.env` values). */
  async detail(name: string): Promise<StackDetail> {
    const stack = this.requireStack(name);
    let compose: string | null = null;
    let envKeys: string[] = [];

    if (stack.readable && stack.dir && stack.filePath) {
      const safeCompose = await ensureContained(stack.dir, stack.filePath);
      const info = await stat(safeCompose);
      if (info.size > MAX_FILE_BYTES) {
        throw new StackValidationError("Compose file exceeds the 1 MB limit");
      }
      compose = await readFile(safeCompose, "utf8");

      const envPath = join(stack.dir, ".env");
      if (existsSync(envPath)) {
        try {
          const safeEnv = await ensureContained(stack.dir, envPath);
          const envStat = await stat(safeEnv);
          if (envStat.size <= MAX_FILE_BYTES) {
            envKeys = extractEnvKeys(await readFile(safeEnv, "utf8"));
            stack.hasEnv = true;
          }
        } catch {
          // Unreadable .env should not block reading compose.yaml.
        }
      } else {
        stack.hasEnv = false;
      }
    }

    return {
      ...this.toSummary(stack),
      compose,
      envKeys,
      reason: stack.reason,
    };
  }

  /**
   * Reads `.env` on demand. When `canReveal` is false (read-only viewer), every
   * variable value is replaced with fixed dots before leaving the server.
   */
  async readEnvFile(name: string, canReveal: boolean): Promise<StackEnvResponse> {
    const stack = this.requireStack(name);
    if (!stack.readable || !stack.dir) {
      return { exists: false, canReveal, content: "" };
    }
    const envPath = join(stack.dir, ".env");
    if (!existsSync(envPath)) {
      stack.hasEnv = false;
      return { exists: false, canReveal, content: "" };
    }
    const safeEnv = await ensureContained(stack.dir, envPath);
    const info = await stat(safeEnv);
    if (info.size > MAX_FILE_BYTES) {
      throw new StackValidationError(".env file exceeds the 1 MB limit");
    }
    const raw = await readFile(safeEnv, "utf8");
    stack.hasEnv = true;
    return {
      exists: true,
      canReveal,
      content: canReveal ? raw : redactEnvContent(raw),
    };
  }

  /** Validates and atomically writes `compose.yaml` or `.env`. */
  async saveFile(name: string, kind: ComposeFileKind, content: string): Promise<StackDetail> {
    const stack = this.requireStack(name);
    if (!stack.editable || !stack.dir || !stack.filePath) {
      throw new StackForbiddenError(stack.reason ?? `Stack "${name}" is read-only`);
    }
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
      throw new StackValidationError("File exceeds the 1 MB limit");
    }

    if (kind === "compose") {
      validateComposeYaml(content);
      const safePath = await ensureContained(stack.dir, stack.filePath);
      await atomicWrite(safePath, content);
    } else {
      const envPath = join(stack.dir, ".env");
      const safePath = await ensureContained(stack.dir, envPath);
      await atomicWrite(safePath, content);
      stack.hasEnv = true;
    }

    this.onChange();
    return this.detail(name);
  }

  /** Creates a brand-new stack directory inside `stacksDir`. */
  async create(nameInput: string, compose: string, envContent = ""): Promise<StackDetail> {
    if (!this.stacksDir) {
      throw new StackForbiddenError(
        "Creating stacks requires stacks.dir in moorse.yaml or MOORSE_STACKS to be set",
      );
    }
    const name = validateStackName(nameInput);
    if (this.stacks.has(name)) {
      throw new StackConflictError(`Stack "${name}" already exists`);
    }
    validateComposeYaml(compose);
    if (Buffer.byteLength(envContent, "utf8") > MAX_FILE_BYTES) {
      throw new StackValidationError(".env file exceeds the 1 MB limit");
    }

    await mkdir(this.stacksDir, { recursive: true });
    const stackDir = resolve(this.stacksDir, name);
    const rel = relative(resolve(this.stacksDir), stackDir);
    if (rel.startsWith("..") || isAbsolute(rel) || rel !== name) {
      throw new StackForbiddenError("Invalid stack path");
    }
    if (existsSync(stackDir)) {
      throw new StackConflictError(`Directory "${name}" already exists`);
    }

    await mkdir(stackDir, { recursive: false });
    const composePath = join(stackDir, "compose.yaml");
    await atomicWrite(composePath, compose);
    if (envContent.trim().length > 0) {
      await atomicWrite(join(stackDir, ".env"), envContent);
    }

    await this.refresh();
    this.onChange();
    return this.detail(name);
  }

  /** Whether a single service inside `name` can be updated via `docker compose`. */
  canUpdateService(name: string): boolean {
    const stack = this.stacks.get(name);
    return Boolean(stack?.editable && stack.dir && stack.file && !stack.self);
  }

  /** Pulls and recreates one Compose service without touching sibling services. */
  async updateService(
    name: string,
    service: string,
    options: {
      onPhase?: (phase: ContainerUpdatePhase) => void;
      onLine?: (line: string) => void;
    } = {},
  ): Promise<{ ok: boolean; lines: string[]; error?: string }> {
    const stack = this.requireStack(name);
    if (!stack.editable || !stack.dir || !stack.file) {
      throw new StackForbiddenError(stack.reason ?? `Stack "${name}" cannot be managed here`);
    }
    if (stack.self) {
      throw new StackForbiddenError("That stack contains the container running this dashboard");
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(service)) {
      throw new StackValidationError(`Invalid Compose service name "${service}"`);
    }
    if (this.busy.has(name)) {
      throw new StackConflictError(`Stack "${name}" is already running ${this.busy.get(name)}`);
    }

    const lines: string[] = [];
    const record = (text: string) => {
      lines.push(text);
      if (lines.length > 200) lines.splice(0, lines.length - 200);
      options.onLine?.(text);
    };

    const steps: { phase: ContainerUpdatePhase; display: string; args: string[] }[] = [
      {
        phase: "pulling",
        display: `docker compose pull ${service}`,
        args: ["-f", stack.file, "pull", service],
      },
      {
        phase: "recreating",
        display: `docker compose up --detach --no-deps ${service}`,
        args: ["-f", stack.file, "up", "--detach", "--no-deps", service],
      },
    ];

    this.busy.set(name, "update");
    this.onChange();
    try {
      for (const step of steps) {
        options.onPhase?.(step.phase);
        record(`$ ${step.display}`);
        const result = await this.runner(step.args, {
          cwd: stack.dir,
          env: { ...process.env, COMPOSE_PROJECT_NAME: name },
          onLine: (_stream, line) => record(line),
        });
        if (result.exitCode !== 0) {
          return {
            ok: false,
            lines,
            error: `Command failed (exit ${result.exitCode ?? "?"}): ${step.display}`,
          };
        }
      }
      return { ok: true, lines };
    } catch (error) {
      const message = errorMessage(error);
      record(message);
      return { ok: false, lines, error: message };
    } finally {
      this.busy.delete(name);
      this.onChange();
    }
  }

  /** Runs a Docker Compose lifecycle action and records live streaming output. */
  async run(name: string, action: ComposeAction): Promise<ComposeRun> {
    const stack = this.requireStack(name);
    if (!stack.editable || !stack.dir || !stack.file) {
      throw new StackForbiddenError(stack.reason ?? `Stack "${name}" cannot be managed here`);
    }
    if (stack.self && (action === "stop" || action === "down")) {
      throw new StackForbiddenError("That stack contains the container running this dashboard");
    }
    if (this.busy.has(name)) {
      throw new StackConflictError(`Stack "${name}" is already running ${this.busy.get(name)}`);
    }

    const steps: { display: string; args: string[] }[] =
      action === "deploy"
        ? [
            {
              display: "docker compose up --detach",
              args: ["-f", stack.file, "up", "--detach", "--remove-orphans"],
            },
          ]
        : action === "update"
          ? [
              { display: "docker compose pull", args: ["-f", stack.file, "pull"] },
              {
                display: "docker compose up --detach",
                args: ["-f", stack.file, "up", "--detach", "--remove-orphans"],
              },
            ]
          : action === "stop"
            ? [{ display: "docker compose stop", args: ["-f", stack.file, "stop"] }]
            : [{ display: "docker compose down", args: ["-f", stack.file, "down"] }];

    const run: ComposeRun = {
      action,
      command: steps.map((s) => s.display).join(" && "),
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      lines: [],
    };

    this.busy.set(name, action);
    this.runs.set(name, run);
    this.onChange();

    let emitTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleEmit = () => {
      if (emitTimer) return;
      emitTimer = setTimeout(() => {
        emitTimer = undefined;
        this.onChange();
      }, 120);
    };

    const pushLine = (stream: ComposeRunLine["stream"], text: string) => {
      run.lines.push({ t: Date.now(), stream, text });
      if (run.lines.length > MAX_RUN_LINES) {
        run.lines.splice(0, run.lines.length - MAX_RUN_LINES);
      }
      scheduleEmit();
    };

    try {
      let exitCode: number | null = 0;
      for (const step of steps) {
        pushLine("command", `$ ${step.display}`);
        const result = await this.runner(step.args, {
          cwd: stack.dir,
          env: { ...process.env, COMPOSE_PROJECT_NAME: name },
          onLine: (stream, line) => pushLine(stream, line),
        });
        exitCode = result.exitCode;
        if (exitCode !== 0) break;
      }

      run.exitCode = exitCode;
      run.status = exitCode === 0 ? "done" : "failed";
      run.finishedAt = Date.now();
      return run;
    } catch (error) {
      pushLine("stderr", errorMessage(error));
      run.exitCode = 1;
      run.status = "failed";
      run.finishedAt = Date.now();
      return run;
    } finally {
      clearTimeout(emitTimer);
      this.busy.delete(name);
      this.onChange();
    }
  }
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.moorse-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}
