import { useSyncExternalStore } from "react";
import type {
  ComposeAction,
  ComposeFileKind,
  ComposeRun,
  ContainerAction,
  ContainerInfo,
  DashState,
  MachineState,
  StackDetail,
  StackEnvResponse,
  StreamEvent,
} from "../shared/types";
import { withHistory, withSample } from "./lib/history";
import { resolveView } from "./lib/machines";

export type Connection = "connecting" | "live" | "lost";
export type Theme = "dark" | "light";

export interface Toast {
  id: number;
  tone: "good" | "bad";
  text: string;
}

export type SheetTab = "logs" | "shell";

export interface OpenStackState {
  machineId: string;
  /** Null when creating a brand-new stack. */
  stackName: string | null;
  creating: boolean;
  initialEdit: boolean;
}

export interface Store {
  dash: DashState | null;
  connection: Connection;
  /** The machine on screen, or ALL_MACHINES. */
  machineId: string | null;
  /** Width of the chart window in milliseconds. */
  range: number;
  theme: Theme;
  /** Container id to the action in flight on it. */
  pending: Record<string, ContainerAction>;
  toasts: Toast[];
  /** The container whose sheet is open, as "machine/container". */
  open: string | null;
  /** Initial tab when the container sheet opens. */
  openTab: SheetTab;
  /** The Compose stack whose sheet is open (or being created). */
  openStack: OpenStackState | null;
}

const listeners = new Set<() => void>();

function saved(key: string): string | null {
  try {
    return localStorage.getItem(`moorse:${key}`);
  } catch {
    return null;
  }
}

function save(key: string, value: string): void {
  try {
    localStorage.setItem(`moorse:${key}`, value);
  } catch {
    // Private browsing; the choice just will not survive a reload.
  }
}

let store: Store = {
  dash: null,
  connection: "connecting",
  machineId: saved("machine"),
  range: Number(saved("range")) || 900_000,
  theme: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  pending: {},
  toasts: [],
  open: null,
  openTab: "logs",
  openStack: null,
};

