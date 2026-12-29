import clsx from "clsx";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  CloudDownload,
  Copy,
  Eye,
  EyeOff,
  Lock,
  Maximize2,
  Minimize2,
  Pencil,
  Play,
  PowerOff,
  Save,
  Square,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { extractEnvKeys, parseEnvLines } from "../shared/env";
import type {
  ComposeAction,
  ComposeFileKind,
  ComposeRun,
  ContainerInfo,
  MachineState,
  StackDetail,
  StackSummary,
} from "../shared/types";
import { Avatar } from "./components/Avatar";
import { Glyph } from "./components/Glyph";
import { Segmented } from "./components/Segmented";
import type { YamlDiagnosticSummary } from "./editor/composeLint";
import { clock } from "./lib/format";
import { containerStatus, type Shape, type Tone } from "./lib/status";
import {
  closeStack,
  createStack,
  fetchStackDetail,
  fetchStackEnv,
  openContainer,
  openStack,
  runStackAction,
  saveStackFile,
  toast,
  useStore,
} from "./store";

const CodeEditor = lazy(() => import("./editor/CodeEditor"));

const ICON = { size: 15, strokeWidth: 1.6, "aria-hidden": true } as const;
const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

type StarterTemplate = "minimal" | "webapp" | "appdb";

const STARTER_COMPOSE: Record<StarterTemplate, (name: string) => string> = {
  minimal: (name) =>
    [
      "services:",
      `  ${name || "app"}:`,
      "    image: nginx:alpine",
      `    container_name: ${name || "app"}`,
      "    restart: unless-stopped",
      "    ports:",
      '      - "8080:80"',
      "",
    ].join("\n"),
  webapp: (name) =>
    [
      "services:",
      `  ${name || "web"}:`,
      "    image: ghcr.io/example/app:latest",
      `    container_name: ${name || "web"}`,
      "    restart: unless-stopped",
      "    env_file:",
      "      - .env",
      "    ports:",
      `      - "\${APP_PORT:-8080}:8080"`,
      "    volumes:",
      "      - ./data:/data",
      "    labels:",
      `      moorse.name: ${name ? name.charAt(0).toUpperCase() + name.slice(1) : "Web App"}`,
      "",
    ].join("\n"),
  appdb: (name) =>
    [
      "services:",
      `  ${name || "app"}:`,
      "    image: ghcr.io/example/app:latest",
      `    container_name: ${name || "app"}`,
      "    restart: unless-stopped",
      "    depends_on:",
      "      db:",
      "        condition: service_healthy",
      "    environment:",
      `      - DATABASE_URL=postgres://app:\${POSTGRES_PASSWORD}@db:5432/app`,
      "    ports:",
      '      - "3000:3000"',
      "",
      "  db:",
      "    image: postgres:16-alpine",
      `    container_name: ${name || "app"}-db`,
      "    restart: unless-stopped",
      "    environment:",
      "      - POSTGRES_USER=app",
      "      - POSTGRES_DB=app",
      `      - POSTGRES_PASSWORD=\${POSTGRES_PASSWORD}`,
      "    volumes:",
      "      - pgdata:/var/lib/postgresql/data",
      "    healthcheck:",
      '      test: ["CMD-SHELL", "pg_isready -U app"]',
      "      interval: 10s",
      "      timeout: 5s",
      "      retries: 5",
      "",
      "volumes:",
      "  pgdata:",
      "",
    ].join("\n"),
};

const STARTER_ENV: Record<StarterTemplate, string> = {
  minimal: "",
  webapp: "TZ=UTC\nAPP_PORT=8080\n",
  appdb: "TZ=UTC\nPOSTGRES_PASSWORD=change-me-in-production\n",
};

/** Computes a stack's live summary status from its containers and active compose run. */
export function stackStatus(
  stack: StackSummary,
  containers: ContainerInfo[],
): { shape: Shape | "busy"; tone: Tone; label: string; runningCount: number } {
  const running = containers.filter(
    (c) => c.state === "running" || c.state === "restarting" || c.state === "paused",
  );
  if (stack.busy) {
    const verbs: Record<ComposeAction, string> = {
      deploy: "Deploying",
      update: "Updating",
      stop: "Stopping",
      down: "Taking down",
    };
    return { shape: "busy", tone: "idle", label: verbs[stack.busy], runningCount: running.length };
  }
  if (containers.length === 0 || running.length === 0) {
    return { shape: "dash", tone: "idle", label: "Not running", runningCount: 0 };
  }
  const hasAttention = containers.some((c) => containerStatus(c).attention);
  if (hasAttention) {
    return {
      shape: "dot",
      tone: "warn",
      label:
        running.length === containers.length
          ? `${running.length} running`
          : `${running.length}/${containers.length} running`,
      runningCount: running.length,
    };
  }
  return {
    shape: "dot",
    tone: "good",
    label:
      running.length === containers.length
        ? `${running.length} running`
        : `${running.length}/${containers.length} running`,
    runningCount: running.length,
  };
}

