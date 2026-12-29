import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { isMap, parseDocument } from "yaml";

interface FieldSpec {
  label: string;
  info: string;
  kind?: "block" | "list" | "scalar";
  values?: readonly string[];
}

const TOP_LEVEL: FieldSpec[] = [
  { label: "name", info: "Project name for the Compose application", kind: "scalar" },
  { label: "services", info: "Containers that make up this stack", kind: "block" },
  { label: "networks", info: "Named networks shared across services", kind: "block" },
  { label: "volumes", info: "Named persistent volumes", kind: "block" },
  { label: "configs", info: "Configuration files mounted into services", kind: "block" },
  { label: "secrets", info: "Sensitive data mounted into services", kind: "block" },
  { label: "include", info: "Compose files included in this application", kind: "list" },
];

const SERVICE_FIELDS: FieldSpec[] = [
  { label: "image", info: "Container image name and tag (e.g. nginx:alpine)", kind: "scalar" },
  { label: "build", info: "Build configuration for creating an image", kind: "block" },
  { label: "container_name", info: "Custom container name", kind: "scalar" },
  {
    label: "restart",
    info: "Container restart policy",
    kind: "scalar",
    values: ["unless-stopped", "always", "on-failure", "no"],
  },
  {
    label: "pull_policy",
    info: "When to pull the container image",
    kind: "scalar",
    values: ["missing", "always", "never", "build", "daily", "weekly"],
  },
  { label: "ports", info: "Published host:container port mappings", kind: "list" },
  { label: "expose", info: "Internal ports exposed to linked services", kind: "list" },
  { label: "volumes", info: "Bind mounts and named volumes", kind: "list" },
  { label: "environment", info: "Environment variables passed to the container", kind: "list" },
  { label: "env_file", info: "Files containing environment variables", kind: "list" },
  {
    label: "depends_on",
    info: "Startup and shutdown dependencies between services",
    kind: "block",
  },
  { label: "networks", info: "Networks this service joins", kind: "list" },
  {
    label: "network_mode",
    info: "Network stack mode",
    kind: "scalar",
    values: ["bridge", "host", "none"],
  },
  { label: "labels", info: "Container metadata labels (including moorse.*)", kind: "block" },
  { label: "healthcheck", info: "Command to check container health", kind: "block" },
  { label: "deploy", info: "Deployment, replicas and resource limits", kind: "block" },
  { label: "command", info: "Override the default container command", kind: "scalar" },
  { label: "entrypoint", info: "Override the default container entrypoint", kind: "scalar" },
  { label: "working_dir", info: "Working directory inside the container", kind: "scalar" },
  { label: "user", info: "UID[:GID] or username to run processes as", kind: "scalar" },
  { label: "hostname", info: "Custom container hostname", kind: "scalar" },
  { label: "devices", info: "Host device mappings (e.g. /dev/dri:/dev/dri)", kind: "list" },
  { label: "cap_add", info: "Linux capabilities to add", kind: "list" },
  { label: "cap_drop", info: "Linux capabilities to drop", kind: "list" },
  {
    label: "privileged",
    info: "Grant extended privileges to this container",
    kind: "scalar",
    values: ["false", "true"],
  },
  {
    label: "read_only",
    info: "Mount container root filesystem as read-only",
    kind: "scalar",
    values: ["true", "false"],
  },
  { label: "tmpfs", info: "Mount temporary in-memory filesystems", kind: "list" },
  {
    label: "security_opt",
    info: "Security options (no-new-privileges, seccomp, etc.)",
    kind: "list",
  },
  { label: "logging", info: "Logging driver and options", kind: "block" },
  { label: "profiles", info: "Named profiles that enable this service", kind: "list" },
  { label: "extra_hosts", info: "Additional /etc/hosts entries", kind: "list" },
  { label: "dns", info: "Custom DNS servers", kind: "list" },
  { label: "shm_size", info: "Size of /dev/shm (e.g. 256m)", kind: "scalar" },
  { label: "mem_limit", info: "Memory limit (e.g. 512m, 2g)", kind: "scalar" },
  { label: "cpus", info: "Number of CPUs allocated to the container", kind: "scalar" },
  {
    label: "stop_signal",
    info: "Signal used to stop the container",
    kind: "scalar",
    values: ["SIGTERM", "SIGINT", "SIGQUIT", "SIGHUP"],
  },
  { label: "stop_grace_period", info: "Wait time before SIGKILL (e.g. 30s)", kind: "scalar" },
  { label: "stdin_open", info: "Keep STDIN open (-i)", kind: "scalar", values: ["true", "false"] },
  { label: "tty", info: "Allocate a pseudo-TTY (-t)", kind: "scalar", values: ["true", "false"] },
  {
    label: "init",
    info: "Run an init process inside the container",
    kind: "scalar",
    values: ["true", "false"],
  },
  { label: "sysctls", info: "Kernel parameters to set in the container", kind: "block" },
  { label: "ulimits", info: "Override container ulimits", kind: "block" },
  { label: "configs", info: "Service-level config mounts", kind: "list" },
  { label: "secrets", info: "Service-level secret mounts", kind: "list" },
  { label: "ipc", info: "IPC sharing mode (host, private, shareable)", kind: "scalar" },
  { label: "pid", info: "PID namespace mode (e.g. host)", kind: "scalar" },
  { label: "runtime", info: "Container runtime (e.g. nvidia)", kind: "scalar" },
  { label: "group_add", info: "Additional Linux groups for the container user", kind: "list" },
];

