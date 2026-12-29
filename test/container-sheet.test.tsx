import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContainerInfo } from "../src/shared/types";

// The detail view reads the store, which reads the page's theme as it loads. A stand-in for
// that one property lets the module load here; nothing below touches the page.
const page = globalThis as unknown as { document?: unknown };
const stood = page.document === undefined;
if (stood) page.document = { documentElement: { dataset: {} } };
const { ImageUpdateTag, ShellStatusBadge, UpdateBanner, UsageCards, containerFacts, hasNetwork } =
  await import("../src/client/ContainerSheet");
if (stood) delete page.document;

const RUNNING: ContainerInfo = {
  id: "4f1d0c9a7b2e",
  name: "app",
  label: "App",
  image: "app:1.2",
  state: "running",
  health: null,
  exitCode: null,
  oomKilled: false,
  muted: false,
  startedAt: 1_750_000_000_000,
  finishedAt: null,
  createdAt: 1_749_000_000_000,
  restarts: 0,
  project: null,
  group: null,
  ports: [],
  url: null,
  icon: null,
  self: false,
  cpu: 5,
  mem: 64 * 1024 * 1024,
  memLimit: null,
  netRx: 1536,
  netTx: 340,
  cpuHistory: [4, 5],
  memHistory: [60 * 1024 * 1024, 64 * 1024 * 1024],
  netRxHistory: [2048, 1536],
  netTxHistory: [512, 340],
  update: null,
};

/** A container on host networking: Docker reports no networks, so no rates and no history. */
const HOST: ContainerInfo = {
  ...RUNNING,
  netRx: null,
  netTx: null,
  netRxHistory: [],
  netTxHistory: [],
};

const render = (container: ContainerInfo) =>
  renderToStaticMarkup(<UsageCards container={container} end={1_750_000_600_000} step={4000} />);

describe("the detail view's usage cards", () => {
  test("a container with network readings gets a Network card beside CPU and memory", () => {
    const html = render(RUNNING);
    expect(html).toContain(">CPU<");
    expect(html).toContain(">Memory<");
    expect(html).toContain(">Network<");
    expect(html).toContain(">1.5 KB/s down · 340 B/s up<");
    // The chart's text for screen readers.
    expect(html).toContain(
      'aria-label="Network over the last 10 minutes: down 1.5 KB/s now, peak 2 KB/s; up 340 B/s now, peak 512 B/s"',
    );
    // Spans both columns, otherwise built like the other two.
    expect(
      html.match(/class="flex h-28 flex-col overflow-hidden rounded-xl bg-raised"/g),
    ).toHaveLength(2);
    expect(html).toContain(
      'class="flex h-28 flex-col overflow-hidden rounded-xl bg-raised col-span-2"',
    );
  });

  test("a container without network readings shows CPU and memory only", () => {
    const html = render(HOST);
    expect(html).toContain(">CPU<");
    expect(html).toContain(">Memory<");
    expect(html).not.toContain("Network");
    expect(html).not.toContain("col-span-2");
  });

  test("history alone is enough for the card, with the rates now unknown", () => {
    const html = render({ ...RUNNING, netRx: null, netTx: null });
    expect(html).toContain(">Network<");
    expect(html).toContain("down unknown now, peak 2 KB/s; up unknown now, peak 512 B/s");
  });

  test("a reading alone is enough for the card", () => {
    expect(hasNetwork({ ...RUNNING, netRxHistory: [], netTxHistory: [] })).toBe(true);
    expect(hasNetwork({ ...RUNNING, netTx: null, netRxHistory: [], netTxHistory: [] })).toBe(false);
  });
});

describe("the detail view's facts", () => {
  const names = (facts: [string, string][]) => facts.map(([name]) => name);

  test("leave the network rates out when the card shows them", () => {
    expect(names(containerFacts(RUNNING, true))).not.toContain("Network");
  });

  test("keep them, worded as before, when there is no card", () => {
    expect(containerFacts(RUNNING, false)).toContainEqual([
      "Network",
      "1.5 KB/s down · 340 B/s up",
    ]);
  });

  test("of a container without network readings are as before", () => {
    expect(names(containerFacts(HOST, false))).toEqual(["Image", "Name", "ID", "Created"]);
  });
});

