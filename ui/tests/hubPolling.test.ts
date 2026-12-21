// Polling of the hub page: every refresh lists all groups on the backup server, so a
// hidden tab must not keep asking (it would keep a sleeping server awake).
import { afterEach, describe, expect, it, vi } from "vitest";
import { hub } from "../src/hub/store.svelte";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  hub.phase = "checking";
});

function stub(visibility: "hidden" | "visible") {
  const calls: string[] = [];
  vi.stubGlobal("document", { visibilityState: visibility });
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(String(url));
    const body = String(url).endsWith("join-codes") ? { codes: [] } : { machines: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  return calls;
}

describe("hub polling", () => {
  it("a hidden tab stops asking after the refresh it is in", async () => {
    vi.useFakeTimers();
    const calls = stub("hidden");
    hub.phase = "in";
    await hub.refresh();
    const first = calls.length;
    expect(first).toBe(2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls.length).toBe(first);
  });

  it("a visible tab keeps asking every minute", async () => {
    vi.useFakeTimers();
    const calls = stub("visible");
    hub.phase = "in";
    await hub.refresh();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(calls.length).toBe(4);
    hub.phase = "checking";
    await vi.advanceTimersByTimeAsync(61_000);
  });
});