/** Slide-over sheet for viewing, editing, creating, and deploying Docker Compose stacks. */
export function StackSheet() {
  const openState = useStore((s) => s.openStack);
  const dash = useStore((s) => s.dash);
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [hasUnsaved, setHasUnsaved] = useState(false);

  const last = useRef<{
    machine: MachineState;
    stack: StackSummary | null;
    creating: boolean;
    initialEdit: boolean;
  } | null>(null);

  const machine = openState
    ? (dash?.machines.find((m) => m.id === openState.machineId) ?? null)
    : null;
  const stack =
    openState && !openState.creating && machine
      ? (machine.stacks.find((s) => s.name === openState.stackName) ?? null)
      : null;

  const present = Boolean(machine && (openState?.creating || stack));
  if (machine && openState && (openState.creating || stack)) {
    last.current = {
      machine,
      stack,
      creating: openState.creating,
      initialEdit: openState.initialEdit,
    };
  }

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (present && !element.open) element.showModal();
    if (!present && element.open) element.close();
    if (!present && openState) closeStack();
  }, [present, openState]);

  const sessionKey = openState
    ? `${openState.machineId}/${openState.creating ? "__new__" : openState.stackName}`
    : "";

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset sheet size per stack session
  useEffect(() => {
    setExpanded(false);
    setHasUnsaved(false);
  }, [sessionKey]);

  const shown = last.current;

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes modal dialogs; click handles backdrop
    <dialog
      ref={dialog}
      className="sheet"
      data-expanded={expanded || undefined}
      aria-label={
        shown?.creating
          ? "New Compose stack"
          : shown?.stack
            ? `${shown.stack.name} stack`
            : "Compose stack"
      }
      onCancel={(event) => {
        // Let Escape dismiss CodeMirror autocomplete or search panels first, and guard unsaved edits.
        if (
          document.querySelector(".cm-tooltip-autocomplete") ||
          document.querySelector(".cm-search") ||
          hasUnsaved
        ) {
          event.preventDefault();
        }
      }}
      onClose={closeStack}
      onClick={(event) => {
        if (event.target === dialog.current && !hasUnsaved) dialog.current.close();
      }}
    >
      {shown &&
        dash &&
        (shown.creating ? (
          <NewStackView
            key={`new:${shown.machine.id}`}
            machine={shown.machine}
            expanded={expanded}
            onToggleExpand={() => setExpanded((v) => !v)}
            onClose={() => dialog.current?.close()}
          />
        ) : (
          shown.stack && (
            <StackDetails
              key={`${shown.machine.id}/${shown.stack.name}`}
              machine={shown.machine}
              stack={shown.stack}
              canAct={dash.canAct}
              initialEdit={shown.initialEdit}
              expanded={expanded}
              onToggleExpand={() => setExpanded((v) => !v)}
              onDirtyChange={setHasUnsaved}
              onClose={() => dialog.current?.close()}
            />
          )
        ))}
    </dialog>
  );
}

interface StackDetailsProps {
  machine: MachineState;
  stack: StackSummary;
  canAct: boolean;
  initialEdit: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
}

