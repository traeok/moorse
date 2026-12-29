import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { type ITheme, Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RotateCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { isUnsafeLink } from "../shared/links";
import type { ShellServerEvent } from "../shared/types";
import { type Theme, useStore } from "./store";

export type ShellStatus =
  | { state: "connecting" }
  | { state: "connected"; shell: string; cols: number; rows: number }
  | { state: "exited"; code: number | null }
  | { state: "failed"; message: string };

interface ContainerShellProps {
  machineId: string;
  containerId: string;
  /** True while the Shell tab is visible; hidden keeps the session alive across tab switches. */
  visible: boolean;
  /** Incrementing this tears down and starts a fresh session. */
  attempt: number;
  status: ShellStatus;
  onStatus: (status: ShellStatus) => void;
  onReconnect: () => void;
}

/** Curated palettes aligned to moorse's dark/light neutral ramp and OKLCH vitals hues. */
const THEMES: Record<Theme, ITheme> = {
  dark: {
    background: "#15161a",
    foreground: "#eef0f3",
    cursor: "#eef0f3",
    cursorAccent: "#15161a",
    selectionBackground: "rgba(238, 240, 243, 0.22)",
    selectionInactiveBackground: "rgba(238, 240, 243, 0.12)",
    black: "#1d1f24",
    red: "#ee5d62",
    green: "#4cc38a",
    yellow: "#f0b23e",
    blue: "#6ea8fe",
    magenta: "#c98cff",
    cyan: "#5bc8c8",
    white: "#d7dbe2",
    brightBlack: "#6d7380",
    brightRed: "#ff7a7f",
    brightGreen: "#6dd9a4",
    brightYellow: "#f6c768",
    brightBlue: "#93bfff",
    brightMagenta: "#dbb0ff",
    brightCyan: "#7fe0e0",
    brightWhite: "#eef0f3",
  },
  light: {
    background: "#ffffff",
    foreground: "#15171c",
    cursor: "#15171c",
    cursorAccent: "#ffffff",
    selectionBackground: "rgba(21, 23, 28, 0.16)",
    selectionInactiveBackground: "rgba(21, 23, 28, 0.08)",
    black: "#15171c",
    red: "#d93f44",
    green: "#1c9a58",
    yellow: "#b57206",
    blue: "#2563eb",
    magenta: "#8b3dff",
    cyan: "#0e8585",
    white: "#666d7a",
    brightBlack: "#828895",
    brightRed: "#e34d52",
    brightGreen: "#22a862",
    brightYellow: "#c47f08",
    brightBlue: "#3b82f6",
    brightMagenta: "#9e5cff",
    brightCyan: "#149999",
    brightWhite: "#4c5361",
  },
};

const ICON = { size: 14, strokeWidth: 1.75, "aria-hidden": true } as const;
const encoder = new TextEncoder();

function shellSocketUrl(
  machineId: string,
  containerId: string,
  cols: number,
  rows: number,
): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const query = new URLSearchParams({ cols: String(cols), rows: String(rows) });
  return `${proto}//${window.location.host}/api/machines/${encodeURIComponent(machineId)}/containers/${encodeURIComponent(containerId)}/shell?${query}`;
}

/**
 * Interactive container terminal powered by xterm.js with WebGL acceleration
 * (falling back cleanly to the built-in renderer when WebGL is unavailable).
 */
