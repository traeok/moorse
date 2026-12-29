import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MORSE_TAKE, Morse } from "../src/client/components/Morse";
import { ServicesTile } from "../src/client/tiles/ServicesTile";
import type { ServicePoint, ServiceState } from "../src/shared/types";

function points(pattern: string, start = 1_750_000_000_000): ServicePoint[] {
  return [...pattern].map((ch, index) => ({
    t: start + index * 30_000,
    ok: ch === ".",
    ms: ch === "." ? 20 + index : null,
  }));
}

function service(overrides: Partial<ServiceState>): ServiceState {
  return {
    id: "svc",
    name: "Service",
    kind: "http",
    url: "https://svc.home.example",
    target: "svc.home.example",
    group: "Tools",
    icon: null,
    status: "up",
    latency: 24,
    message: null,
    since: 1_750_000_000_000,
    history: points(".".repeat(MORSE_TAKE)),
    ...overrides,
  };
}

const count = (html: string, pattern: RegExp) => html.match(pattern)?.length ?? 0;

describe("Morse", () => {
  test("always renders the same number of fixed-width slots regardless of misses or short history", () => {
    const stable = renderToStaticMarkup(<Morse history={points(".".repeat(45))} />);
    const flaky = renderToStaticMarkup(
      <Morse history={points("........-.....................")} />,
    );
    const down = renderToStaticMarkup(<Morse history={points("---------------------")} />);
    const young = renderToStaticMarkup(<Morse history={points("..-.")} />);
    const empty = renderToStaticMarkup(<Morse history={[]} />);

    for (const html of [stable, flaky, down, young, empty]) {
      expect(count(html, /<i\b/g)).toBe(MORSE_TAKE);
    }

    expect(count(stable, /data-miss=""/g)).toBe(0);
    expect(count(stable, /data-empty=""/g)).toBe(0);

    expect(count(flaky, /data-miss=""/g)).toBe(1);
    expect(count(flaky, /data-empty=""/g)).toBe(0);

    expect(count(down, /data-miss=""/g)).toBe(21);
    expect(count(down, /data-empty=""/g)).toBe(9);

    expect(count(young, /data-miss=""/g)).toBe(1);
    expect(count(young, /data-empty=""/g)).toBe(MORSE_TAKE - 4);

    expect(count(empty, /data-empty=""/g)).toBe(MORSE_TAKE);
  });

  test("respects a custom take count and exposes it as a CSS variable", () => {
    const html = renderToStaticMarkup(<Morse history={points("..--..")} take={10} />);
    expect(html).toContain("--morse-take:10");
    expect(count(html, /<i\b/g)).toBe(10);
    expect(count(html, /data-empty=""/g)).toBe(4);
    expect(count(html, /data-miss=""/g)).toBe(2);
  });

  test("keeps only the newest slots when history exceeds take", () => {
    const html = renderToStaticMarkup(<Morse history={points("-----.....")} take={5} />);
    expect(count(html, /<i\b/g)).toBe(5);
    expect(count(html, /data-miss=""/g)).toBe(0);
    expect(count(html, /data-empty=""/g)).toBe(0);
  });
});

describe("ServicesTile", () => {
  test("marks actively down and struggling services clearly while keeping uniform strips", () => {
    const html = renderToStaticMarkup(
      <ServicesTile
        spec={{ type: "services", col: 9, row: 4, w: 4, h: 5 }}
        order={6}
        services={[
          service({
            id: "jellyfin",
            name: "Jellyfin",
            latency: 37,
            history: points(".".repeat(30)),
          }),
          service({
            id: "grafana",
            name: "Grafana",
            target: "grafana.home.example/api/health",
            latency: 21,
            history: points("........-....................."),
          }),
          service({
            id: "miniflux",
            name: "Miniflux",
            target: "rss.home.example/healthcheck",
            status: "down",
            latency: null,
            message: "HTTP 502",
            history: points(".....................---------"),
          }),
        ]}
      />,
    );

    expect(html).toContain("2 of 3 up");
    // Every service row has an identical 30-slot Morse strip.
    const strips = html.match(/<span class="morse"[^>]*>.*?<\/span>/g) ?? [];
    expect(strips).toHaveLength(3);
    for (const strip of strips) {
      expect(count(strip, /<i\b/g)).toBe(MORSE_TAKE);
    }

    // Struggling service (up, with recent misses) calls out the miss in tooltip and screen-reader text.
    expect(html).toContain("1 miss in last 30");

    // Actively down service gets row emphasis, red status tone, and error in tooltip.
    expect(count(html, /data-down=""/g)).toBe(1);
    expect(html).toContain('tone-bad">HTTP 502</span>');
    expect(html).toContain("· HTTP 502");
  });
});