const HEALTHCHECK_FIELDS: FieldSpec[] = [
  { label: "test", info: "Health check command (e.g. ['CMD-SHELL', 'curl -f ...'])", kind: "list" },
  { label: "interval", info: "Time between checks (e.g. 30s)", kind: "scalar" },
  { label: "timeout", info: "Max time to wait for a check (e.g. 10s)", kind: "scalar" },
  { label: "retries", info: "Consecutive failures before unhealthy", kind: "scalar" },
  { label: "start_period", info: "Initialization grace period (e.g. 40s)", kind: "scalar" },
  { label: "start_interval", info: "Check interval during start_period", kind: "scalar" },
  {
    label: "disable",
    info: "Disable any image-defined healthcheck",
    kind: "scalar",
    values: ["true", "false"],
  },
];

const BUILD_FIELDS: FieldSpec[] = [
  { label: "context", info: "Build context directory or Git URL", kind: "scalar" },
  { label: "dockerfile", info: "Alternate Dockerfile path", kind: "scalar" },
  { label: "args", info: "Build-time ARG key-value pairs", kind: "block" },
  { label: "target", info: "Named build stage to build", kind: "scalar" },
  { label: "platforms", info: "Target platforms (e.g. linux/amd64)", kind: "list" },
  {
    label: "pull",
    info: "Always pull newer base images",
    kind: "scalar",
    values: ["true", "false"],
  },
  { label: "cache_from", info: "Cache sources for BuildKit", kind: "list" },
  { label: "cache_to", info: "Cache export destinations", kind: "list" },
  { label: "labels", info: "Metadata labels added to the built image", kind: "block" },
  { label: "network", info: "Network mode during RUN instructions", kind: "scalar" },
  { label: "shm_size", info: "Size of /dev/shm during build", kind: "scalar" },
];

const DEPLOY_FIELDS: FieldSpec[] = [
  { label: "mode", info: "Scheduling mode", kind: "scalar", values: ["replicated", "global"] },
  { label: "replicas", info: "Number of container instances", kind: "scalar" },
  { label: "resources", info: "CPU, memory and GPU limits/reservations", kind: "block" },
  { label: "restart_policy", info: "Restart policy for deployed tasks", kind: "block" },
  { label: "placement", info: "Placement constraints and preferences", kind: "block" },
  { label: "labels", info: "Labels applied to the service", kind: "block" },
];

const RESOURCES_FIELDS: FieldSpec[] = [
  { label: "limits", info: "Hard resource limits", kind: "block" },
  { label: "reservations", info: "Soft resource reservations (including GPUs)", kind: "block" },
];

const RESOURCE_QUOTA_FIELDS: FieldSpec[] = [
  { label: "cpus", info: "CPU share limit (e.g. '2.0')", kind: "scalar" },
  { label: "memory", info: "Memory limit (e.g. 1G, 512M)", kind: "scalar" },
  { label: "pids", info: "Maximum number of PIDs", kind: "scalar" },
  { label: "devices", info: "Device / GPU reservations", kind: "list" },
];