export default function ContainerShell({
  machineId,
  containerId,
  visible,
  attempt,
  status,
  onStatus,
  onReconnect,
}: ContainerShellProps) {
  const theme = useStore((s) => s.theme);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const statusRef = useRef(status);
  const onStatusRef = useRef(onStatus);
  const onReconnectRef = useRef(onReconnect);
  const themeRef = useRef(theme);
  statusRef.current = status;
  onStatusRef.current = onStatus;
  onReconnectRef.current = onReconnect;
  themeRef.current = theme;

  // Keep the terminal palette in sync with live dark/light theme toggles.
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.theme = THEMES[theme];
  }, [theme]);

  // Refit and focus whenever the user switches back to the Shell tab.
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // Container may still be laying out.
      }
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt intentionally restarts the session
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let disposed = false;
    let shellName = "sh";
    let settledEnd = false;
    let webgl: WebglAddon | null = null;

    const term = new Terminal({
      fontFamily: '"Geist Mono Variable", ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 12,
      lineHeight: 1.45,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorWidth: 2,
      scrollback: 5000,
      smoothScrollDuration: 100,
      theme: THEMES[themeRef.current],
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault();
        if (!isUnsafeLink(uri)) window.open(uri, "_blank", "noopener,noreferrer");
      }),
    );

    term.open(container);
    termRef.current = term;
    fitRef.current = fit;

    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        addon.dispose();
        webgl = null;
      });
      term.loadAddon(addon);
      webgl = addon;
    } catch {
      // Fall back quietly to xterm's built-in renderer.
    }

    // Work around an xterm.js 6.0 quirk where `_keyDown` returns before setting
    // `_keyDownHandled = true`, causing synthetic/webview `keypress` events to double-fire.
    let keyDownHandled = false;
    const keySub = term.onKey(({ domEvent }) => {
      if (domEvent.type === "keydown") keyDownHandled = true;
    });

    // Ergonomic copy/paste & reconnect without interfering with Ctrl+C SIGINT.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type === "keypress") return !keyDownHandled;
      if (event.type === "keyup") {
        keyDownHandled = false;
        return true;
      }
      if (event.type !== "keydown") return true;
      keyDownHandled = false;
      const mod = event.metaKey || event.ctrlKey;
      // Copy when text is selected (Cmd+C or Ctrl+Shift+C).
      if (
        (event.metaKey || (event.ctrlKey && event.shiftKey)) &&
        event.key.toLowerCase() === "c" &&
        term.hasSelection()
      ) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      // Let browser paste natively on Cmd+V or Ctrl+Shift+V.
      if (
        (event.metaKey || (event.ctrlKey && event.shiftKey)) &&
        event.key.toLowerCase() === "v"
      ) {
        return false;
      }
      // Pressing Enter after a session ends starts a fresh one.
      if (
        !mod &&
        event.key === "Enter" &&
        (statusRef.current.state === "exited" || statusRef.current.state === "failed")
      ) {
        onReconnectRef.current();
        return false;
      }
      return true;
    });

    const measure = () => {
      if (disposed || container.clientWidth === 0 || container.clientHeight === 0) return;
      try {
        fit.fit();
      } catch {
        // Ignore transient zero-size layout frames.
      }
    };

    measure();
    term.focus();
    onStatusRef.current({ state: "connecting" });

    const ws = new WebSocket(shellSocketUrl(machineId, containerId, term.cols, term.rows));
    ws.binaryType = "arraybuffer";

    let lastCols = term.cols;
    let lastRows = term.rows;
    const sendResize = (cols: number, rows: number) => {
      if (cols === lastCols && rows === lastRows) return;
      lastCols = cols;
      lastRows = rows;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols, rows }));
      }
      if (statusRef.current.state === "connected") {
        onStatusRef.current({ state: "connected", shell: shellName, cols, rows });
      }
    };

    const dataSub = term.onData((text) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(encoder.encode(text));
    });
    const binarySub = term.onBinary((raw) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
      ws.send(bytes);
    });
    const resizeSub = term.onResize(({ cols, rows }) => sendResize(cols, rows));

    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    });
    observer.observe(container);

    // Re-measure once the monospace webfont finishes loading so cells align crisply.
    void document.fonts?.ready.then(() => {
      if (!disposed) measure();
    });

    ws.onmessage = (event) => {
      if (disposed) return;
      if (typeof event.data === "string") {
        let parsed: ShellServerEvent;
        try {
          parsed = JSON.parse(event.data) as ShellServerEvent;
        } catch {
          return;
        }
        if (parsed.type === "ready") {
          shellName = parsed.shell;
          onStatusRef.current({
            state: "connected",
            shell: shellName,
            cols: term.cols,
            rows: term.rows,
          });
          measure();
          if (term.cols !== lastCols || term.rows !== lastRows) {
            sendResize(term.cols, term.rows);
          }
          term.focus();
        } else if (parsed.type === "exit") {
          settledEnd = true;
          onStatusRef.current({ state: "exited", code: parsed.code });
        } else if (parsed.type === "error") {
          settledEnd = true;
          onStatusRef.current({ state: "failed", message: parsed.message });
        }
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(event.data));
      }
    };

    ws.onerror = () => {
      if (disposed || settledEnd) return;
      settledEnd = true;
      onStatusRef.current({ state: "failed", message: "Could not connect to the container shell" });
    };

    ws.onclose = () => {
      if (disposed || settledEnd) return;
      settledEnd = true;
      onStatusRef.current(
        statusRef.current.state === "connecting"
          ? { state: "failed", message: "Shell connection closed before it started" }
          : { state: "exited", code: null },
      );
    };

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      observer.disconnect();
      keySub.dispose();
      dataSub.dispose();
      binarySub.dispose();
      resizeSub.dispose();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000);
      }
      webgl?.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [machineId, containerId, attempt]);

  const ended = status.state === "exited" || status.state === "failed";

  return (
    <div className="shell-host flex min-h-0 flex-1 flex-col">
      <div
        ref={hostRef}
        className="shell-term min-h-0 flex-1"
        role="application"
        aria-label="Container terminal"
      />
      {ended && (
        <div className="shell-bar flex items-center justify-between gap-3 border-t border-line px-5 py-2.5">
          <span className="truncate text-[12px] text-ink-2">
            {status.state === "failed"
              ? status.message
              : status.code !== null
                ? `Shell exited with code ${status.code}`
                : "Shell session ended"}
          </span>
          <button type="button" className="btn h-7 px-2.5 text-[12px]" onClick={onReconnect}>
            <RotateCw {...ICON} />
            Reconnect
          </button>
        </div>
      )}
    </div>
  );
}
