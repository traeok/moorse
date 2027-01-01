import { afterEach, expect, spyOn, test } from "bun:test";
import { encodeLogRows, MAX_LOG_ROW_BYTES } from "../src/server/log-lines";
import { RemoteSource } from "../src/server/sources";
import type { LogLine } from "../src/shared/types";

const remote = new RemoteSource({ id: "nas", name: "Storage", url: "http://nas.example" }, 5000);
const options = { tail: 10, follow: false, signal: new AbortController().signal };
const line: LogLine = { t: null, stream: "stdout", text: "café" };

let restore: () => void;
function answer(response: Response) {
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(response);
  restore = () => mock.mockRestore();
}
afterEach(() => restore());

function logs(body: BodyInit, status = 200) {
  answer(new Response(body, { status }));
  return remote.logs("app", options);
}

test("remote rows can cross chunks and end at EOF, with unknown fields dropped", async () => {
  const second: LogLine = { t: 123, stream: "stderr", text: "oops" };
  const data = new TextEncoder().encode(
    `\n${JSON.stringify([{ ...line, extra: true }, second])}\r\n${JSON.stringify([line])}`,
  );
  const rows = logs(
    new ReadableStream({
      start(controller) {
        for (const byte of data) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }),
  );
  expect(await Array.fromAsync(rows)).toEqual([[line, second], [line]]);
});

test("a large batch from a local agent fits the remote row limit without losing lines", async () => {
  const lines = Array.from({ length: 20 }, (_, t) => ({ ...line, t, text: "é".repeat(30_000) }));
  const rows = Array.from(encodeLogRows(lines));
  expect(rows.length).toBeGreaterThan(1);
  for (const row of rows) expect(row.byteLength - 1).toBeLessThanOrEqual(MAX_LOG_ROW_BYTES);
  const received = await Array.fromAsync(logs(Buffer.concat(rows)));
  expect(received.flat()).toEqual(lines);
});

for (const row of [
  "this is not json",
  '{"not":"lines"}',
  '["a string",5,null]',
  JSON.stringify([line, { ...line, text: {} }]),
  JSON.stringify([{ ...line, stream: "other" }]),
  JSON.stringify([{ ...line, t: "yesterday" }]),
  JSON.stringify([{ ...line, t: 1e20 }]),
  JSON.stringify([{ stream: "stdout", text: "missing time" }]),
  '[{"t":1e999,"stream":"stdout","text":"overflow"}]',
]) {
  test(`a bad row ends the stream with the machine name: ${row}`, async () => {
    const rows = logs(`${JSON.stringify([line])}\n${row}\n`);
    expect((await rows.next()).value).toEqual([line]);
    await expect(rows.next()).rejects.toThrow("Storage sent a log row moorse could not read");
  });
}

test("an oversized remote row is rejected without waiting for a newline", async () => {
  let cancelled = false;
  let pulls = 0;
  const rows = logs(
    new ReadableStream({
      pull(controller) {
        if (++pulls > 20) return controller.close();
        controller.enqueue(new Uint8Array(64 * 1024).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  await expect(rows.next()).rejects.toThrow("Storage sent a log row larger than 1 MiB");
  expect(cancelled).toBe(true);
});

test("actions keep useful error text on one line and cut long strings", async () => {
  answer(Response.json({ error: `oops\n${"x".repeat(1000)}` }, { status: 500 }));
  await expect(remote.action("app", "start")).rejects.toThrow(
    new Error(`oops ${"x".repeat(506)}…`),
  );
});

test("a non-string error falls back to the status", async () => {
  await expect(logs('{"error":{"deep":true}}', 502).next()).rejects.toThrow(
    "The agent answered 502",
  );
});

test("the reader cancels an oversized error body without parsing it", async () => {
  let cancelled = false;
  let pulls = 0;
  const rows = logs(
    new ReadableStream({
      pull(controller) {
        if (++pulls > 10) return controller.close();
        controller.enqueue(new Uint8Array(4096));
      },
      cancel() {
        cancelled = true;
      },
    }),
    500,
  );
  await expect(rows.next()).rejects.toThrow("The agent answered 500");
  expect(cancelled).toBe(true);
  expect(pulls).toBeLessThan(6);
});
