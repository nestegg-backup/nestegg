// The store against the answers of the mock, which follow the real daemon (crates/nestegg/src/daemon.rs):
// cancelling what cannot be cancelled is a 404, and an unreachable backup server is a normal 200 answer.
import { afterEach, describe, expect, it, vi } from "vitest";
import { World } from "../mock/world";
import { api, ApiFailure } from "../src/lib/api";
import { app } from "../src/lib/store.svelte";

function serve(w: World) {
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://localhost/");
    const path = u.pathname.replace(/^\/api\/v1/, "");
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const r = w.handle(init?.method ?? "GET", path, u.searchParams, body);
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  app.status = null;
  app.cancel = { state: "idle" };
  app.pbsCheck = { state: "idle" };
});

describe("overlapping status requests", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    app.fatal = null;
  });

  function holdNextStatus() {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const request = api.status();
    vi.spyOn(api, "status").mockImplementationOnce(async () => {
      await hold;
      return request;
    });
    return release;
  }

  it("keeps the running backup and its single timer when a pre-start reply arrives late", async () => {
    vi.useFakeTimers();
    serve(new World("ok", "full"));
    const release = holdNextStatus();
    const older = app.poll();
    expect(app.pollIfIdle()).toBe(older);
    await app.startRun();
    expect(app.running).toBe(true);
    const contact = app.lastContact;
    release();
    await older;
    expect(app.running).toBe(true);
    expect(app.lastContact).toBe(contact);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("awaits the newest status even when the older reply arrives first", async () => {
    vi.useFakeTimers();
    serve(new World("ok", "full"));
    const first = app.poll();
    const release = holdNextStatus();
    const newer = app.poll();
    await vi.advanceTimersByTimeAsync(0);
    expect(app.status).toBeNull();
    expect(app.pollIfIdle()).toBe(newer);
    release();
    await first;
    expect(app.status).toBeTruthy();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("ignores a late failure after recovery and a late success after session expiry", async () => {
    vi.useFakeTimers();
    serve(new World("running", "full"));
    let fail!: () => void;
    const status = vi.spyOn(api, "status").mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new Error("old connection"));
    }));
    const older = app.poll();
    await app.poll();
    fail();
    await older;
    expect(app.fatal).toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    const release = holdNextStatus();
    const late = app.poll();
    status.mockRejectedValueOnce(new ApiFailure("unauthorized", 401, null, "session ended"));
    await app.poll();
    release();
    await late;
    expect(app.fatal?.kind).toBe("unauthorized");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("cancel", () => {
  const stubCancel = (status: number, code: string, message: string) =>
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost/").pathname.replace(/^\/api\/v1/, "");
      if (path === "/status" || init?.method !== "POST") {
        const w = new World("running", "full");
        return new Response(JSON.stringify(w.handle("GET", path, new URLSearchParams(), null).body), { status: 200 });
      }
      return new Response(JSON.stringify({ code, message }), { status });
    });

  it("a run that is only just starting (409 cannot_cancel from the daemon) says so", async () => {
    const w = new World("ok", "full");
    serve(w);
    await app.startRun();
    expect(app.status?.current_run).toBeTruthy();
    // Just started: the daemon has no process to signal yet and answers 409.
    await app.cancelRun();
    expect(app.cancel).toMatchObject({ state: "error", kind: "cannot" });
  });

  it("a 404 (an older daemon answered it for every case) keeps the broad text", async () => {
    stubCancel(404, "not_found", "no running backup with this id");
    await app.poll();
    await app.cancelRun();
    expect(app.cancel).toMatchObject({ state: "error", kind: "gone" });
  });

  it("a 409 from a stub daemon is 'cannot'", async () => {
    stubCancel(409, "cannot_cancel", "this backup has already finished and cannot be cancelled");
    await app.poll();
    await app.cancelRun();
    expect(app.cancel).toMatchObject({ state: "error", kind: "cannot" });
  });
});

describe("connection check", () => {
  it("a server that is off is a result with a failed item, not an error", async () => {
    const w = new World("overdue", "full");
    w.faults.add("no_wake");
    serve(w);
    await app.poll();
    await app.checkPbs();
    expect(app.pbsCheck.state).toBe("done");
    if (app.pbsCheck.state === "done") {
      expect(app.pbsCheck.result.checks.find((c) => c.name === "PBS reachable")).toMatchObject({ ok: false });
    }
  });

  it("does not wake the server by itself: the first check is asked without wake", async () => {
    const urls: string[] = [];
    const w = new World("overdue", "full");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      urls.push(url);
      const path = new URL(url, "http://localhost/").pathname.replace(/^\/api\/v1/, "");
      const r = w.handle(init?.method ?? "GET", path, new URL(url, "http://localhost/").searchParams, null);
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
    await app.poll();
    expect(app.status?.pbs.wake_on_lan).toBe(true);
    await app.checkPbs();
    expect(urls.some((u) => u.includes("pbs/check") && !u.includes("wake"))).toBe(true);
    expect(urls.some((u) => u.includes("wake=true"))).toBe(false);
    expect(app.pbsCheck).toMatchObject({ state: "done", wake: false });
    await app.checkPbs(true);
    expect(urls.some((u) => u.includes("pbs/check?wake=true"))).toBe(true);
    expect(app.pbsCheck).toMatchObject({ state: "done", wake: true });
  });

  it("an answer that is not JSON-ok (daemon error) is an error with the daemon's message", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: "internal", message: "boom" }), { status: 500 }));
    await app.checkPbs();
    expect(app.pbsCheck).toEqual({ state: "error", message: "boom" });
  });
});

describe("other computers (GET /machines)", () => {
  afterEach(() => {
    app.machines = null;
    app.machinesError = null;
  });

  it("a server that does not answer is an error of the list (the sidebar hint), a working one is not", async () => {
    serve(new World("pbs_unreachable", "full"));
    await app.loadMachines();
    expect(app.machinesError).toMatchObject({ status: 503 });

    serve(new World("ok", "full"));
    await app.loadMachines();
    expect(app.machinesError).toBeNull();
    expect(app.machines?.machines.length).toBeGreaterThan(0);
  });

  it("an older daemon without the endpoint is no error", async () => {
    serve(new World("pbs_unreachable", "today"));
    await app.loadMachines();
    expect(app.machinesError).toBeNull();
    expect(app.machines).toBeFalsy();
  });

  it("a hidden tab does not ask for the list; in front, only an outdated list is asked for again", async () => {
    const calls: string[] = [];
    const w = new World("ok", "full");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost/").pathname.replace(/^\/api\/v1/, "");
      calls.push(path);
      const r = w.handle(init?.method ?? "GET", path, new URLSearchParams(), null);
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
    const doc = { visibilityState: "hidden" };
    vi.stubGlobal("document", doc);

    await app.loadMachines();
    const later = Date.now() + 11 * 60_000;
    calls.length = 0;
    await app.refreshMachinesIfDue(later);
    expect(calls).toEqual([]);

    doc.visibilityState = "visible";
    await app.refreshMachinesIfDue(Date.now() + 60_000);
    expect(calls).toEqual([]);
    await app.refreshMachinesIfDue(later);
    expect(calls).toEqual(["/machines"]);
  });
});
