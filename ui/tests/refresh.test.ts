import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { World } from "../mock/world";
import { api } from "../src/lib/api";
import { restore } from "../src/lib/restore.svelte";
import { app } from "../src/lib/store.svelte";
import type { Restore, Run, Snapshot } from "../src/lib/types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(api, "config").mockResolvedValue({});
});

afterEach(() => {
  restore.reset();
  app.status = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("loads history at run boundaries and ignores an older list after completion", async () => {
  const w = new World("running", "full");
  vi.spyOn(api, "status").mockImplementation(async () => w.handle("GET", "/status", new URLSearchParams(), null).body as ReturnType<World["status"]>);
  const history = deferred<Run[]>();
  const load = vi.fn().mockReturnValueOnce(history.promise).mockResolvedValue([]);
  vi.spyOn(api, "runs").mockImplementation(load);
  vi.spyOn(api, "targetRuns").mockImplementation(load);
  await app.poll();
  const first = load.mock.calls.length;
  expect(first).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(app.running).toBe(true);
  expect(load).toHaveBeenCalledTimes(first);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(app.running).toBe(false);
  expect(load).toHaveBeenCalledTimes(2 * first);
  history.resolve([w.runs[0]!]);
  await vi.advanceTimersByTimeAsync(0);
  expect(app.runs.value).toEqual([]);
});

it("keeps a forced snapshot refresh after an older read fails", async () => {
  const old = deferred<Snapshot[]>();
  vi.spyOn(api, "snapshots").mockReturnValueOnce(old.promise).mockResolvedValueOnce([]);
  const pending = app.loadSnapshots(true);
  await app.loadSnapshots(true);
  old.reject(Error("late"));
  await pending;
  expect(app.snapshots.state).toBe("ok");
});

it("shares manual restore retries and stops polling after completion", async () => {
  const read = deferred<Restore>();
  const request = vi.spyOn(api, "restore").mockReturnValueOnce(read.promise);
  restore.job = { id: "one", state: "running" };
  restore.jobUnknown = true;
  restore.watch(0);
  await vi.advanceTimersByTimeAsync(1);
  restore.watch(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(1);
  read.resolve({ id: "one", state: "succeeded" });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(restore.job.state).toBe("succeeded");
  expect(restore.jobUnknown).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
});

it("discards a failed restore read after a reset, even for the same ID", async () => {
  const read = deferred<Restore>();
  vi.spyOn(api, "restore").mockReturnValueOnce(read.promise);
  restore.job = { id: "one", state: "running" };
  restore.watch(0);
  await vi.advanceTimersByTimeAsync(1);
  restore.reset();
  restore.job = { id: "one", state: "running" };
  read.reject(Error("old session"));
  await vi.advanceTimersByTimeAsync(0);
  expect(restore.jobUnknown).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