const LOGGING_FIELDS: FieldSpec[] = [
  {
    label: "driver",
    info: "Docker logging driver",
    kind: "scalar",
    values: ["json-file", "local", "journald", "syslog", "none"],
  },
  { label: "options", info: "Driver-specific logging options (max-size, max-file)", kind: "block" },
];

const DEPENDS_ON_ITEM_FIELDS: FieldSpec[] = [
  {
    label: "condition",
    info: "Condition to wait for before starting",
    kind: "scalar",
    values: ["service_healthy", "service_started", "service_completed_successfully"],
  },
  {
    label: "restart",
    info: "Restart this service when dependency updates",
    kind: "scalar",
    values: ["true", "false"],
  },
  {
    label: "required",
    info: "Fail startup if dependency is not included",
    kind: "scalar",
    values: ["true", "false"],
  },
];

const VOLUME_TOP_FIELDS: FieldSpec[] = [
  { label: "driver", info: "Volume driver (default: local)", kind: "scalar", values: ["local"] },
  { label: "driver_opts", info: "Driver-specific mount options", kind: "block" },
  {
    label: "external",
    info: "Use a pre-existing volume",
    kind: "scalar",
    values: ["true", "false"],
  },
  { label: "name", info: "Custom Docker volume name", kind: "scalar" },
  { label: "labels", info: "Volume metadata labels", kind: "block" },
];

const NETWORK_TOP_FIELDS: FieldSpec[] = [
  {
    label: "driver",
    info: "Network driver",
    kind: "scalar",
    values: ["bridge", "overlay", "macvlan", "ipvlan", "host", "none"],
  },
  { label: "driver_opts", info: "Driver-specific options", kind: "block" },
  {
    label: "external",
    info: "Attach to an existing external network",
    kind: "scalar",
    values: ["true", "false"],
  },
  {
    label: "internal",
    info: "Restrict external access to the network",
    kind: "scalar",
    values: ["true", "false"],
  },
  {
    label: "attachable",
    info: "Allow standalone containers to attach",
    kind: "scalar",
    values: ["true", "false"],
  },
  { label: "ipam", info: "Custom IPAM subnet/gateway settings", kind: "block" },
  { label: "name", info: "Custom Docker network name", kind: "scalar" },
  { label: "labels", info: "Network metadata labels", kind: "block" },
];

const MOORSE_LABEL_FIELDS: FieldSpec[] = [
  { label: "moorse.name", info: "Display name shown on the moorse dashboard", kind: "scalar" },
  { label: "moorse.url", info: "Web UI URL opened from the dashboard", kind: "scalar" },
  { label: "moorse.icon", info: "Icon (di:<name>, https://..., or /icons/...)", kind: "scalar" },
  { label: "moorse.group", info: "Group name for organizing containers", kind: "scalar" },
  {
    label: "moorse.hide",
    info: 'Set to "true" to hide from moorse',
    kind: "scalar",
    values: ['"true"', '"false"'],
  },
  {
    label: "moorse.alerts",
    info: 'Set to "false" to mute alerts for this container',
    kind: "scalar",
    values: ['"false"', '"true"'],
  },
];

const LINUX_CAPABILITIES = [
  "ALL",
  "NET_ADMIN",
  "NET_BIND_SERVICE",
  "NET_RAW",
  "SYS_ADMIN",
  "SYS_PTRACE",
  "SYS_TIME",
  "CHOWN",
  "DAC_OVERRIDE",
  "SETGID",
  "SETUID",
] as const;

function valuesForKey(path: string[], key: string): readonly string[] {
  const [root, , third] = path;
  if (root === "services") {
    if (path.length === 2) {
      return SERVICE_FIELDS.find((f) => f.label === key)?.values ?? [];
    }
    if (path.length === 3) {
      if (third === "healthcheck") {
        return HEALTHCHECK_FIELDS.find((f) => f.label === key)?.values ?? [];
      }
      if (third === "build") return BUILD_FIELDS.find((f) => f.label === key)?.values ?? [];
      if (third === "deploy") return DEPLOY_FIELDS.find((f) => f.label === key)?.values ?? [];
      if (third === "logging") return LOGGING_FIELDS.find((f) => f.label === key)?.values ?? [];
      if (third === "labels") return MOORSE_LABEL_FIELDS.find((f) => f.label === key)?.values ?? [];
    }
    if (path.length === 4 && third === "depends_on") {
      return DEPENDS_ON_ITEM_FIELDS.find((f) => f.label === key)?.values ?? [];
    }
  }
  if (root === "volumes" && path.length === 2) {
    return VOLUME_TOP_FIELDS.find((f) => f.label === key)?.values ?? [];
  }
  if (root === "networks" && path.length === 2) {
    return NETWORK_TOP_FIELDS.find((f) => f.label === key)?.values ?? [];
  }
  return [];
}

