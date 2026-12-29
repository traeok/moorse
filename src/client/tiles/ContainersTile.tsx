import {
  ArrowUp,
  ArrowUpCircle,
  ArrowUpRight,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Square,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ContainerInfo,
  ContainerUpdatePhase,
  MachineState,
  StackSummary,
  TileSpec,
} from "../../shared/types";
import { Sparkline } from "../charts/Sparkline";
import { Avatar } from "../components/Avatar";
import { Glyph } from "../components/Glyph";
import { Segmented } from "../components/Segmented";
import { Tile } from "../components/Tile";
import { bytes, percent, shortDuration } from "../lib/format";
import { useNow } from "../lib/hooks";
import { containerLink, containerStatus, hasUpdate, updatePhaseLabel } from "../lib/status";
import { stackStatus } from "../StackSheet";
import {
  act,
  type ContainerFilter,
  checkUpdates,
  openContainer,
  openNewStack,
  openStack,
  runStackAction,
  setContainerFilter,
  updateAllContainers,
  updateContainer,
  useStore,
} from "../store";

type Mode = "containers" | "stacks";
type Sort = "name" | "cpu" | "mem";

const ICON = { size: 16, strokeWidth: 1.5, "aria-hidden": true } as const;

interface ContainersTileProps {
  spec: TileSpec;
  machine: MachineState;
  canAct: boolean;
  portLinks: boolean;
  order: number;
}

const isUp = (c: ContainerInfo) =>
  c.state === "running" || c.state === "restarting" || c.state === "paused";

