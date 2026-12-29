import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { ShellClientEvent, ShellServerEvent } from "../shared/types";
import type { Hub } from "./hub";
import { errorMessage, log } from "./util";

export interface ShellOptions {
  cols: number;
  rows: number;
  signal: AbortSignal;
}

/** A live interactive terminal attached to a container, local, remote or demo. */
export interface ShellSession {
  /** Short name of the shell or session, shown in the UI tooltip. */
  readonly shell: string;
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(listener: (chunk: Uint8Array) => void): void;
  onExit(listener: (code: number | null, error?: string) => void): void;
}

export interface ShellSocketData {
  machineId: string;
  containerId: string;
  cols: number;
  rows: number;
  viaAgent: boolean;
  hub: Hub;
  session?: ShellSession;
  abort?: AbortController;
  unregister?: () => void;
}

export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;

/** Keeps terminal dimensions inside a sensible range. */
export function clampCols(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 2 ? Math.min(500, n) : DEFAULT_COLS;
}

export function clampRows(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(200, n) : DEFAULT_ROWS;
}

/** Parses a JSON control message from a shell client, returning null on anything unexpected. */
export function parseShellClientEvent(text: string): ShellClientEvent | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.type === "resize") {
      const cols = Math.floor(Number(parsed.cols));
      const rows = Math.floor(Number(parsed.rows));
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 1) return null;
      return { type: "resize", cols: Math.min(500, cols), rows: Math.min(200, rows) };
    }
    return null;
  } catch {
    return null;
  }
}

function sendControl(ws: ServerWebSocket<ShellSocketData>, event: ShellServerEvent): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.sendText(JSON.stringify(event));
  }
}

/**
 * Bridges upgraded shell WebSockets to `Hub.shell()`. Binary frames carry raw
 * PTY bytes in both directions; text frames carry small JSON control events.
 */
export function createShellWebSocketHandler(): WebSocketHandler<ShellSocketData> {
  return {
    sendPings: true,
    idleTimeout: 120,
    maxPayloadLength: 1024 * 1024,

    open(ws) {
      const { machineId, containerId, viaAgent, hub } = ws.data;
      const abort = new AbortController();
      ws.data.abort = abort;
      ws.data.unregister = hub.onClose(() => {
        abort.abort();
        ws.close(1001, "Server reloading");
      });

      void (async () => {
        try {
          const initialCols = ws.data.cols;
          const initialRows = ws.data.rows;
          const session = await hub.shell(machineId, containerId, {
            cols: initialCols,
            rows: initialRows,
            signal: abort.signal,
          });
          if (abort.signal.aborted) {
            session.close();
            return;
          }
          ws.data.session = session;
          // Apply any resize that arrived while the exec session was starting.
          if (ws.data.cols !== initialCols || ws.data.rows !== initialRows) {
            session.resize(ws.data.cols, ws.data.rows);
          }

          sendControl(ws, { type: "ready", shell: session.shell });
          log(
            "info",
            `shell opened ${containerId.slice(0, 12)} on ${machineId}${viaAgent ? " (via agent)" : ""}`,
          );

          session.onData((chunk) => {
            if (ws.readyState === WebSocket.OPEN) ws.sendBinary(chunk);
          });
          session.onExit((code, error) => {
            if (abort.signal.aborted) return;
            if (error) sendControl(ws, { type: "error", message: error });
            else sendControl(ws, { type: "exit", code });
            ws.close(1000);
          });
        } catch (error) {
          if (abort.signal.aborted) return;
          sendControl(ws, { type: "error", message: errorMessage(error) });
          ws.close(1011);
        }
      })();
    },

    message(ws, message) {
      if (typeof message === "string") {
        const event = parseShellClientEvent(message);
        if (!event) return;
        ws.data.cols = event.cols;
        ws.data.rows = event.rows;
        ws.data.session?.resize(event.cols, event.rows);
        return;
      }
      const bytes =
        message instanceof Uint8Array
          ? message
          : new Uint8Array(message as ArrayBufferLike);
      if (bytes.byteLength > 0) ws.data.session?.write(bytes);
    },

    close(ws) {
      ws.data.abort?.abort();
      ws.data.unregister?.();
      ws.data.unregister = undefined;
      ws.data.session?.close();
      ws.data.session = undefined;
    },
  };
}