/** Computes the YAML ancestor key path for a given line index and indentation level. */
function ancestorPath(lines: string[], lineIndex: number, targetIndent: number): string[] {
  const stack: { indent: number; key: string }[] = [];
  let minIndent = targetIndent;

  for (let i = lineIndex - 1; i >= 0; i--) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const indent = raw.length - raw.trimStart().length;
    if (indent >= minIndent) continue;

    const keyMatch = /^(?:-\s+)?([A-Za-z0-9_.-]+)\s*:/.exec(trimmed);
    if (keyMatch?.[1]) {
      stack.push({ indent, key: keyMatch[1] });
      minIndent = indent;
      if (indent === 0) break;
    }
  }

  return stack.reverse().map((item) => item.key);
}

/** Extracts top-level service, volume, and network names from the current Compose document. */
function extractDocumentSymbols(source: string): {
  services: string[];
  volumes: string[];
  networks: string[];
} {
  try {
    const doc = parseDocument(source);
    const mapKeys = (key: string): string[] => {
      if (!isMap(doc.contents)) return [];
      const section = doc.contents.get(key, true);
      if (!isMap(section)) return [];
      return section.items.map((item) => String(item.key)).filter((name) => name.length > 0);
    };
    return {
      services: mapKeys("services"),
      volumes: mapKeys("volumes"),
      networks: mapKeys("networks"),
    };
  } catch {
    return { services: [], volumes: [], networks: [] };
  }
}

function toKeyCompletions(fields: readonly FieldSpec[]): Completion[] {
  return fields.map((field) => ({
    label: field.label,
    type: "property",
    info: field.info,
    apply:
      field.kind === "block"
        ? `${field.label}:\n  `
        : field.kind === "list"
          ? `${field.label}:\n  - `
          : `${field.label}: `,
  }));
}

function fieldsForPath(
  path: string[],
  symbols: ReturnType<typeof extractDocumentSymbols>,
): Completion[] {
  if (path.length === 0) return toKeyCompletions(TOP_LEVEL);
  const [root, second, third, fourth] = path;

  if (root === "services") {
    if (path.length === 2) return toKeyCompletions(SERVICE_FIELDS);
    if (path.length === 3) {
      if (third === "healthcheck") return toKeyCompletions(HEALTHCHECK_FIELDS);
      if (third === "build") return toKeyCompletions(BUILD_FIELDS);
      if (third === "deploy") return toKeyCompletions(DEPLOY_FIELDS);
      if (third === "logging") return toKeyCompletions(LOGGING_FIELDS);
      if (third === "labels") return toKeyCompletions(MOORSE_LABEL_FIELDS);
      if (third === "depends_on") {
        return symbols.services
          .filter((name) => name !== second)
          .map((name) => ({
            label: name,
            type: "variable",
            detail: "service",
            apply: `${name}:\n  condition: service_healthy`,
          }));
      }
      if (third === "networks") {
        return symbols.networks.map((name) => ({
          label: name,
          type: "variable",
          detail: "network",
          apply: `${name}:`,
        }));
      }
    }
    if (path.length === 4) {
      if (third === "deploy" && fourth === "resources") return toKeyCompletions(RESOURCES_FIELDS);
      if (third === "depends_on") return toKeyCompletions(DEPENDS_ON_ITEM_FIELDS);
      if (third === "logging" && fourth === "options") {
        return toKeyCompletions([
          { label: "max-size", info: "Maximum log file size (e.g. 10m)", kind: "scalar" },
          { label: "max-file", info: "Maximum rotated log files (e.g. '3')", kind: "scalar" },
        ]);
      }
    }
    if (path.length === 5 && third === "deploy" && fourth === "resources") {
      return toKeyCompletions(RESOURCE_QUOTA_FIELDS);
    }
  }

  if (root === "volumes" && path.length === 2) return toKeyCompletions(VOLUME_TOP_FIELDS);
  if (root === "networks" && path.length === 2) return toKeyCompletions(NETWORK_TOP_FIELDS);
  return [];
}