describe("the shell status badge", () => {
  test("renders each connection state clearly", () => {
    expect(
      renderToStaticMarkup(<ShellStatusBadge running={false} status={{ state: "connecting" }} />),
    ).toContain("Not running");

    const connected = renderToStaticMarkup(
      <ShellStatusBadge
        running={true}
        status={{ state: "connected", shell: "demo", cols: 92, rows: 28 }}
      />,
    );
    expect(connected).toContain("Connected");
    expect(connected).toContain('data-tip="demo · 92×28"');

    expect(
      renderToStaticMarkup(
        <ShellStatusBadge running={true} status={{ state: "exited", code: 130 }} />,
      ),
    ).toContain("Exited (130)");

    expect(
      renderToStaticMarkup(
        <ShellStatusBadge running={true} status={{ state: "exited", code: 0 }} />,
      ),
    ).toContain("Exited");

    const failed = renderToStaticMarkup(
      <ShellStatusBadge
        running={true}
        status={{ state: "failed", message: "No shell in container" }}
      />,
    );
    expect(failed).toContain("Disconnected");
    expect(failed).toContain('data-tip="No shell in container"');
  });
});

describe("update banner and image update tag", () => {
  const WITH_UPDATE: ContainerInfo = {
    ...RUNNING,
    update: {
      status: "available",
      localDigest: "sha256:1111222233334444",
      remoteDigest: "sha256:aaaabbbbccccdddd",
      checkedAt: 1_750_000_000_000,
      error: null,
    },
  };

  test("UpdateBanner renders digest transition, method, and Update button", () => {
    const html = renderToStaticMarkup(
      <UpdateBanner
        machineId="atlas"
        container={WITH_UPDATE}
        canAct={true}
        busy={false}
        updatingPhase={undefined}
        lastUpdate={undefined}
        viaCompose={true}
        now={1_750_000_300_000}
      />,
    );
    expect(html).toContain("Update available");
    expect(html).toContain("111122223333 → aaaabbbbcccc");
    expect(html).toContain("via Compose");
    expect(html).toContain(">Update</button>");
  });

  test("UpdateBanner hides Update button on self container and explains why", () => {
    const html = renderToStaticMarkup(
      <UpdateBanner
        machineId="atlas"
        container={{ ...WITH_UPDATE, self: true }}
        canAct={true}
        busy={false}
        updatingPhase={undefined}
        lastUpdate={undefined}
        viaCompose={false}
        now={1_750_000_300_000}
      />,
    );
    expect(html).toContain("Runs this dashboard");
    expect(html).not.toContain(">Update</button>");
  });

  test("UpdateBanner renders live phase while updating", () => {
    const html = renderToStaticMarkup(
      <UpdateBanner
        machineId="atlas"
        container={WITH_UPDATE}
        canAct={true}
        busy={false}
        updatingPhase="recreating"
        lastUpdate={undefined}
        viaCompose={false}
        now={1_750_000_300_000}
      />,
    );
    expect(html).toContain("Recreating…");
    expect(html).toContain("glyph-busy");
  });

  test("ImageUpdateTag renders each update status clearly", () => {
    const tag = (update: ContainerInfo["update"]) =>
      renderToStaticMarkup(
        <ImageUpdateTag
          container={{ ...RUNNING, update }}
          machineId="atlas"
          canCheck={true}
          checkingAll={false}
          now={1_750_000_300_000}
        />,
      );

    expect(tag(WITH_UPDATE.update)).toContain("Update");
    expect(
      tag({
        status: "up-to-date",
        localDigest: "sha256:111122223333",
        remoteDigest: "sha256:111122223333",
        checkedAt: 1_750_000_000_000,
        error: null,
      }),
    ).toContain("Up to date");
    expect(
      tag({
        status: "pinned",
        localDigest: "sha256:1111",
        remoteDigest: "sha256:1111",
        checkedAt: 1_750_000_000_000,
        error: null,
      }),
    ).toContain("Pinned");
    expect(
      tag({
        status: "local",
        localDigest: null,
        remoteDigest: null,
        checkedAt: 1_750_000_000_000,
        error: null,
      }),
    ).toContain("Local");
    const err = tag({
      status: "error",
      localDigest: null,
      remoteDigest: null,
      checkedAt: 1_750_000_000_000,
      error: "Registry rate limit reached",
    });
    expect(err).toContain("Check failed");
    expect(err).toContain('data-tip="Registry rate limit reached"');
  });
});
