import clsx from "clsx";
import {
  ArrowDown,
  ArrowUpCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ContainerInfo,
  ContainerUpdatePhase,
  ContainerUpdateResult,
  LogLine,
  MachineState,
} from "../shared/types";
import type { ShellStatus } from "./ContainerShell";
import { MirrorChart } from "./charts/MirrorChart";
import { TimeChart } from "./charts/TimeChart";
import { Avatar } from "./components/Avatar";
import { Glyph } from "./components/Glyph";
import { Segmented } from "./components/Segmented";
import { bytes, clock, duration, percent, rate, shortDuration } from "./lib/format";
import { useNow } from "./lib/hooks";
import { niceByteCeiling, summarize } from "./lib/series";
import {
  containerLink,
  containerStatus,
  hasUpdate,
  portUrl,
  shortDigest,
  updatePhaseLabel,
} from "./lib/status";
import {
  act,
  checkUpdates,
  closeContainer,
  openStack,
  type SheetTab,
  updateContainer,
  useStore,
} from "./store";

const ContainerShell = lazy(() => import("./ContainerShell"));

const ICON = { size: 16, strokeWidth: 1.5, "aria-hidden": true } as const;
const MAX_LINES = 2000;

/** The detail view for one container: actions, recent usage, facts, live logs and shell. */
export function ContainerSheet() {
  const open = useStore((s) => s.open);
  const openTab = useStore((s) => s.openTab);
  const dash = useStore((s) => s.dash);
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  // Keeps the last container on screen while the sheet slides shut.
  const last = useRef<{ machine: MachineState; container: ContainerInfo } | null>(null);

  const [machineId, containerId] = open ? open.split("/") : [null, null];
  const machine = dash?.machines.find((m) => m.id === machineId);
  const container = machine?.containers.find((c) => c.id === containerId);
  if (machine && container) last.current = { machine, container };
  const present = Boolean(machine && container);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (present && !element.open) element.showModal();
    if (!present && element.open) element.close();
    // The container went away while its sheet was open.
    if (!present && open) closeContainer();
  }, [present, open]);

  // Reset sheet expansion whenever a different container opens or the sheet closes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: open identifies the container session
  useEffect(() => {
    setExpanded(false);
  }, [open]);

  const shown = last.current;

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape already closes a modal dialog; the click is for the backdrop
    <dialog
      ref={dialog}
      className="sheet"
      data-expanded={expanded || undefined}
      aria-label={shown ? `${shown.container.label} details` : "Container details"}
      onCancel={(event) => {
        // Let Escape go to vim/htop/less when focus is inside the live terminal.
        if (document.activeElement?.closest(".shell-term")) {
          event.preventDefault();
        }
      }}
      onClose={closeContainer}
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current.close();
      }}
    >
      {shown && dash && (
        <Details
          key={`${shown.machine.id}/${shown.container.id}`}
          machine={shown.machine}
          container={shown.container}
          canAct={dash.canAct}
          portLinks={dash.portLinks}
          step={Math.max(dash.interval * 2, 4000)}
          live={present}
          initialTab={dash.canAct ? openTab : "logs"}
          expanded={expanded}
          onToggleExpand={() => setExpanded((current) => !current)}
          onClose={() => dialog.current?.close()}
        />
      )}
    </dialog>
  );
}

interface DetailsProps {
  machine: MachineState;
  container: ContainerInfo;
  canAct: boolean;
  portLinks: boolean;
  /** Milliseconds between container readings. */
  step: number;
  live: boolean;
  initialTab: SheetTab;
  expanded: boolean;
  onToggleExpand: () => void;
  onClose: () => void;
}