export function ContainersTile({ spec, machine, canAct, portLinks, order }: ContainersTileProps) {
  const [mode, setMode] = useState<Mode>("containers");
  const filter = useStore((s) => s.containerFilter);
  const updatingAll = useStore((s) => s.updatingAll[machine.id]);
  const [sort, setSort] = useState<Sort>("name");
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const pending = useStore((s) => s.pending);
  const now = useNow();
  const { containers, stacks, canCreateStack, updates } = machine;
  const hasStacksTab = stacks.length > 0 || canCreateStack;
  const activeMode: Mode = hasStacksTab ? mode : "containers";

  // Jump back to Containers when the user clicks the header's Updates pill while viewing Stacks.
  useEffect(() => {
    if (filter === "updates") setMode("containers");
  }, [filter]);

  // "/" jumps to the search box, the way it does in most tools.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      const typing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        document.querySelector("dialog[open]") !== null;
      if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const counts = useMemo(() => {
    const running = containers.filter(isUp).length;
    return {
      all: containers.length,
      running,
      stopped: containers.length - running,
      issues: containers.filter((c) => containerStatus(c).attention).length,
      updates: containers.filter(hasUpdate).length,
    };
  }, [containers]);

  const active: ContainerFilter =
    (filter === "issues" && counts.issues === 0) || (filter === "updates" && counts.updates === 0)
      ? "all"
      : filter;

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = containers.filter((c) => {
      if (active === "running" && !isUp(c)) return false;
      if (active === "stopped" && isUp(c)) return false;
      if (active === "issues" && !containerStatus(c).attention) return false;
      if (active === "updates" && !hasUpdate(c)) return false;
      if (!needle) return true;
      return [c.label, c.name, c.image, c.project ?? ""].some((text) =>
        text.toLowerCase().includes(needle),
      );
    });
    if (sort === "cpu") list.sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1));
    else if (sort === "mem") list.sort((a, b) => (b.mem ?? -1) - (a.mem ?? -1));
    return list;
  }, [containers, active, sort, query]);

  const shownStacks = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return stacks;
    return stacks.filter((s) => {
      if (s.name.toLowerCase().includes(needle)) return true;
      if (s.file?.toLowerCase().includes(needle)) return true;
      return containers.some(
        (c) =>
          c.project === s.name &&
          (c.label.toLowerCase().includes(needle) || c.name.toLowerCase().includes(needle)),
      );
    });
  }, [stacks, containers, query]);

  const filters: {
    value: ContainerFilter;
    label: string;
    count: number;
    tone?: "update" | "warn";
  }[] = [
    { value: "all", label: "All", count: counts.all },
    { value: "running", label: "Running", count: counts.running },
    { value: "stopped", label: "Stopped", count: counts.stopped },
  ];
  if (counts.issues > 0) {
    filters.push({ value: "issues", label: "Issues", count: counts.issues, tone: "warn" });
  }
  if (counts.updates > 0) {
    filters.push({ value: "updates", label: "Updates", count: counts.updates, tone: "update" });
  }

  const checkedAgo = updates.lastCheckedAt
    ? shortDuration(Math.max(0, now - updates.lastCheckedAt))
    : null;
  const checkTip = updates.checking
    ? "Checking for updates…"
    : checkedAgo
      ? `Check for updates · checked ${checkedAgo} ago`
      : "Check for updates";
  const updatableCount = containers.filter((c) => hasUpdate(c) && !c.self).length;
  const anyUpdating = Object.keys(updates.updating).length > 0;

  return (
    <Tile spec={spec} label={activeMode === "stacks" ? "Stacks" : "Containers"} grow order={order}>
      <div className="tile-body !p-0">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pt-4 pb-3">
          {hasStacksTab ? (
            <Segmented
              label="View"
              value={activeMode}
              options={[
                { value: "containers" as const, label: "Containers" },
                { value: "stacks" as const, label: "Stacks", count: stacks.length },
              ]}
              onChange={setMode}
            />
          ) : (
            <h2 className="tile-title mr-1">Containers</h2>
          )}
          {activeMode === "containers" && (
            <Segmented
              label="Show"
              value={active}
              options={filters}
              onChange={setContainerFilter}
            />
          )}
          <div className="flex-1" />
          {activeMode === "containers" ? (
            <>
              <div className="hide-narrow">
                <Segmented
                  label="Sort by"
                  value={sort}
                  options={[
                    { value: "name", label: "Name" },
                    { value: "cpu", label: "CPU" },
                    { value: "mem", label: "Memory" },
                  ]}
                  onChange={setSort}
                />
              </div>
              {canAct && updates.enabled && (
                <button
                  type="button"
                  className="icon-btn"
                  disabled={updates.checking}
                  aria-label="Check for updates"
                  data-tip={checkTip}
                  onClick={() => void checkUpdates(machine.id)}
                >
                  <RefreshCw
                    size={15}
                    strokeWidth={1.6}
                    aria-hidden="true"
                    className={updates.checking ? "spin text-update" : undefined}
                  />
                </button>
              )}
            </>
          ) : (
            canAct &&
            canCreateStack && (
              <button
                type="button"
                className="btn h-7 gap-1.5 rounded-lg px-2.5 text-[12px]"
                onClick={() => openNewStack(machine.id)}
              >
                <Plus size={14} strokeWidth={1.7} aria-hidden="true" />
                New stack
              </button>
            )
          )}
          <label className="relative flex items-center">
            <Search {...ICON} className="pointer-events-none absolute left-2 text-ink-3" />
            <input
              ref={search}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setQuery("");
                  event.currentTarget.blur();
                }
              }}
              placeholder="Search"
              aria-label={activeMode === "stacks" ? "Search stacks" : "Search containers"}
              className="h-7 w-36 rounded-lg bg-raised pr-2 pl-8 text-[13px] text-ink outline-offset-0 placeholder:text-ink-3 [&::-webkit-search-cancel-button]:hidden"
            />
          </label>
        </header>

        {activeMode === "containers" && active === "updates" && shown.length > 0 && (
          <div className="mx-3 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-raised/70 px-3.5 py-2 text-[12px]">
            <div className="flex min-w-0 items-center gap-2 text-ink-2">
              <ArrowUpCircle
                size={15}
                strokeWidth={1.7}
                aria-hidden="true"
                className="flex-none text-update"
              />
              <span className="truncate">
                {counts.updates === 1
                  ? "1 container has a newer image"
                  : `${counts.updates} containers have newer images`}
              </span>
              {checkedAgo && (
                <span className="meta hidden sm:inline">· checked {checkedAgo} ago</span>
              )}
            </div>
            {canAct && updatableCount > 0 && (
              <button
                type="button"
                className="btn btn-update h-7 gap-1.5 rounded-lg px-2.5 text-[12px]"
                disabled={Boolean(updatingAll) || anyUpdating}
                onClick={() => void updateAllContainers(machine.id)}
              >
                {updatingAll ? (
                  <>
                    <Glyph shape="busy" tone="update" />
                    Updating {updatingAll.current} of {updatingAll.total}
                  </>
                ) : (
                  <>
                    <ArrowUpCircle size={14} strokeWidth={1.7} aria-hidden="true" />
                    {updatableCount === 1 ? "Update" : `Update all (${updatableCount})`}
                  </>
                )}
              </button>
            )}
          </div>
        )}

        {activeMode === "containers" ? (
          shown.length > 0 ? (
            <ul className="scroll-y grid min-h-0 flex-1 grid-cols-[repeat(auto-fill,minmax(264px,1fr))] content-start gap-2 px-3 pb-3">
              {shown.map((container) => (
                <Card
                  key={container.id}
                  container={container}
                  machine={machine}
                  busy={pending[container.id] !== undefined}
                  updatingPhase={updates.updating[container.id]}
                  canAct={canAct}
                  link={containerLink(container, machine, portLinks)}
                  now={now}
                />
              ))}
            </ul>
          ) : (
            <Empty machine={machine} filtered={containers.length > 0} />
          )
        ) : shownStacks.length > 0 ? (
          <ul className="scroll-y grid min-h-0 flex-1 grid-cols-[repeat(auto-fill,minmax(264px,1fr))] content-start gap-2 px-3 pb-3">
            {shownStacks.map((stack) => (
              <StackCard
                key={stack.name}
                stack={stack}
                machine={machine}
                containers={containers.filter((c) => c.project === stack.name)}
                canAct={canAct}
              />
            ))}
          </ul>
        ) : (
          <EmptyStacks
            filtered={stacks.length > 0}
            canCreate={canAct && canCreateStack}
            onCreate={() => openNewStack(machine.id)}
          />
        )}
      </div>
    </Tile>
  );
}