function StackDetails({
  machine,
  stack,
  canAct,
  initialEdit,
  expanded,
  onToggleExpand,
  onDirtyChange,
  onClose,
}: StackDetailsProps) {
  const containers = useMemo(
    () => machine.containers.filter((c) => c.project === stack.name),
    [machine.containers, stack.name],
  );
  const status = stackStatus(stack, containers);

  const [fileTab, setFileTab] = useState<ComposeFileKind>("compose");
  const [editing, setEditing] = useState(false);
  const [detail, setDetail] = useState<StackDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(true);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [envLoaded, setEnvLoaded] = useState(false);
  const [envLoading, setEnvLoading] = useState(false);
  const [envContent, setEnvContent] = useState("");
  const [envCanReveal, setEnvCanReveal] = useState(canAct);
  const [envError, setEnvError] = useState<string | null>(null);

  // `.env` visual censoring state: always censored by default on open & tab switch.
  const [envRevealAll, setEnvRevealAll] = useState(false);
  const [envRevealedLines, setEnvRevealedLines] = useState<Set<number>>(() => new Set());
  const [envInitialKeys, setEnvInitialKeys] = useState<Set<string>>(() => new Set());

  // Draft buffer for edit mode.
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [justSavedFile, setJustSavedFile] = useState<string | null>(null);
  const [yamlIssues, setYamlIssues] = useState<YamlDiagnosticSummary[]>([]);
  const [copied, setCopied] = useState(false);
  const [confirmDown, setConfirmDown] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<(() => void) | null>(null);
  const [actionInFlight, setActionInFlight] = useState<ComposeAction | null>(null);
  const [runCollapsed, setRunCollapsed] = useState(false);

  const canEdit = canAct && stack.editable;
  const busyAction = stack.busy ?? actionInFlight;

  // Load `compose.yaml` + `.env` keys (never values) on mount.
  useEffect(() => {
    let cancelled = false;
    setLoadingDetail(true);
    setDetailError(null);
    void fetchStackDetail(machine.id, stack.name)
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        setLoadingDetail(false);
        if (initialEdit && canAct && res.editable && res.compose !== null) {
          setDraft(res.compose);
          setEditing(true);
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setDetailError(error instanceof Error ? error.message : "Could not load stack");
        setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [machine.id, stack.name, initialEdit, canAct]);

  // Fetch `.env` lazily only when the user opens the `.env` tab.
  useEffect(() => {
    if (fileTab !== "env" || envLoaded) return;
    let cancelled = false;
    setEnvLoading(true);
    setEnvError(null);
    void fetchStackEnv(machine.id, stack.name)
      .then((res) => {
        if (cancelled) return;
        setEnvContent(res.content);
        setEnvCanReveal(res.canReveal);
        setEnvLoaded(true);
        setEnvLoading(false);
      })
      .catch((error) => {
        if (cancelled) return;
        setEnvError(error instanceof Error ? error.message : "Could not load .env");
        setEnvLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileTab, envLoaded, machine.id, stack.name]);

  // Reset `.env` visibility whenever leaving the `.env` tab so secrets never linger uncovered.
  useEffect(() => {
    if (fileTab !== "env") {
      setEnvRevealAll(false);
      setEnvRevealedLines(new Set());
    }
  }, [fileTab]);

  // Auto-reset two-click "Down" confirmation after 4 seconds.
  useEffect(() => {
    if (!confirmDown) return;
    const timer = setTimeout(() => setConfirmDown(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmDown]);

  const savedValue = fileTab === "compose" ? (detail?.compose ?? "") : envContent;
  const activeValue = editing ? draft : savedValue;
  const isDirty = editing && draft !== savedValue;
  const yamlErrors = useMemo(
    () => (fileTab === "compose" ? yamlIssues.filter((i) => i.severity === "error") : []),
    [fileTab, yamlIssues],
  );
  const envHasValues = useMemo(
    () =>
      fileTab === "env" && parseEnvLines(activeValue).some((l) => l.kind === "entry" && l.hasValue),
    [fileTab, activeValue],
  );

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const guardDirty = (proceed: () => void) => {
    if (!isDirty) {
      proceed();
      return;
    }
    setConfirmDiscard(() => () => {
      setConfirmDiscard(null);
      setEditing(false);
      proceed();
    });
  };

  const enterEdit = () => {
    if (!canEdit) return;
    if (fileTab === "env" && !envLoaded) return;
    setDraft(savedValue);
    if (fileTab === "env") {
      setEnvInitialKeys(new Set(extractEnvKeys(envContent)));
    }
    setJustSavedFile(null);
    setConfirmDiscard(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setDraft(savedValue);
    setConfirmDiscard(null);
    setYamlIssues([]);
  };

  const handleSave = useCallback(async () => {
    if (!editing || saving || !isDirty) return;
    if (fileTab === "compose" && yamlErrors.length > 0) {
      toast(`Fix YAML error on line ${yamlErrors[0]?.line ?? 1} before saving`, "bad");
      return;
    }
    setSaving(true);
    try {
      const updated = await saveStackFile(machine.id, stack.name, fileTab, draft);
      setDetail(updated);
      if (fileTab === "env") {
        setEnvContent(draft);
        setEnvLoaded(true);
        setEnvRevealAll(false);
        setEnvRevealedLines(new Set());
      }
      setEditing(false);
      const fileLabel = fileTab === "compose" ? (updated.file ?? "compose.yaml") : ".env";
      setJustSavedFile(fileLabel);
      toast(`Saved ${fileLabel}`);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not save file", "bad");
    } finally {
      setSaving(false);
    }
  }, [editing, saving, isDirty, fileTab, yamlErrors, machine.id, stack.name, draft]);

  const handleRunAction = async (action: ComposeAction) => {
    if (busyAction || !canEdit) return;
    if (action === "down" && !confirmDown) {
      setConfirmDown(true);
      return;
    }
    setConfirmDown(false);
    setJustSavedFile(null);
    setRunCollapsed(false);
    setActionInFlight(action);
    try {
      await runStackAction(machine.id, stack.name, action);
    } catch {
      // Toast already shown by runStackAction.
    } finally {
      setActionInFlight(null);
    }
  };

  const handleCopy = async () => {
    if (fileTab === "env" && envHasValues && !envRevealAll) return;
    try {
      await navigator.clipboard?.writeText(activeValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast("Could not copy to clipboard", "bad");
    }
  };

  const toggleEnvLine = useCallback((lineIndex: number) => {
    setEnvRevealedLines((prev) => {
      const next = new Set(prev);
      if (next.has(lineIndex)) next.delete(lineIndex);
      else next.add(lineIndex);
      return next;
    });
  }, []);

  const toggleRevealAll = () => {
    if (!envCanReveal) return;
    setEnvRevealAll((prev) => {
      const next = !prev;
      setEnvRevealedLines(new Set());
      return next;
    });
  };

  const fileLabel = detail?.file ?? stack.file ?? "compose.yaml";
  const envKeysForCompose = useMemo(
    () => (envLoaded ? extractEnvKeys(envContent) : (detail?.envKeys ?? [])),
    [envLoaded, envContent, detail?.envKeys],
  );
  const copyBlocked = fileTab === "env" && envHasValues && !envRevealAll;

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <header className="flex items-center gap-3 px-5 pt-5">
        <Avatar name={stack.name} icon={null} size={40} dim={status.runningCount === 0} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[18px] leading-6 font-medium">{stack.name}</h2>
          <div className="flex items-center gap-1.5 text-[13px] text-ink-2">
            <Glyph shape={status.shape} tone={status.tone} />
            <span>{status.label}</span>
            <span className="text-ink-3">· {machine.name}</span>
          </div>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={expanded ? "Restore size" : "Expand"}
          data-tip={expanded ? "Restore size" : "Expand"}
          onClick={onToggleExpand}
        >
          {expanded ? <Minimize2 {...ICON} /> : <Maximize2 {...ICON} />}
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Close"
          data-tip="Close"
          onClick={() => guardDirty(onClose)}
        >
          <X {...ICON} />
        </button>
      </header>

      {/* Actions + Service Pills (hidden when expanded for maximum editing area) */}
      {!expanded && (
        <>
          {canEdit && (
            <div className="flex flex-wrap items-center gap-2 px-5 pt-4">
              <button
                type="button"
                className={clsx("btn", justSavedFile && "btn-primary")}
                disabled={Boolean(busyAction)}
                onClick={() => void handleRunAction("deploy")}
              >
                <Play {...ICON} />
                Deploy
              </button>
              <button
                type="button"
                className="btn"
                disabled={Boolean(busyAction)}
                data-tip="Pull latest images and redeploy"
                onClick={() => void handleRunAction("update")}
              >
                <CloudDownload {...ICON} />
                Update
              </button>
              {!stack.self && (
                <>
                  <button
                    type="button"
                    className="btn"
                    disabled={Boolean(busyAction) || status.runningCount === 0}
                    onClick={() => void handleRunAction("stop")}
                  >
                    <Square {...ICON} />
                    Stop
                  </button>
                  <button
                    type="button"
                    className={clsx("btn", confirmDown && "btn-danger")}
                    disabled={Boolean(busyAction)}
                    data-tip={
                      confirmDown
                        ? "Click again to run docker compose down"
                        : "Stop and remove containers & networks"
                    }
                    onClick={() => void handleRunAction("down")}
                  >
                    <PowerOff {...ICON} />
                    {confirmDown ? "Confirm down?" : "Down"}
                  </button>
                </>
              )}
              {stack.self && (
                <span className="meta self-center">This stack runs the dashboard</span>
              )}
            </div>
          )}

          {containers.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-5 pt-3">
              {containers.map((c) => {
                const cs = containerStatus(c);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-raised px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-raised-2 hover:text-ink"
                    data-tip={`Open ${c.label} details`}
                    onClick={() => guardDirty(() => openContainer(machine.id, c.id))}
                  >
                    <Glyph shape={cs.shape} tone={cs.tone} />
                    <span className="max-w-36 truncate">{c.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Unsaved-changes discard confirmation banner */}
      {confirmDiscard && (
        <div className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl bg-raised px-3.5 py-2 text-[12px]">
          <span className="text-ink-2">You have unsaved changes. Discard them?</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="btn h-7 px-2.5 text-[12px]"
              onClick={() => setConfirmDiscard(null)}
            >
              Keep editing
            </button>
            <button
              type="button"
              className="btn btn-danger h-7 px-2.5 text-[12px]"
              onClick={confirmDiscard}
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {/* Post-save deploy nudge */}
      {justSavedFile && !editing && canEdit && (
        <div className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl bg-raised px-3.5 py-2 text-[12px]">
          <span className="flex items-center gap-1.5 text-ink-2">
            <Glyph shape="dot" tone="good" />
            Saved <span className="font-mono text-ink">{justSavedFile}</span> — deploy to apply
            changes
          </span>
          <button
            type="button"
            className="btn btn-primary h-7 px-2.5 text-[12px]"
            disabled={Boolean(busyAction)}
            onClick={() => void handleRunAction("deploy")}
          >
            <Play size={13} strokeWidth={1.7} aria-hidden="true" />
            Deploy
          </button>
        </div>
      )}

      {/* File Viewer / Editor Pane */}
      <section className="mt-4 flex min-h-0 flex-1 flex-col border-t border-line">
        <header className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5">
          <div className="flex items-center gap-2">
            <Segmented
              label="Stack file"
              value={fileTab}
              options={[
                { value: "compose" as const, label: fileLabel },
                { value: "env" as const, label: ".env" },
              ]}
              onChange={(next) => {
                if (next === fileTab) return;
                guardDirty(() => {
                  setEditing(false);
                  setFileTab(next);
                  setYamlIssues([]);
                });
              }}
            />
            {!editing && (
              <span className="meta hidden items-center gap-1 rounded-md bg-raised px-2 py-0.5 text-[11px] sm:inline-flex">
                <Lock size={11} strokeWidth={1.7} aria-hidden="true" />
                Read-only
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {/* Eyeball button for `.env` censoring/reveal */}
            {fileTab === "env" &&
              envLoaded &&
              envHasValues &&
              (envCanReveal ? (
                <button
                  type="button"
                  className={clsx(
                    "btn h-7 gap-1.5 px-2.5 text-[12px]",
                    envRevealAll && "bg-raised-2",
                  )}
                  aria-pressed={envRevealAll}
                  data-tip={envRevealAll ? "Hide all .env values" : "Reveal all .env values"}
                  onClick={toggleRevealAll}
                >
                  {envRevealAll ? (
                    <EyeOff size={14} strokeWidth={1.6} aria-hidden="true" />
                  ) : (
                    <Eye size={14} strokeWidth={1.6} aria-hidden="true" />
                  )}
                  <span>{envRevealAll ? "Hide" : "Reveal"}</span>
                </button>
              ) : (
                <span
                  className="meta flex items-center gap-1 px-1.5"
                  data-tip="Read-only viewers cannot reveal .env values"
                >
                  <EyeOff size={13} strokeWidth={1.6} aria-hidden="true" />
                  Redacted
                </span>
              ))}

            {!editing ? (
              <>
                {stack.readable && activeValue.length > 0 && (
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={copyBlocked}
                    aria-label={copyBlocked ? "Reveal values to copy" : "Copy file contents"}
                    data-tip={
                      copyBlocked ? "Reveal values first to copy .env" : copied ? "Copied" : "Copy"
                    }
                    onClick={() => void handleCopy()}
                  >
                    {copied ? <Check {...ICON} className="tone-good" /> : <Copy {...ICON} />}
                  </button>
                )}
                {canEdit && (
                  <button
                    type="button"
                    className="btn h-7 gap-1.5 px-2.5 text-[12px]"
                    disabled={loadingDetail || (fileTab === "env" && envLoading)}
                    onClick={enterEdit}
                  >
                    <Pencil size={13} strokeWidth={1.7} aria-hidden="true" />
                    Edit
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn h-7 px-2.5 text-[12px]"
                  disabled={saving}
                  onClick={cancelEdit}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary h-7 gap-1.5 px-2.5 text-[12px]"
                  disabled={saving || !isDirty || yamlErrors.length > 0}
                  onClick={() => void handleSave()}
                >
                  <Save size={13} strokeWidth={1.7} aria-hidden="true" />
                  {saving ? "Saving…" : "Save"}
                </button>
              </>
            )}
          </div>
        </header>

        {/* Editor body */}
        <div className="relative flex min-h-0 flex-1 flex-col border-t border-line bg-tile">
          {loadingDetail || (fileTab === "env" && envLoading) ? (
            <div className="grid flex-1 place-items-center">
              <span className="flex items-center gap-2 text-[13px] text-ink-3">
                <Glyph shape="busy" />
                Loading {fileTab === "compose" ? fileLabel : ".env"}
              </span>
            </div>
          ) : detailError && fileTab === "compose" ? (
            <EditorNotice title="Could not read file" detail={detailError} />
          ) : envError && fileTab === "env" ? (
            <EditorNotice title="Could not read .env" detail={envError} />
          ) : !stack.readable ? (
            <EditorNotice
              title="Compose file not accessible"
              detail={
                detail?.reason ??
                "Mount your stacks directory and configure stacks.dir or MOORSE_STACKS."
              }
            />
          ) : fileTab === "env" && !editing && envContent.trim() === "" ? (
            <div className="grid flex-1 place-items-center px-6 text-center">
              <div className="flex flex-col items-center gap-2.5">
                <p className="text-[13px] font-medium text-ink-2">No .env file yet</p>
                <p className="max-w-72 text-[12px] text-ink-3">
                  Store environment variables and secrets beside {fileLabel}, referenced as{" "}
                  <code className="font-mono text-ink-2">{`\${VAR}`}</code>.
                </p>
                {canEdit && (
                  <button
                    type="button"
                    className="btn mt-1 h-8 px-3 text-[12px]"
                    onClick={enterEdit}
                  >
                    <Pencil size={13} strokeWidth={1.7} aria-hidden="true" />
                    Create .env
                  </button>
                )}
              </div>
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="grid flex-1 place-items-center">
                  <span className="flex items-center gap-2 text-[13px] text-ink-3">
                    <Glyph shape="busy" />
                    Loading editor
                  </span>
                </div>
              }
            >
              <CodeEditor
                language={fileTab === "compose" ? "yaml" : "env"}
                value={activeValue}
                readOnly={!editing}
                placeholder={
                  fileTab === "env"
                    ? "# KEY=value\nTZ=UTC\n"
                    : "services:\n  app:\n    image: nginx:alpine\n"
                }
                envKeys={envKeysForCompose}
                envRevealAll={envRevealAll}
                envCanReveal={envCanReveal}
                envRevealedLines={envRevealedLines}
                envInitialKeys={envInitialKeys}
                onToggleEnvLine={toggleEnvLine}
                onChange={editing ? setDraft : undefined}
                onSave={editing ? () => void handleSave() : undefined}
                onDiagnostics={fileTab === "compose" ? setYamlIssues : undefined}
              />
            </Suspense>
          )}
        </div>

        {/* Status footer when editing */}
        {editing && (
          <div className="flex items-center justify-between gap-3 border-t border-line bg-raised/60 px-5 py-1.5 text-[11px] text-ink-3">
            {fileTab === "compose" ? (
              yamlErrors.length > 0 ? (
                <span className="tone-bad flex min-w-0 items-center gap-1.5 truncate">
                  <AlertCircle
                    size={13}
                    strokeWidth={1.7}
                    className="flex-none"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    Line {yamlErrors[0]?.line}: {yamlErrors[0]?.message}
                  </span>
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-ink-2">
                  <Glyph shape="dot" tone="good" />
                  Valid YAML
                </span>
              )
            ) : (
              <span className="truncate">
                {envRevealAll
                  ? "Showing all values"
                  : "Existing secrets blurred · click eye icons to reveal"}
              </span>
            )}
            <span className="meta hidden flex-none text-[11px] sm:inline">
              {fileTab === "compose" ? "Ctrl+Space autocomplete · " : ""}
              {isDirty ? "Unsaved · " : ""}Ctrl+S save
            </span>
          </div>
        )}
      </section>

      {/* Last Run Output */}
      {stack.lastRun && (
        <LastRunPanel
          run={stack.lastRun}
          collapsed={runCollapsed}
          onToggle={() => setRunCollapsed((v) => !v)}
        />
      )}
    </div>
  );
}

function EditorNotice({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="grid flex-1 place-items-center px-6 text-center">
      <div className="max-w-88">
        <p className="text-[13px] font-medium text-ink-2">{title}</p>
        <p className="mt-1 text-[12px] leading-5 text-ink-3">{detail}</p>
      </div>
    </div>
  );
}

function LastRunPanel({
  run,
  collapsed,
  onToggle,
}: {
  run: ComposeRun;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);

  // Keep latest output visible while streaming.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on new lines
  useLayoutEffect(() => {
    const el = box.current;
    if (el && !collapsed) el.scrollTop = el.scrollHeight;
  }, [run.lines.length, collapsed]);

  return (
    <section className="flex flex-none flex-col border-t border-line bg-tile">
      <button
        type="button"
        className="flex items-center justify-between gap-2 px-5 py-2.5 text-left transition-colors hover:bg-raised/60"
        aria-expanded={!collapsed}
        onClick={onToggle}
      >
        <div className="flex items-center gap-2">
          <span className="tile-title">Last run</span>
          <span className="meta truncate">{run.action}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="meta flex items-center gap-1.5">
            {run.status === "running" && (
              <>
                <Glyph shape="busy" />
                Running
              </>
            )}
            {run.status === "done" && (
              <>
                <Glyph shape="dot" tone="good" />
                Done
              </>
            )}
            {run.status === "failed" && (
              <>
                <Glyph shape="dash" tone="bad" />
                Failed{run.exitCode !== null ? ` (${run.exitCode})` : ""}
              </>
            )}
          </span>
          {collapsed ? (
            <ChevronUp size={15} strokeWidth={1.6} className="text-ink-3" aria-hidden="true" />
          ) : (
            <ChevronDown size={15} strokeWidth={1.6} className="text-ink-3" aria-hidden="true" />
          )}
        </div>
      </button>

      {!collapsed && (
        <div ref={box} className="logs scroll-y max-h-40 pb-3">
          {run.lines.map((line, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: append-only log lines per run
              key={index}
              className="log-line"
              data-stream={line.stream === "stderr" ? "stderr" : undefined}
            >
              <span className="select-none text-ink-3">{clock(line.t)}</span>
              <span
                className={clsx(
                  line.stream === "command" && "font-medium text-ink",
                  line.stream === "stdout" && "text-ink-2",
                  line.stream === "stderr" && "text-ink",
                )}
              >
                {line.text}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

interface NewStackViewProps {
  machine: MachineState;
  expanded: boolean;
  onToggleExpand: () => void;
  onClose: () => void;
}

function NewStackView({ machine, expanded, onToggleExpand, onClose }: NewStackViewProps) {
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<StarterTemplate>("minimal");
  const [fileTab, setFileTab] = useState<ComposeFileKind>("compose");
  const [compose, setCompose] = useState(() => STARTER_COMPOSE.minimal(""));
  const [env, setEnv] = useState("");
  const [touchedCompose, setTouchedCompose] = useState(false);
  const [yamlIssues, setYamlIssues] = useState<YamlDiagnosticSummary[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  const trimmedName = name.trim().toLowerCase();
  const existsAlready = machine.stacks.some((s) => s.name === trimmedName);
  const nameValid = STACK_NAME_RE.test(trimmedName);
  const nameError =
    trimmedName.length === 0
      ? null
      : existsAlready
        ? `Stack "${trimmedName}" already exists`
        : !nameValid
          ? "Use lowercase letters, digits, - and _"
          : null;

  const yamlErrors = useMemo(() => yamlIssues.filter((i) => i.severity === "error"), [yamlIssues]);
  const envKeys = useMemo(() => extractEnvKeys(env), [env]);
  const emptySet = useMemo(() => new Set<number>(), []);
  const emptyKeys = useMemo(() => new Set<string>(), []);

  const applyTemplate = (next: StarterTemplate) => {
    setTemplate(next);
    setCompose(STARTER_COMPOSE[next](trimmedName));
    setEnv(STARTER_ENV[next]);
    setTouchedCompose(false);
  };

  const handleNameChange = (value: string) => {
    setName(value);
    const clean = value.trim().toLowerCase();
    if (!touchedCompose) {
      setCompose(STARTER_COMPOSE[template](clean));
    }
  };

  const submit = async (deployAfter: boolean) => {
    if (submitting || !nameValid || existsAlready || yamlErrors.length > 0) return;
    setSubmitting(true);
    try {
      const created = await createStack(machine.id, trimmedName, compose, env);
      toast(`Created stack ${created.name}`);
      openStack(machine.id, created.name);
      if (deployAfter) {
        void runStackAction(machine.id, created.name, "deploy").catch(() => {});
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not create stack", "bad");
      setSubmitting(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 px-5 pt-5">
        <Avatar name={trimmedName || "+"} icon={null} size={40} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[18px] leading-6 font-medium">New stack</h2>
          <p className="text-[13px] text-ink-3">{machine.name}</p>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={expanded ? "Restore size" : "Expand"}
          data-tip={expanded ? "Restore size" : "Expand"}
          onClick={onToggleExpand}
        >
          {expanded ? <Minimize2 {...ICON} /> : <Maximize2 {...ICON} />}
        </button>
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

      <div className="flex flex-col gap-3 px-5 pt-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-ink-2">Stack name</span>
          <input
            ref={nameRef}
            type="text"
            value={name}
            onChange={(e) => handleNameChange(e.target.value)}
            placeholder="e.g. media, immich, memos"
            autoComplete="off"
            spellCheck={false}
            className="h-9 rounded-xl bg-raised px-3 font-mono text-[13px] text-ink shadow-[inset_0_0_0_1px_var(--line)] placeholder:text-ink-3"
          />
          {nameError && <span className="tone-bad text-[12px]">{nameError}</span>}
        </label>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-ink-2">Template</span>
          <Segmented
            label="Starter template"
            value={template}
            options={[
              { value: "minimal" as const, label: "Minimal" },
              { value: "webapp" as const, label: "Web app" },
              { value: "appdb" as const, label: "App + DB" },
            ]}
            onChange={applyTemplate}
          />
        </div>
      </div>

      <section className="mt-4 flex min-h-0 flex-1 flex-col border-t border-line">
        <header className="flex items-center justify-between gap-2 px-5 py-2.5">
          <Segmented
            label="New stack file"
            value={fileTab}
            options={[
              { value: "compose" as const, label: "compose.yaml" },
              { value: "env" as const, label: ".env" },
            ]}
            onChange={setFileTab}
          />
          {fileTab === "compose" && yamlErrors.length > 0 ? (
            <span className="tone-bad truncate text-[12px]">
              Line {yamlErrors[0]?.line}: {yamlErrors[0]?.message}
            </span>
          ) : (
            <span className="meta text-[11px]">Ctrl+Space for autocomplete</span>
          )}
        </header>

        <div className="relative flex min-h-0 flex-1 flex-col border-t border-line bg-tile">
          <Suspense
            fallback={
              <div className="grid flex-1 place-items-center">
                <span className="flex items-center gap-2 text-[13px] text-ink-3">
                  <Glyph shape="busy" />
                  Loading editor
                </span>
              </div>
            }
          >
            <CodeEditor
              language={fileTab === "compose" ? "yaml" : "env"}
              value={fileTab === "compose" ? compose : env}
              readOnly={false}
              placeholder={
                fileTab === "env" ? "# Optional environment variables\nTZ=UTC\n" : undefined
              }
              envKeys={envKeys}
              envRevealAll={true}
              envCanReveal={true}
              envRevealedLines={emptySet}
              envInitialKeys={emptyKeys}
              onChange={(val) => {
                if (fileTab === "compose") {
                  setTouchedCompose(true);
                  setCompose(val);
                } else {
                  setEnv(val);
                }
              }}
              onSave={() => void submit(false)}
              onDiagnostics={fileTab === "compose" ? setYamlIssues : undefined}
            />
          </Suspense>
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          <button type="button" className="btn" disabled={submitting} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={submitting || !nameValid || existsAlready || yamlErrors.length > 0}
            onClick={() => void submit(false)}
          >
            Create
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || !nameValid || existsAlready || yamlErrors.length > 0}
            onClick={() => void submit(true)}
          >
            <Play {...ICON} />
            Create &amp; Deploy
          </button>
        </footer>
      </section>
    </div>
  );
}