function Details({
  machine,
  container: c,
  canAct,
  portLinks,
  step,
  live,
  initialTab,
  expanded,
  onToggleExpand,
  onClose,
}: DetailsProps) {
  const now = useNow(30_000);
  const busy = useStore((s) => s.pending[c.id] !== undefined);
  const updatingPhase = machine.updates.updating[c.id];
  const isUpdating = updatingPhase !== undefined;
  const lastUpdate = useStore((s) => s.updateResults[c.id]);
  const status = containerStatus(c);
  const up = c.state === "running" || c.state === "restarting" || c.state === "paused";
  const running = c.state === "running";
  const link = containerLink(c, machine, portLinks);
  const end = machine.sample?.t ?? now;
  const [tab, setTab] = useState<SheetTab>(initialTab);
  const [shellOpened, setShellOpened] = useState(initialTab === "shell");
  const [shellAttempt, setShellAttempt] = useState(0);
  const [shellStatus, setShellStatus] = useState<ShellStatus>({ state: "connecting" });
  const editableStack =
    c.project !== null && machine.stacks.some((s) => s.name === c.project && s.editable && !s.self);

  // If the viewer loses permission (config reload), fall back to logs.
  const activeTab: SheetTab = canAct ? tab : "logs";

  // Reset the mounted shell whenever the container stops or restarts.
  const shellSessionKey = `${c.id}:${c.startedAt}:${running}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset shell state per container run
  useEffect(() => {
    setShellStatus({ state: "connecting" });
    setShellAttempt(0);
  }, [shellSessionKey]);

  const selectTab = (next: SheetTab) => {
    setTab(next);
    if (next === "shell") setShellOpened(true);
  };

  const since =
    up && c.startedAt
      ? `up ${duration(now - c.startedAt)}`
      : c.finishedAt
        ? `${duration(now - c.finishedAt)} ago`
        : null;

  const facts = containerFacts(c, up && hasNetwork(c));

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 px-5 pt-5">
        <Avatar name={c.label} icon={c.icon} size={40} dim={!up} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[18px] leading-6 font-medium">{c.label}</h2>
          <div className="flex items-center gap-1.5 text-[13px] text-ink-2">
            <Glyph
              shape={busy || isUpdating ? "busy" : status.shape}
              tone={isUpdating ? "update" : status.tone}
            />
            {isUpdating ? updatePhaseLabel(updatingPhase) : status.label}
            {since && !isUpdating && <span className="text-ink-3">· {since}</span>}
            <span className="text-ink-3">· {machine.name}</span>
          </div>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label="Close"
          data-tip="Close"
          onClick={onClose}
        >
          <X {...ICON} />
        </button>
      </header>

      {!expanded && (
        <>
          {(isUpdating || hasUpdate(c) || lastUpdate) && (
            <UpdateBanner
              machineId={machine.id}
              container={c}
              canAct={canAct}
              busy={busy}
              updatingPhase={updatingPhase}
              lastUpdate={lastUpdate}
              viaCompose={editableStack}
              now={now}
            />
          )}

          <div className="flex flex-wrap gap-2 px-5 pt-4">
            {link && (
              <a className="btn btn-primary" href={link} target="_blank" rel="noreferrer">
                Open
                <ArrowUpRight {...ICON} />
              </a>
            )}
            {canAct && up && (
              <button
                type="button"
                className="btn"
                disabled={busy || isUpdating}
                onClick={() => act(machine.id, c, "restart")}
              >
                <RotateCw {...ICON} />
                Restart
              </button>
            )}
            {canAct && up && !c.self && (
              <button
                type="button"
                className="btn"
                disabled={busy || isUpdating}
                onClick={() => act(machine.id, c, "stop")}
              >
                <Square {...ICON} />
                Stop
              </button>
            )}
            {canAct && c.state === "running" && !c.self && (
              <button
                type="button"
                className="btn"
                disabled={busy || isUpdating}
                onClick={() => act(machine.id, c, "pause")}
              >
                <Pause {...ICON} />
                Pause
              </button>
            )}
            {canAct && c.state === "paused" && (
              <button
                type="button"
                className="btn"
                disabled={busy || isUpdating}
                onClick={() => act(machine.id, c, "unpause")}
              >
                <Play {...ICON} />
                Resume
              </button>
            )}
            {canAct && !up && (
              <button
                type="button"
                className="btn"
                disabled={busy || isUpdating}
                onClick={() => act(machine.id, c, "start")}
              >
                <Play {...ICON} />
                Start
              </button>
            )}
            {c.self && <span className="meta self-center">This container runs the dashboard</span>}
          </div>

          {up && <UsageCards container={c} end={end} step={step} />}

          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-5 pt-4 text-[13px] leading-5">
            {facts.map(([name, value]) => {
              const stackMatch = name === "Project" && machine.stacks.some((s) => s.name === value);
              const isImage = name === "Image";
              return (
                <div key={name} className="contents">
                  <dt className="text-ink-3">{name}</dt>
                  <dd className="min-w-0 font-mono text-[12px] text-ink-2">
                    {stackMatch ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-md bg-raised px-1.5 text-ink-2 transition-colors hover:bg-raised-2 hover:text-ink"
                        data-tip="Open Compose stack"
                        onClick={() => openStack(machine.id, value)}
                      >
                        {value}
                        <ArrowUpRight size={12} strokeWidth={1.6} aria-hidden="true" />
                      </button>
                    ) : isImage ? (
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 truncate">{value}</span>
                        <ImageUpdateTag
                          container={c}
                          machineId={machine.id}
                          canCheck={canAct && machine.updates.enabled && !isUpdating}
                          checkingAll={machine.updates.checking}
                          now={now}
                        />
                      </div>
                    ) : (
                      <span className="block truncate">{value}</span>
                    )}
                  </dd>
                </div>
              );
            })}
            {c.ports.length > 0 && (
              <div className="contents">
                <dt className="text-ink-3">Ports</dt>
                <dd className="flex flex-wrap gap-1.5">
                  {c.ports.map((port) => {
                    const text = `${port.host}:${port.container}${port.proto === "udp" ? "/udp" : ""}`;
                    const className =
                      "rounded-md bg-raised px-1.5 font-mono text-[12px] leading-5 text-ink-2";
                    return port.proto === "tcp" && portLinks && up ? (
                      <a
                        key={text}
                        className={`${className} transition-colors hover:bg-raised-2 hover:text-ink`}
                        href={portUrl(port.host, machine)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {text}
                      </a>
                    ) : (
                      <span key={text} className={className}>
                        {text}
                      </span>
                    );
                  })}
                </dd>
              </div>
            )}
          </dl>
        </>
      )}

      <ConsoleSection
        machine={machine}
        container={c}
        canAct={canAct}
        live={live}
        up={up}
        running={running}
        busy={busy}
        tab={activeTab}
        onTab={selectTab}
        shellOpened={shellOpened}
        shellSessionKey={shellSessionKey}
        shellAttempt={shellAttempt}
        shellStatus={shellStatus}
        onShellStatus={setShellStatus}
        onReconnect={() => {
          setShellStatus({ state: "connecting" });
          setShellAttempt((n) => n + 1);
        }}
        expanded={expanded}
        onToggleExpand={onToggleExpand}
      />
    </div>
  );
}

/** Whether there is any network traffic to draw: a history, or at least a reading now. */
export function hasNetwork(c: ContainerInfo): boolean {
  return c.netRxHistory.length > 0 || (c.netRx !== null && c.netTx !== null);
}

/** The facts under the charts. The network rates are left out when a card shows them. */
export function containerFacts(c: ContainerInfo, networkCard: boolean): [string, string][] {
  const facts: [string, string][] = [
    ["Image", c.image],
    ["Name", c.name],
    ["ID", c.id.slice(0, 12)],
  ];
  if (c.project) facts.push(["Project", c.project]);
  facts.push(["Created", new Date(c.createdAt).toLocaleString()]);
  if (c.restarts > 0) facts.push(["Restarts", String(c.restarts)]);
  if (c.memLimit) facts.push(["Memory limit", bytes(c.memLimit)]);
  if (c.netRx !== null && c.netTx !== null && !networkCard) {
    facts.push(["Network", networkRates(c.netRx, c.netTx)]);
  }
  return facts;
}

function networkRates(rx: number, tx: number): string {
  return `${rate(rx)} down · ${rate(tx)} up`;
}

interface UpdateBannerProps {
  machineId: string;
  container: ContainerInfo;
  canAct: boolean;
  busy: boolean;
  updatingPhase: ContainerUpdatePhase | undefined;
  lastUpdate: ContainerUpdateResult | undefined;
  viaCompose: boolean;
  now: number;
}

/** Contextual banner inside the container sheet for available, active, or recently completed updates. */
export function UpdateBanner({
  machineId,
  container: c,
  canAct,
  busy,
  updatingPhase,
  lastUpdate,
  viaCompose,
  now,
}: UpdateBannerProps) {
  const [showOutput, setShowOutput] = useState(false);
  const isUpdating = updatingPhase !== undefined;
  const available = hasUpdate(c);
  const local = shortDigest(c.update?.localDigest);
  const remote = shortDigest(c.update?.remoteDigest);
  const checkedAgo = c.update?.checkedAt
    ? shortDuration(Math.max(0, now - c.update.checkedAt))
    : null;

  if (isUpdating) {
    return (
      <div className="mx-5 mt-4 flex items-center gap-2.5 px-3.5 py-2.5 update-banner">
        <Glyph shape="busy" tone="update" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-update">{updatePhaseLabel(updatingPhase)}</p>
          <p className="meta truncate">{c.image}</p>
        </div>
      </div>
    );
  }

  if (available) {
    const digestText = local && remote && local !== remote ? `${local} → ${remote}` : null;
    const subtitle = [
      digestText,
      viaCompose ? "via Compose" : "pull & recreate",
      checkedAgo && `checked ${checkedAgo} ago`,
    ]
      .filter(Boolean)
      .join(" · ");

    return (
      <div className="mx-5 mt-4 flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 update-banner">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <ArrowUpCircle
            size={16}
            strokeWidth={1.7}
            aria-hidden="true"
            className="mt-0.5 flex-none text-update"
          />
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-5 font-medium text-ink">Update available</p>
            <p className="meta truncate">{subtitle}</p>
          </div>
        </div>
        {c.self ? (
          <span className="meta flex-none">Runs this dashboard</span>
        ) : (
          canAct && (
            <button
              type="button"
              className="btn btn-update h-8 gap-1.5 rounded-lg px-3 text-[12px]"
              disabled={busy}
              onClick={() => void updateContainer(machineId, c)}
            >
              <ArrowUpCircle size={14} strokeWidth={1.7} aria-hidden="true" />
              Update
            </button>
          )
        )}
      </div>
    );
  }

  if (!lastUpdate) return null;

  return (
    <div className="mx-5 mt-4 rounded-xl bg-raised px-3.5 py-2.5 ring-1 ring-inset ring-line">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[13px] text-ink-2">
          <Check size={15} strokeWidth={2} aria-hidden="true" className="flex-none text-good" />
          <span className="truncate font-medium text-ink">{lastUpdate.message}</span>
        </div>
        {lastUpdate.lines.length > 0 && (
          <button
            type="button"
            className="meta flex flex-none items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-raised-2 hover:text-ink"
            onClick={() => setShowOutput((v) => !v)}
          >
            {showOutput ? "Hide output" : "Output"}
            {showOutput ? (
              <ChevronUp size={13} strokeWidth={1.6} aria-hidden="true" />
            ) : (
              <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
            )}
          </button>
        )}
      </div>
      {showOutput && lastUpdate.lines.length > 0 && (
        <pre className="mt-2 max-h-36 overflow-y-auto rounded-lg bg-page/60 p-2 font-mono text-[11px] leading-4 text-ink-2">
          {lastUpdate.lines.join("\n")}
        </pre>
      )}
    </div>
  );
}

interface ImageUpdateTagProps {
  container: ContainerInfo;
  machineId: string;
  canCheck: boolean;
  checkingAll: boolean;
  now: number;
}

/** Inline image update status pill and on-demand check button beside the Image fact row. */
export function ImageUpdateTag({
  container: c,
  machineId,
  canCheck,
  checkingAll,
  now,
}: ImageUpdateTagProps) {
  const info = c.update;
  const checking = info?.status === "checking" || checkingAll;
  const checkedAgo = info?.checkedAt ? shortDuration(Math.max(0, now - info.checkedAt)) : null;
  const local = shortDigest(info?.localDigest);

  let label: string | null = null;
  let tone = "text-ink-3";
  let tip: string | undefined;

  if (info?.status === "checking") {
    label = "Checking…";
    tone = "text-update";
  } else if (info?.status === "available") {
    label = "Update";
    tone = "text-update";
    tip = checkedAgo
      ? `Newer image available · checked ${checkedAgo} ago`
      : "Newer image available";
  } else if (info?.status === "up-to-date") {
    label = "Up to date";
    tone = "text-good";
    tip = [local && `Digest ${local}`, checkedAgo && `checked ${checkedAgo} ago`]
      .filter(Boolean)
      .join(" · ");
  } else if (info?.status === "pinned") {
    label = "Pinned";
    tip = "Image is pinned to a fixed digest";
  } else if (info?.status === "local") {
    label = "Local";
    tip = "Built locally (no registry digest)";
  } else if (info?.status === "error") {
    label = "Check failed";
    tone = "text-warn";
    tip = info.error ?? "Could not check registry";
  }

  return (
    <span className="flex flex-none items-center gap-1 font-sans text-[11px]">
      {label && (
        <span
          className={`rounded-md bg-raised px-1.5 py-0.5 leading-4 font-medium ${tone}`}
          data-tip={tip}
        >
          {label}
        </span>
      )}
      {canCheck && (
        <button
          type="button"
          className="inline-grid h-5 w-5 place-items-center rounded-md text-ink-3 transition-colors hover:bg-raised-2 hover:text-ink disabled:opacity-40"
          disabled={checking}
          aria-label={`Check ${c.label} for updates`}
          data-tip={checking ? "Checking…" : "Check for update"}
          onClick={() => void checkUpdates(machineId, c.id)}
        >
          <RefreshCw
            size={11}
            strokeWidth={1.8}
            aria-hidden="true"
            className={checking ? "spin text-update" : undefined}
          />
        </button>
      )}
    </span>
  );
}

interface UsageCardsProps {
  container: ContainerInfo;
  /** Time of the latest reading. */
  end: number;
  /** Milliseconds between container readings. */
  step: number;
}

/** Recent usage of a running container: CPU and memory, and network when it has any. */
export function UsageCards({ container: c, end, step }: UsageCardsProps) {
  return (
    <div className="grid grid-cols-2 gap-2 px-5 pt-4">
      <Usage
        title="CPU"
        value={c.cpu === null ? "–" : percent(c.cpu)}
        values={c.cpuHistory}
        end={end}
        step={step}
        max={Math.max(10, Math.ceil((Math.max(...c.cpuHistory, 0) * 1.2) / 10) * 10)}
        format={percent}
      />
      <Usage
        title="Memory"
        value={c.mem === null ? "–" : bytes(c.mem)}
        values={c.memHistory}
        end={end}
        step={step}
        max={niceByteCeiling(Math.max(...c.memHistory, 0) * 1.25, 16 * 1024 * 1024)}
        format={bytes}
      />
      {hasNetwork(c) && <NetworkUsage container={c} end={end} step={step} />}
    </div>
  );
}

interface UsageProps {
  title: string;
  value: string;
  values: number[];
  end: number;
  step: number;
  max: number;
  format: (value: number) => string;
}

function Usage({ title, value, values, end, step, max, format }: UsageProps) {
  const { t, from } = useAxis(values, end, step);
  return (
    <Card title={title} value={value}>
      <TimeChart
        t={t}
        v={values}
        from={from}
        to={end}
        max={max}
        ticks={[max]}
        format={format}
        inset={12}
        summary={`${title} over the last ${Math.round((149 * step) / 60_000)} minutes, now ${value}`}
      />
    </Card>
  );
}

/** Download above the baseline and upload below, as on the machine's Network tile. */
function NetworkUsage({ container: c, end, step }: UsageCardsProps) {
  const { t, from } = useAxis(c.netRxHistory, end, step);
  const down = c.netRx === null ? null : rate(c.netRx);
  const up = c.netTx === null ? null : rate(c.netTx);
  const peakDown = rate(summarize(c.netRxHistory, 0).max);
  const peakUp = rate(summarize(c.netTxHistory, 0).max);
  return (
    <Card
      title="Network"
      value={c.netRx !== null && c.netTx !== null ? networkRates(c.netRx, c.netTx) : "–"}
      wide
    >
      <MirrorChart
        t={t}
        above={c.netRxHistory}
        below={c.netTxHistory}
        labels={["down", "up"]}
        from={from}
        to={end}
        inset={12}
        summary={`Network over the last ${Math.round((149 * step) / 60_000)} minutes: down ${down ?? "unknown"} now, peak ${peakDown}; up ${up ?? "unknown"} now, peak ${peakUp}`}
      />
    </Card>
  );
}

/** Container readings arrive without timestamps; they are evenly spaced, so rebuild the axis. */
function useAxis(values: number[], end: number, step: number): { t: number[]; from: number } {
  const t = useMemo(
    () => values.map((_, index) => end - (values.length - 1 - index) * step),
    [values, end, step],
  );
  return { t, from: end - 149 * step };
}

interface CardProps {
  title: string;
  value: string;
  /** Spans both columns of the grid. */
  wide?: boolean;
  children: React.ReactNode;
}

function Card({ title, value, wide = false, children }: CardProps) {
  return (
    <div
      className={clsx(
        "flex h-28 flex-col overflow-hidden rounded-xl bg-raised",
        wide && "col-span-2",
      )}
      style={{ "--ring": "var(--raised)" } as React.CSSProperties}
    >
      <div className="flex items-baseline justify-between px-3 pt-2.5">
        <span className="text-[12px] leading-4 text-ink-3">{title}</span>
        <span className="num text-[14px] leading-5 font-medium">{value}</span>
      </div>
      <div className="mt-1 flex min-h-0 flex-1 text-ink-2">{children}</div>
    </div>
  );
}

type LogState = "loading" | "live" | "ended" | "failed";

interface ConsoleSectionProps {
  machine: MachineState;
  container: ContainerInfo;
  canAct: boolean;
  live: boolean;
  up: boolean;
  running: boolean;
  busy: boolean;
  tab: SheetTab;
  onTab: (tab: SheetTab) => void;
  shellOpened: boolean;
  shellSessionKey: string;
  shellAttempt: number;
  shellStatus: ShellStatus;
  onShellStatus: (status: ShellStatus) => void;
  onReconnect: () => void;
  expanded: boolean;
  onToggleExpand: () => void;
}

/** Bottom pane of the container sheet: switches between live Logs and an interactive Shell. */
function ConsoleSection({
  machine,
  container: c,
  canAct,
  live,
  up,
  running,
  busy,
  tab,
  onTab,
  shellOpened,
  shellSessionKey,
  shellAttempt,
  shellStatus,
  onShellStatus,
  onReconnect,
  expanded,
  onToggleExpand,
}: ConsoleSectionProps) {
  const [logState, setLogState] = useState<LogState>("loading");

  const showReconnect =
    tab === "shell" &&
    running &&
    (shellStatus.state === "exited" || shellStatus.state === "failed");

  return (
    <section className="relative mt-4 flex min-h-48 flex-1 flex-col border-t border-line">
      <header className="flex items-center justify-between gap-2 px-5 py-2.5">
        {canAct ? (
          <Segmented
            label="Console view"
            value={tab}
            options={[
              { value: "logs", label: "Logs" },
              { value: "shell", label: "Shell" },
            ]}
            onChange={onTab}
          />
        ) : (
          <h3 className="tile-title">Logs</h3>
        )}

        <div className="flex items-center gap-2">
          {tab === "logs" ? (
            <span className="meta flex items-center gap-1.5">
              {logState === "live" && (
                <>
                  <Glyph shape="dot" tone="good" />
                  Following
                </>
              )}
              {logState === "ended" && "Stream ended"}
            </span>
          ) : (
            <ShellStatusBadge running={running} status={shellStatus} />
          )}

          {showReconnect && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Reconnect shell"
              data-tip="Reconnect"
              onClick={onReconnect}
            >
              <RotateCw {...ICON} />
            </button>
          )}

          <button
            type="button"
            className="icon-btn"
            aria-label={expanded ? "Restore size" : "Expand"}
            data-tip={expanded ? "Restore size" : "Expand"}
            onClick={onToggleExpand}
          >
            {expanded ? <Minimize2 {...ICON} /> : <Maximize2 {...ICON} />}
          </button>
        </div>
      </header>

      <div className={clsx("relative flex min-h-0 flex-1 flex-col", tab !== "logs" && "hidden")}>
        <Logs
          // A restart ends the old stream, so key on the start time to pick the new one up.
          key={`${c.id}:${c.startedAt}:${up}`}
          machineId={machine.id}
          containerId={c.id}
          enabled={live}
          onState={setLogState}
        />
      </div>

      {canAct && (
        <div className={clsx("relative flex min-h-0 flex-1 flex-col", tab !== "shell" && "hidden")}>
          {!running ? (
            <ShellUnavailable container={c} machineId={machine.id} busy={busy} />
          ) : (
            shellOpened &&
            live && (
              <Suspense
                fallback={
                  <p className="flex items-center gap-2 px-5 pt-2 text-[13px] text-ink-3">
                    <Glyph shape="busy" />
                    Loading terminal
                  </p>
                }
              >
                <ContainerShell
                  key={shellSessionKey}
                  machineId={machine.id}
                  containerId={c.id}
                  visible={tab === "shell"}
                  attempt={shellAttempt}
                  status={shellStatus}
                  onStatus={onShellStatus}
                  onReconnect={onReconnect}
                />
              </Suspense>
            )
          )}
        </div>
      )}
    </section>
  );
}

/** Status badge shown on the right side of the Shell header. */
export function ShellStatusBadge({ running, status }: { running: boolean; status: ShellStatus }) {
  if (!running) {
    return (
      <span className="meta flex items-center gap-1.5">
        <Glyph shape="dash" tone="idle" />
        Not running
      </span>
    );
  }
  switch (status.state) {
    case "connecting":
      return (
        <span className="meta flex items-center gap-1.5">
          <Glyph shape="busy" />
          Connecting
        </span>
      );
    case "connected":
      return (
        <span
          className="meta flex items-center gap-1.5"
          data-tip={`${status.shell} · ${status.cols}×${status.rows}`}
        >
          <Glyph shape="dot" tone="good" />
          Connected
        </span>
      );
    case "exited":
      return (
        <span className="meta flex items-center gap-1.5">
          <Glyph shape="dash" tone="idle" />
          {status.code !== null && status.code !== 0 ? `Exited (${status.code})` : "Exited"}
        </span>
      );
    case "failed":
      return (
        <span className="meta flex items-center gap-1.5" data-tip={status.message}>
          <Glyph shape="dash" tone="bad" />
          Disconnected
        </span>
      );
  }
}

function ShellUnavailable({
  container: c,
  machineId,
  busy,
}: {
  container: ContainerInfo;
  machineId: string;
  busy: boolean;
}) {
  const paused = c.state === "paused";
  const restarting = c.state === "restarting";
  return (
    <div className="grid min-h-0 flex-1 place-items-center px-6 pb-6 text-center">
      <div className="flex flex-col items-center gap-3">
        <div className="grid h-10 w-10 place-items-center rounded-xl bg-raised text-ink-3">
          <Terminal size={18} strokeWidth={1.5} aria-hidden="true" />
        </div>
        <div>
          <p className="text-[13px] font-medium text-ink-2">
            {paused
              ? "Container is paused"
              : restarting
                ? "Container is restarting"
                : "Container is not running"}
          </p>
          <p className="mt-0.5 text-[12px] text-ink-3">
            {paused
              ? "Resume it to open an interactive shell."
              : restarting
                ? "A shell will be available once it is back up."
                : "Start it to open an interactive shell."}
          </p>
        </div>
        {!restarting && (
          <button
            type="button"
            className="btn h-8 px-3 text-[12px]"
            disabled={busy}
            onClick={() => act(machineId, c, paused ? "unpause" : "start")}
          >
            <Play size={14} strokeWidth={1.5} aria-hidden="true" />
            {paused ? "Resume" : "Start"}
          </button>
        )}
      </div>
    </div>
  );
}

interface LogsProps {
  machineId: string;
  containerId: string;
  enabled: boolean;
  onState: (state: LogState) => void;
}

function Logs({ machineId, containerId, enabled, onState }: LogsProps) {
  const [lines, setLines] = useState<(LogLine & { id: number })[]>([]);
  const [state, setState] = useState<LogState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [pinned, setPinned] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  useEffect(() => {
    onStateRef.current(state);
  }, [state]);

  useEffect(() => {
    if (!enabled) return;
    const source = new EventSource(
      `/api/machines/${encodeURIComponent(machineId)}/containers/${encodeURIComponent(containerId)}/logs?tail=200`,
    );
    source.onopen = () => {
      // A reconnect replays the tail, so start over rather than show it twice.
      setLines([]);
      setState("live");
    };
    source.onmessage = (message) => {
      const batch = (JSON.parse(message.data) as LogLine[]).map((line) => ({
        ...line,
        id: nextId.current++,
      }));
      setLines((current) => current.concat(batch).slice(-MAX_LINES));
    };
    source.addEventListener("end", () => {
      setState("ended");
      source.close();
    });
    source.addEventListener("failed", (event) => {
      try {
        setError((JSON.parse((event as MessageEvent).data) as { error: string }).error);
      } catch {
        setError(null);
      }
      setState("failed");
      source.close();
    });
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setState("failed");
    };
    return () => source.close();
  }, [machineId, containerId, enabled]);

  // Follow the tail unless the reader has scrolled up to look at something.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when lines arrive
  useLayoutEffect(() => {
    const element = box.current;
    if (element && pinned) element.scrollTop = element.scrollHeight;
  }, [lines, pinned]);

  const note =
    state === "loading"
      ? "Loading"
      : state === "failed"
        ? (error ?? "Could not read the logs")
        : lines.length === 0
          ? "No output yet"
          : null;

  return (
    <>
      <div
        ref={box}
        className="logs scroll-y min-h-0 flex-1 pb-4"
        onScroll={(event) => {
          const el = event.currentTarget;
          setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 32);
        }}
      >
        {note ? (
          <p className="px-5 font-sans text-[13px] text-ink-3">{note}</p>
        ) : (
          lines.map((line) => (
            <div key={line.id} className="log-line" data-stream={line.stream}>
              <span className="text-ink-3 select-none">{line.t ? clock(line.t) : ""}</span>
              <span className="text-ink-2">{line.text}</span>
            </div>
          ))
        )}
      </div>
      {!pinned && (
        <button
          type="button"
          className="btn absolute right-5 bottom-4 h-8 shadow-(--shadow-float)"
          onClick={() => setPinned(true)}
        >
          <ArrowDown {...ICON} />
          Latest
        </button>
      )}
    </>
  );
}