function EmptyStacks({
  filtered,
  canCreate,
  onCreate,
}: {
  filtered: boolean;
  canCreate: boolean;
  onCreate: () => void;
}) {
  return (
    <div className="grid min-h-32 flex-1 place-items-center px-6 pb-6 text-center">
      <div>
        <p className="text-[14px] text-ink-2">
          {filtered ? "Nothing matches" : "No Compose stacks yet"}
        </p>
        {!filtered && canCreate && (
          <button type="button" className="btn mt-3 h-8 px-3 text-[12px]" onClick={onCreate}>
            <Plus size={14} strokeWidth={1.7} aria-hidden="true" />
            New stack
          </button>
        )}
      </div>
    </div>
  );
}

interface StackCardProps {
  stack: StackSummary;
  machine: MachineState;
  containers: ContainerInfo[];
  canAct: boolean;
}

function StackCard({ stack, machine, containers, canAct }: StackCardProps) {
  const status = stackStatus(stack, containers);
  const up = status.runningCount > 0;
  const subtitle = [status.label, stack.file ?? "compose"].join(" · ");

  return (
    <li className="card">
      <button
        type="button"
        className="card-hit"
        aria-label={`${stack.name} stack, ${status.label.toLowerCase()}. Open Compose files`}
        onClick={() => openStack(machine.id, stack.name)}
      />
      <Avatar name={stack.name} icon={null} dim={!up} />
      <div className="pointer-events-none min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <Glyph shape={status.shape} tone={status.tone} />
          <span
            className={`min-w-0 flex-1 truncate text-[14px] leading-5 font-medium ${up ? "" : "text-ink-2"}`}
          >
            {stack.name}
          </span>
          {stack.hasEnv && (
            <span className="meta flex-none rounded bg-tile/70 px-1.5 py-0.5 text-[10px]">
              .env
            </span>
          )}
        </div>
        <div className="meta truncate">{subtitle}</div>
      </div>
      {canAct && stack.editable && (
        <div className="card-actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={`Edit ${stack.name}`}
            data-tip="Edit"
            onClick={() => openStack(machine.id, stack.name, true)}
          >
            <Pencil size={15} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={stack.busy !== null}
            aria-label={`Deploy ${stack.name}`}
            data-tip="Deploy"
            onClick={() => {
              openStack(machine.id, stack.name);
              void runStackAction(machine.id, stack.name, "deploy").catch(() => {});
            }}
          >
            <Play {...ICON} />
          </button>
        </div>
      )}
    </li>
  );
}

function Empty({ machine, filtered }: { machine: MachineState; filtered: boolean }) {
  let title = "No containers on this machine";
  let detail: string | null = null;
  if (filtered) {
    title = "Nothing matches";
  } else if (!machine.online && machine.error) {
    title = `${machine.name} is offline`;
    detail = machine.error;
  } else if (!machine.docker.available && machine.docker.error) {
    title = "Docker is not reachable";
    detail = machine.docker.error;
  } else if (!machine.sample) {
    title = "Waiting for the first reading";
  }
  return (
    <div className="grid min-h-32 flex-1 place-items-center px-6 pb-6 text-center">
      <div>
        <p className="text-[14px] text-ink-2">{title}</p>
        {detail && <p className="meta mt-1">{detail}</p>}
      </div>
    </div>
  );
}

