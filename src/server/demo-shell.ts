import type { MachineInfo } from "../shared/types";
import type { ShellOptions, ShellSession } from "./shell";

export interface DemoShellContainer {
  name: string;
  image: string;
  project: string | null;
  startedAt: number;
  memBytes: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const BLUE = "\x1b[1;34m";
const CYAN = "\x1b[36m";
const RED = "\x1b[31m";

const COMMANDS = [
  "cat",
  "cd",
  "clear",
  "date",
  "df",
  "echo",
  "env",
  "exit",
  "free",
  "help",
  "hostname",
  "id",
  "ls",
  "ps",
  "pwd",
  "uname",
  "uptime",
  "whoami",
] as const;

interface DirNode {
  kind: "dir";
  entries: Record<string, FsNode>;
}
interface FileNode {
  kind: "file";
  content: string;
}
type FsNode = DirNode | FileNode;

function buildFs(container: DemoShellContainer, machine: Omit<MachineInfo, "bootTime">): DirNode {
  const dir = (entries: Record<string, FsNode> = {}): DirNode => ({ kind: "dir", entries });
  const file = (content: string): FileNode => ({ kind: "file", content });
  return dir({
    bin: dir({
      sh: file("ELF binary (demo)"),
      busybox: file("ELF binary (demo)"),
    }),
    config: dir({
      [`${container.name}.yaml`]: file(
        `# ${container.name} configuration (demo)\nservice: ${container.name}\nimage: ${container.image}\nlog_level: info\n`,
      ),
    }),
    etc: dir({
      hostname: file(`${container.name}\n`),
      "os-release": file(
        `PRETTY_NAME="${machine.os}"\nNAME="${machine.os.split(" ")[0]}"\nHOME_URL="https://example.invalid"\n`,
      ),
      hosts: file(`127.0.0.1\tlocalhost\n172.18.0.4\t${container.name}\n`),
    }),
    tmp: dir({}),
    usr: dir({
      bin: dir({}),
      local: dir({ bin: dir({}) }),
    }),
    var: dir({
      log: dir({
        [`${container.name}.log`]: file(
          `level=info msg="service ready" name=${container.name} image=${container.image}\nlevel=info msg="health check ok"\n`,
        ),
      }),
    }),
  });
}

function normalizePath(cwd: string, target: string): string {
  const raw = target.startsWith("/") ? target : `${cwd}/${target}`;
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

function lookup(root: DirNode, path: string): FsNode | null {
  if (path === "/") return root;
  let node: FsNode = root;
  for (const seg of path.slice(1).split("/")) {
    if (node.kind !== "dir") return null;
    const next: FsNode | undefined = node.entries[seg];
    if (!next) return null;
    node = next;
  }
  return node;
}

/**
 * A lightweight pretend PTY shell for demo mode. Handles line editing, cursor
 * movement, history, tab completion, ANSI colors and common inspection commands
 * so the terminal UX can be exercised without Docker.
 */
export function createDemoShell(
  container: DemoShellContainer,
  machine: Omit<MachineInfo, "bootTime">,
  options: ShellOptions,
): ShellSession {
  const root = buildFs(container, machine);
  let cwd = "/";
  let line = "";
  let cursor = 0;
  let escBuf = "";
  const history: string[] = [];
  let historyIndex = 0;
  let savedLine = "";
  let closed = false;
  let cols = options.cols;

  const dataListeners: ((chunk: Uint8Array) => void)[] = [];
  const exitListeners: ((code: number | null, error?: string) => void)[] = [];
  const pending: Uint8Array[] = [];
  let exited: { code: number | null; error?: string } | null = null;

  const emit = (text: string) => {
    if (closed) return;
    const bytes = encoder.encode(text);
    if (dataListeners.length === 0) {
      pending.push(bytes);
      return;
    }
    for (const listener of dataListeners) listener(bytes);
  };

  const emitLines = (lines: string[]) => emit(`${lines.join("\r\n")}\r\n`);

  const finish = (code: number | null, error?: string) => {
    if (closed) return;
    closed = true;
    exited = { code, error };
    for (const listener of exitListeners) listener(code, error);
  };

  const prompt = () => `${GREEN}root@${container.name}${RESET}:${BLUE}${cwd}${RESET}# `;
  const promptVisibleLength = () => `root@${container.name}:${cwd}# `.length;

  const redrawLine = () => {
    // Move to column 1, clear line, reprint prompt + buffer, then position cursor.
    const tail = line.length - cursor;
    const back = tail > 0 ? `\x1b[${tail}D` : "";
    emit(`\r\x1b[K${prompt()}${line}${back}`);
  };

  const formatDuration = (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86_400);
    const h = Math.floor((s % 86_400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d} days, ${h}:${String(m).padStart(2, "0")}`;
    return `${h}:${String(m).padStart(2, "0")}`;
  };

  const runCommand = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (history[history.length - 1] !== trimmed) history.push(trimmed);
    historyIndex = history.length;

    const tokens = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
    const args = tokens.map((t) =>
      (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))
        ? t.slice(1, -1)
        : t,
    );
    const cmd = args[0] ?? "";
    const rest = args.slice(1);

    switch (cmd) {
      case "help":
        emitLines([
          `Available commands: ${CYAN}${COMMANDS.join("  ")}${RESET}`,
          `${DIM}Tip: use Tab to complete, Up/Down for history, Ctrl+L to clear, Ctrl+D to exit.${RESET}`,
        ]);
        break;

      case "pwd":
        emit(`${cwd}\r\n`);
        break;

      case "cd": {
        const target = rest[0] === undefined || rest[0] === "~" ? "/" : rest[0];
        const next = normalizePath(cwd, target);
        const node = lookup(root, next);
        if (!node) emit(`${RED}sh: cd: ${target}: No such file or directory${RESET}\r\n`);
        else if (node.kind !== "dir") emit(`${RED}sh: cd: ${target}: Not a directory${RESET}\r\n`);
        else cwd = next;
        break;
      }

      case "ls": {
        const flags = new Set(rest.filter((a) => a.startsWith("-")).join(""));
        const targetArg = rest.find((a) => !a.startsWith("-"));
        const path = targetArg ? normalizePath(cwd, targetArg) : cwd;
        const node = lookup(root, path);
        if (!node) {
          emit(`${RED}ls: ${targetArg}: No such file or directory${RESET}\r\n`);
          break;
        }
        if (node.kind === "file") {
          emit(`${targetArg ?? path}\r\n`);
          break;
        }
        const names = Object.keys(node.entries).sort();
        if (flags.has("l")) {
          if (flags.has("a")) {
            emit(`drwxr-xr-x 1 root root    0 Nov 30 22:33 ${BLUE}.${RESET}\r\n`);
            emit(`drwxr-xr-x 1 root root    0 Nov 30 22:33 ${BLUE}..${RESET}\r\n`);
          }
          for (const name of names) {
            const entry = node.entries[name] as FsNode;
            if (entry.kind === "dir") {
              emit(`drwxr-xr-x 1 root root 4096 Nov 30 22:33 ${BLUE}${name}${RESET}\r\n`);
            } else {
              const size = String(entry.content.length).padStart(4);
              emit(`-rw-r--r-- 1 root root ${size} Nov 30 22:33 ${name}\r\n`);
            }
          }
        } else {
          const rendered = names.map((name) =>
            node.entries[name]?.kind === "dir" ? `${BLUE}${name}${RESET}` : name,
          );
          if (rendered.length > 0) emit(`${rendered.join("  ")}\r\n`);
        }
        break;
      }

      case "cat": {
        if (rest.length === 0) {
          emit(`${DIM}usage: cat <file>${RESET}\r\n`);
          break;
        }
        for (const arg of rest) {
          const path = normalizePath(cwd, arg);
          const node = lookup(root, path);
          if (!node) emit(`${RED}cat: ${arg}: No such file or directory${RESET}\r\n`);
          else if (node.kind === "dir") emit(`${RED}cat: ${arg}: Is a directory${RESET}\r\n`);
          else emit(node.content.replace(/\n/g, "\r\n"));
        }
        break;
      }

      case "echo":
        emit(`${rest.join(" ")}\r\n`);
        break;

      case "whoami":
        emit("root\r\n");
        break;

      case "id":
        emit("uid=0(root) gid=0(root) groups=0(root)\r\n");
        break;

      case "hostname":
        emit(`${container.name}\r\n`);
        break;

      case "uname":
        if (rest.includes("-a")) {
          emit(
            `Linux ${container.name} ${machine.kernel} #1 SMP PREEMPT_DYNAMIC ${machine.arch === "x64" ? "x86_64" : machine.arch} GNU/Linux\r\n`,
          );
        } else {
          emit("Linux\r\n");
        }
        break;

      case "ps":
        emitLines([
          "PID   USER     TIME  COMMAND",
          `    1 root      0:42 /usr/local/bin/${container.name}`,
          "   18 root      0:00 /bin/sh",
          "   24 root      0:00 ps",
        ]);
        break;

      case "env":
        emitLines([
          `HOSTNAME=${container.name}`,
          "TERM=xterm-256color",
          "COLORTERM=truecolor",
          "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          `IMAGE=${container.image}`,
          ...(container.project ? [`COMPOSE_PROJECT=${container.project}`] : []),
          "MOORSE_DEMO=1",
        ]);
        break;

      case "uptime":
        emit(
          ` up ${formatDuration(Date.now() - container.startedAt)}, load average: 0.12, 0.18, 0.15\r\n`,
        );
        break;

      case "date":
        emit(`${new Date().toUTCString()}\r\n`);
        break;

      case "free": {
        const mb = Math.max(4, Math.round(container.memBytes / (1024 * 1024)));
        emitLines([
          "              total        used        free      shared  buff/cache   available",
          `Mem:          65536       ${String(mb).padStart(5)}       41200          12       24336       58100`,
          "Swap:          8192         328        7864",
        ]);
        break;
      }

      case "df":
        emitLines([
          "Filesystem      Size  Used Avail Use% Mounted on",
          "overlay         476G  198G  254G  44% /",
          "tmpfs            64M     0   64M   0% /dev",
        ]);
        break;

      case "clear":
        emit("\x1b[2J\x1b[H");
        break;

      case "exit": {
        const code = rest[0] !== undefined && /^\d+$/.test(rest[0]) ? Number(rest[0]) : 0;
        emit("logout\r\n");
        finish(code);
        break;
      }

      default:
        emit(`${RED}sh: ${cmd}: not found${RESET}\r\n`);
        break;
    }
  };

  const autocomplete = () => {
    const before = line.slice(0, cursor);
    const parts = before.split(/\s+/);
    const current = parts[parts.length - 1] ?? "";
    let candidates: string[] = [];

    if (parts.length <= 1) {
      candidates = COMMANDS.filter((c) => c.startsWith(current));
    } else {
      const slash = current.lastIndexOf("/");
      const dirPart = slash >= 0 ? current.slice(0, slash + 1) : "";
      const prefix = slash >= 0 ? current.slice(slash + 1) : current;
      const dirPath = dirPart ? normalizePath(cwd, dirPart) : cwd;
      const node = lookup(root, dirPath);
      if (node?.kind === "dir") {
        candidates = Object.entries(node.entries)
          .filter(([name]) => name.startsWith(prefix))
          .map(([name, entry]) => `${dirPart}${name}${entry.kind === "dir" ? "/" : ""}`);
      }
    }

    if (candidates.length === 1) {
      const match = candidates[0] as string;
      const suffix = match.slice(current.length) + (match.endsWith("/") ? "" : " ");
      line = line.slice(0, cursor) + suffix + line.slice(cursor);
      cursor += suffix.length;
      redrawLine();
    } else if (candidates.length > 1) {
      emit(`\r\n${candidates.join("  ")}\r\n`);
      redrawLine();
    }
  };

  const handleEscape = (seq: string) => {
    if (seq === "\x1b[A") {
      // Up: older history
      if (historyIndex > 0) {
        if (historyIndex === history.length) savedLine = line;
        historyIndex--;
        line = history[historyIndex] ?? "";
        cursor = line.length;
        redrawLine();
      }
    } else if (seq === "\x1b[B") {
      // Down: newer history
      if (historyIndex < history.length) {
        historyIndex++;
        line = historyIndex === history.length ? savedLine : (history[historyIndex] ?? "");
        cursor = line.length;
        redrawLine();
      }
    } else if (seq === "\x1b[D") {
      // Left
      if (cursor > 0) {
        cursor--;
        emit("\x1b[D");
      }
    } else if (seq === "\x1b[C") {
      // Right
      if (cursor < line.length) {
        cursor++;
        emit("\x1b[C");
      }
    } else if (seq === "\x1b[H" || seq === "\x1b[1~") {
      // Home
      cursor = 0;
      redrawLine();
    } else if (seq === "\x1b[F" || seq === "\x1b[4~") {
      // End
      cursor = line.length;
      redrawLine();
    } else if (seq === "\x1b[3~") {
      // Delete
      if (cursor < line.length) {
        line = line.slice(0, cursor) + line.slice(cursor + 1);
        redrawLine();
      }
    }
  };

  const handleChar = (ch: string) => {
    if (closed) return;

    if (escBuf) {
      escBuf += ch;
      if (escBuf.length === 2 && ch !== "[" && ch !== "O") {
        escBuf = "";
        return;
      }
      if (escBuf.length >= 3 && /[@-~]/.test(ch)) {
        const seq = escBuf;
        escBuf = "";
        handleEscape(seq);
      } else if (escBuf.length > 8) {
        escBuf = "";
      }
      return;
    }

    const code = ch.charCodeAt(0);
    if (ch === "\x1b") {
      escBuf = "\x1b";
      return;
    }
    if (ch === "\r" || ch === "\n") {
      emit("\r\n");
      const current = line;
      line = "";
      cursor = 0;
      runCommand(current);
      if (!closed) emit(prompt());
      return;
    }
    if (ch === "\x03") {
      // Ctrl+C
      line = "";
      cursor = 0;
      emit(`^C\r\n${prompt()}`);
      return;
    }
    if (ch === "\x04") {
      // Ctrl+D on empty line exits
      if (line.length === 0) {
        emit("logout\r\n");
        finish(0);
      }
      return;
    }
    if (ch === "\x0c") {
      // Ctrl+L clears screen
      emit("\x1b[2J\x1b[H");
      redrawLine();
      return;
    }
    if (ch === "\x01") {
      // Ctrl+A start of line
      cursor = 0;
      redrawLine();
      return;
    }
    if (ch === "\x05") {
      // Ctrl+E end of line
      cursor = line.length;
      redrawLine();
      return;
    }
    if (ch === "\x15") {
      // Ctrl+U clear before cursor
      line = line.slice(cursor);
      cursor = 0;
      redrawLine();
      return;
    }
    if (ch === "\x0b") {
      // Ctrl+K clear after cursor
      line = line.slice(0, cursor);
      redrawLine();
      return;
    }
    if (ch === "\x17") {
      // Ctrl+W delete previous word
      const before = line.slice(0, cursor).replace(/\S+\s*$/, "");
      line = before + line.slice(cursor);
      cursor = before.length;
      redrawLine();
      return;
    }
    if (ch === "\t") {
      autocomplete();
      return;
    }
    if (ch === "\x7f" || ch === "\x08") {
      if (cursor > 0) {
        line = line.slice(0, cursor - 1) + line.slice(cursor);
        cursor--;
        if (cursor === line.length && promptVisibleLength() + line.length + 1 < cols) {
          emit("\b \b");
        } else {
          redrawLine();
        }
      }
      return;
    }
    if (code >= 0x20) {
      if (cursor === line.length) {
        line += ch;
        cursor++;
        emit(ch);
      } else {
        line = line.slice(0, cursor) + ch + line.slice(cursor);
        cursor++;
        redrawLine();
      }
    }
  };

  options.signal.addEventListener("abort", () => {
    closed = true;
  });

  // Initial banner and prompt, matching the dashboard's restrained voice.
  emit(
    `${DIM}This is demo data: a pretend shell in ${container.name}. Type help.${RESET}\r\n${prompt()}`,
  );

  return {
    shell: "demo",
    write(data) {
      if (closed) return;
      const text = decoder.decode(data, { stream: true });
      for (const ch of text) handleChar(ch);
    },
    resize(nextCols) {
      cols = nextCols;
    },
    close() {
      closed = true;
    },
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