/**
 * Builds a CodeMirror autocomplete source for Docker Compose YAML files,
 * aware of Compose spec keys, enum values, moorse labels, sibling services,
 * and `${VAR}` variables from the stack's `.env` file.
 */
export function createComposeCompletionSource(getEnvKeys: () => readonly string[]) {
  return function composeComplete(context: CompletionContext): CompletionResult | null {
    const line = context.state.doc.lineAt(context.pos);
    const before = line.text.slice(0, context.pos - line.from);

    // 1. Inside `${VAR}` environment interpolation
    const envMatch = /\$\{([A-Za-z0-9_]*)$/.exec(before);
    if (envMatch) {
      const keys = getEnvKeys();
      if (keys.length === 0) return null;
      const from = context.pos - (envMatch[1]?.length ?? 0);
      const hasClose = line.text.slice(context.pos - line.from).startsWith("}");
      return {
        from,
        options: keys.map((key) => ({
          label: key,
          type: "variable",
          detail: ".env",
          apply: hasClose ? key : `${key}}`,
        })),
      };
    }

    // Ignore completions inside YAML comments.
    if (/^\s*#/.test(before)) return null;

    const allLines = context.state.doc.toString().split("\n");
    const lineIndex = line.number - 1;
    const indent = before.length - before.trimStart().length;

    // 2. Value position after `key: `
    const valueMatch = /^\s*(?:-\s+)?([A-Za-z0-9_.-]+)\s*:\s+([^\s#]*)$/.exec(before);
    if (valueMatch) {
      const key = valueMatch[1] ?? "";
      const typed = valueMatch[2] ?? "";
      const path = ancestorPath(allLines, lineIndex, indent);
      const allowed = valuesForKey(path, key);
      if (allowed.length === 0) return null;
      return {
        from: context.pos - typed.length,
        options: allowed.map((val) => ({
          label: val,
          type: "enum",
          detail: key,
        })),
      };
    }

    // 3. List item position (`- foo`)
    const listMatch = /^(\s*)-\s+([^\s#]*)$/.exec(before);
    if (listMatch) {
      const listIndent = (listMatch[1] ?? "").length;
      const typed = listMatch[2] ?? "";
      const path = ancestorPath(allLines, lineIndex, listIndent);
      const parent = path[path.length - 1];
      const serviceName = path[1];
      const symbols = extractDocumentSymbols(context.state.doc.toString());

      let options: Completion[] = [];
      if (parent === "depends_on") {
        options = symbols.services
          .filter((name) => name !== serviceName)
          .map((name) => ({ label: name, type: "variable", detail: "service" }));
      } else if (parent === "networks") {
        options = symbols.networks.map((name) => ({
          label: name,
          type: "variable",
          detail: "network",
        }));
      } else if (parent === "volumes") {
        options = symbols.volumes.map((name) => ({
          label: `${name}:/data`,
          type: "variable",
          detail: "volume",
        }));
      } else if (parent === "cap_add" || parent === "cap_drop") {
        options = LINUX_CAPABILITIES.map((cap) => ({
          label: cap,
          type: "constant",
          detail: "capability",
        }));
      } else if (parent === "environment") {
        options = getEnvKeys().map((key) => ({
          label: `${key}=\${${key}}`,
          type: "variable",
          detail: ".env",
        }));
      } else if (parent === "labels") {
        options = MOORSE_LABEL_FIELDS.map((f) => ({
          label: `${f.label}=`,
          type: "property",
          info: f.info,
        }));
      }

      if (options.length === 0) return null;
      return { from: context.pos - typed.length, options };
    }

    // 4. Key position at start of line
    const keyMatch = /^(\s*)([A-Za-z0-9_.-]*)$/.exec(before);
    if (!keyMatch) return null;
    const typed = keyMatch[2] ?? "";
    if (!context.explicit && typed.length === 0) return null;

    const path = ancestorPath(allLines, lineIndex, indent);
    const symbols = extractDocumentSymbols(context.state.doc.toString());
    const options = fieldsForPath(path, symbols);
    if (options.length === 0) return null;

    return {
      from: context.pos - typed.length,
      options,
      validFor: /^[A-Za-z0-9_.-]*$/,
    };
  };
}