interface CardProps {
  container: ContainerInfo;
  machine: MachineState;
  busy: boolean;
  updatingPhase: ContainerUpdatePhase | undefined;
  canAct: boolean;
  link: string | null;
  now: number;
}

function Card({ container: c, machine, busy, updatingPhase, canAct, link, now }: CardProps) {
  const status = containerStatus(c);
  const up = isUp(c);
  const quiet = status.label === "Running";
  const live = c.state === "running" && c.cpu !== null;
  const updatable = hasUpdate(c);
  const isUpdating = updatingPhase !== undefined;

  let detail: string;
  if (quiet) {
    const since = c.startedAt ? shortDuration(now - c.startedAt) : null;
    detail = [c.project, since && `up ${since}`].filter(Boolean).join(" · ");
  } else {
    const since = !up && c.finishedAt ? `${shortDuration(now - c.finishedAt)} ago` : null;
    detail = [status.label, since ?? c.project].filter(Boolean).join(" · ");
  }

  return (
    <li className="card">
      <button
        type="button"
        className="card-hit"
        aria-label={`${c.label}, ${status.label.toLowerCase()}${updatable ? ", update available" : ""}. Show details`}
        onClick={() => openContainer(machine.id, c.id)}
      />
      <Avatar name={c.label} icon={c.icon} dim={!up} />
      <div className="pointer-events-none min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <Glyph
            shape={busy || isUpdating ? "busy" : status.shape}
            tone={isUpdating ? "update" : status.tone}
          />
          <span
            className={`min-w-0 flex-1 truncate text-[14px] leading-5 font-medium ${up ? "" : "text-ink-2"}`}
          >
            {c.label}
          </span>
          {updatable && !isUpdating && (
            <span className="update-badge" aria-hidden="true">
              <ArrowUp size={11} strokeWidth={2.4} aria-hidden="true" />
            </span>
          )}
          {live && (
            <span className="flex-none text-ink-3">
              <Sparkline values={c.cpuHistory} floor={Math.max(5, (c.cpu ?? 0) * 1.5)} />
            </span>
          )}
        </div>
        <div className="meta flex items-baseline gap-2">
          <span className={`min-w-0 flex-1 truncate ${isUpdating ? "text-update" : ""}`}>
            {isUpdating ? updatePhaseLabel(updatingPhase) : detail || c.name}
          </span>
          {live && !isUpdating && (
            <span className="flex-none text-ink-2">
              {percent(c.cpu ?? 0)}
              {c.mem !== null && <span className="text-ink-3"> · {bytes(c.mem)}</span>}
            </span>
          )}
        </div>
      </div>
      <div className="card-actions">
        {canAct && !c.self && updatable && (
          <button
            type="button"
            className="icon-btn text-update"
            disabled={busy || isUpdating}
            aria-label={`Update ${c.label}`}
            data-tip="Update container"
            onClick={() => void updateContainer(machine.id, c)}
          >
            <ArrowUpCircle {...ICON} />
          </button>
        )}
        {link && (
          <a
            className="icon-btn"
            href={link}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${c.label}`}
            data-tip="Open"
          >
            <ArrowUpRight {...ICON} />
          </a>
        )}
        {canAct && c.state === "running" && (
          <button
            type="button"
            className="icon-btn"
            disabled={isUpdating}
            aria-label={`Shell in ${c.label}`}
            data-tip="Shell"
            onClick={() => openContainer(machine.id, c.id, "shell")}
          >
            <Terminal {...ICON} />
          </button>
        )}
        {canAct && up && (
          <button
            type="button"
            className="icon-btn"
            disabled={busy || isUpdating}
            aria-label={`Restart ${c.label}`}
            data-tip="Restart"
            onClick={() => act(machine.id, c, "restart")}
          >
            <RotateCw {...ICON} />
          </button>
        )}
        {canAct && up && !c.self && (
          <button
            type="button"
            className="icon-btn"
            disabled={busy || isUpdating}
            aria-label={`Stop ${c.label}`}
            data-tip="Stop"
            onClick={() => act(machine.id, c, "stop")}
          >
            <Square {...ICON} />
          </button>
        )}
        {canAct && !up && (
          <button
            type="button"
            className="icon-btn"
            disabled={busy || isUpdating}
            aria-label={`Start ${c.label}`}
            data-tip="Start"
            onClick={() => act(machine.id, c, "start")}
          >
            <Play {...ICON} />
          </button>
        )}
      </div>
    </li>
  );
}