function set(patch: Partial<Store>): void {
  store = { ...store, ...patch };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStore<T>(select: (store: Store) => T): T {
  return useSyncExternalStore(subscribe, () => select(store));
}

function patchMachine(
  id: string,
  change: (machine: MachineState, dash: DashState) => MachineState,
) {
  const { dash } = store;
  if (!dash) return;
  set({
    dash: { ...dash, machines: dash.machines.map((m) => (m.id === id ? change(m, dash) : m)) },
  });
}

function apply(event: StreamEvent): void {
  switch (event.type) {
    case "init": {
      const ids = event.state.machines.map((m) => m.id);
      set({ dash: event.state, machineId: resolveView(ids, store.machineId) });
      break;
    }
    case "sys":
      patchMachine(event.id, (machine, dash) => {
        const cap = Math.ceil(dash.window / dash.interval);
        const { sample } = event;
        const history = withSample(machine.history, sample, cap);
        const name =
          machine.name === machine.id && event.info?.hostname ? event.info.hostname : machine.name;
        return {
          ...machine,
          name,
          info: event.info ?? machine.info,
          sample,
          fs: event.fs,
          history,
        };
      });
      break;
    case "ctr":
      patchMachine(event.id, (machine) => {
        // Updates carry the latest reading only; the history is kept here.
        const containers = withHistory(machine.containers, event.containers);
        return { ...machine, docker: event.docker, containers };
      });
      break;
    case "stacks":
      patchMachine(event.id, (machine) => ({
        ...machine,
        stacks: event.stacks,
        canCreateStack: event.canCreateStack,
      }));
      break;
    case "status":
      patchMachine(event.id, (machine) => ({
        ...machine,
        online: event.online,
        error: event.error,
      }));
      break;
    case "svc": {
      const { dash } = store;
      if (!dash) return;
      set({
        dash: {
          ...dash,
          services: dash.services.map((s) => (s.id === event.service.id ? event.service : s)),
        },
      });
      break;
    }
  }
}

let source: EventSource | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;

/** Opens the live stream. The browser reconnects by itself; this covers the cases where it gives up. */
export function connect(): () => void {
  const open = () => {
    source?.close();
    source = new EventSource("/api/stream");
    source.onopen = () => set({ connection: "live" });
    source.onmessage = (message) => {
      try {
        apply(JSON.parse(message.data) as StreamEvent);
      } catch (error) {
        console.error("Bad stream event", error);
      }
    };
    source.onerror = () => {
      set({ connection: store.dash ? "lost" : "connecting" });
      if (source?.readyState === EventSource.CLOSED) {
        clearTimeout(retry);
        retry = setTimeout(open, 2000);
      }
    };
  };
  open();
  return () => {
    clearTimeout(retry);
    source?.close();
    source = null;
  };
}

export function selectMachine(id: string): void {
  save("machine", id);
  set({ machineId: id });
}

export function setRange(range: number): void {
  save("range", String(range));
  set({ range });
}

export function toggleTheme(): void {
  const theme: Theme = store.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", theme === "dark" ? "#0b0c0f" : "#f1f2f5");
  save("theme", theme);
  set({ theme });
}

export function openContainer(
  machineId: string,
  containerId: string,
  tab: SheetTab = "logs",
): void {
  set({ open: `${machineId}/${containerId}`, openTab: tab, openStack: null });
}

export function closeContainer(): void {
  set({ open: null, openTab: "logs" });
}

export function openStack(machineId: string, stackName: string, initialEdit = false): void {
  set({
    open: null,
    openTab: "logs",
    openStack: { machineId, stackName, creating: false, initialEdit },
  });
}

export function openNewStack(machineId: string): void {
  set({
    open: null,
    openTab: "logs",
    openStack: { machineId, stackName: null, creating: true, initialEdit: true },
  });
}

export function closeStack(): void {
  set({ openStack: null });
}

let toastId = 0;

export function toast(text: string, tone: Toast["tone"] = "good"): void {
  const id = ++toastId;
  set({ toasts: [...store.toasts.slice(-2), { id, tone, text }] });
  setTimeout(
    () => set({ toasts: store.toasts.filter((t) => t.id !== id) }),
    tone === "bad" ? 6000 : 3200,
  );
}

const DONE: Record<ContainerAction, string> = {
  start: "Started",
  stop: "Stopped",
  restart: "Restarted",
  pause: "Paused",
  unpause: "Resumed",
};

export async function act(
  machineId: string,
  container: Pick<ContainerInfo, "id" | "label">,
  action: ContainerAction,
): Promise<void> {
  if (store.pending[container.id]) return;
  set({ pending: { ...store.pending, [container.id]: action } });
  try {
    const response = await fetch(
      `/api/machines/${encodeURIComponent(machineId)}/containers/${encodeURIComponent(container.id)}/${action}`,
      { method: "POST", headers: { "x-moorse": "1" } },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `The server answered ${response.status}`);
    }
    toast(`${DONE[action]} ${container.label}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Request failed";
    toast(`Could not ${action} ${container.label}: ${reason}`, "bad");
  } finally {
    const { [container.id]: _, ...pending } = store.pending;
    set({ pending });
  }
}

async function readApiError(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `The server answered ${response.status}`;
}

export async function fetchStackDetail(machineId: string, stackName: string): Promise<StackDetail> {
  const response = await fetch(
    `/api/machines/${encodeURIComponent(machineId)}/stacks/${encodeURIComponent(stackName)}`,
  );
  if (!response.ok) throw new Error(await readApiError(response));
  return (await response.json()) as StackDetail;
}

export async function fetchStackEnv(
  machineId: string,
  stackName: string,
): Promise<StackEnvResponse> {
  const response = await fetch(
    `/api/machines/${encodeURIComponent(machineId)}/stacks/${encodeURIComponent(stackName)}/env`,
  );
  if (!response.ok) throw new Error(await readApiError(response));
  return (await response.json()) as StackEnvResponse;
}

export async function saveStackFile(
  machineId: string,
  stackName: string,
  kind: ComposeFileKind,
  content: string,
): Promise<StackDetail> {
  const response = await fetch(
    `/api/machines/${encodeURIComponent(machineId)}/stacks/${encodeURIComponent(stackName)}/files/${kind}`,
    {
      method: "PUT",
      headers: { "x-moorse": "1", "content-type": "application/json" },
      body: JSON.stringify({ content }),
    },
  );
  if (!response.ok) throw new Error(await readApiError(response));
  return (await response.json()) as StackDetail;
}

export async function createStack(
  machineId: string,
  name: string,
  compose: string,
  env: string,
): Promise<StackDetail> {
  const response = await fetch(`/api/machines/${encodeURIComponent(machineId)}/stacks`, {
    method: "POST",
    headers: { "x-moorse": "1", "content-type": "application/json" },
    body: JSON.stringify({ name, compose, env }),
  });
  if (!response.ok) throw new Error(await readApiError(response));
  return (await response.json()) as StackDetail;
}

const COMPOSE_DONE: Record<ComposeAction, string> = {
  deploy: "Deployed",
  update: "Updated",
  stop: "Stopped",
  down: "Took down",
};

export async function runStackAction(
  machineId: string,
  stackName: string,
  action: ComposeAction,
): Promise<ComposeRun> {
  const response = await fetch(
    `/api/machines/${encodeURIComponent(machineId)}/stacks/${encodeURIComponent(stackName)}/${action}`,
    { method: "POST", headers: { "x-moorse": "1" } },
  );
  if (!response.ok) {
    const reason = await readApiError(response);
    toast(`Could not ${action} ${stackName}: ${reason}`, "bad");
    throw new Error(reason);
  }
  const { ok, run } = (await response.json()) as { ok: boolean; run: ComposeRun };
  if (ok) toast(`${COMPOSE_DONE[action]} ${stackName}`);
  else toast(`${stackName}: ${action} failed (exit ${run.exitCode ?? "?"})`, "bad");
  return run;
}
