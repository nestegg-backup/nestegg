// The hub page's store against slow and out-of-order answers: only the newest read counts, a
// change is followed by a fresh read, and answers of an ended session touch nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubFailure, hubApi } from "../src/hub/api";
import { HubState } from "../src/hub/store.svelte";
import type { HubInfo, HubMachine, HubMachines, JoinCodeInfo } from "../src/hub/types";

/** A request whose answer the test gives later. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Every call of an API function waits until the test answers it. */
function held<K extends "hub" | "machines" | "joinCodes" | "removeMachine" | "revokeJoinCode" | "createJoinCode">(name: K) {
  type R = Awaited<ReturnType<(typeof hubApi)[K]>>;
  const calls: ReturnType<typeof deferred<R>>[] = [];
  vi.spyOn(hubApi, name).mockImplementation((() => {
    const d = deferred<R>();
    calls.push(d);
    return d.promise;
  }) as never);
  return calls;
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const machine = (id: string): HubMachine => ({ machine_id: id, backup_id: id, hostname: id, joined_at: "2026-11-01T00:00:00Z", snapshot_count: 1 });
const list = (...ids: string[]): HubMachines => ({ pbs_reachable: true, pbs_read_at: "2026-12-13T00:00:00Z", machines: ids.map(machine), unmanaged: [] });
const code = (id: string): JoinCodeInfo => ({ code_id: id, created_at: "2026-12-13T00:00:00Z", expires_at: "2099-01-01T00:00:00Z" });
const info = { name: "home" } as HubInfo;
const unauthorized = () => new HubFailure(401, "unauthorized", "no");
const offline = () => new HubFailure(0, null, "Failed to fetch");

let stores: HubState[] = [];

/** A store that is logged in; the first reads are answered with `machines` and `codes`. */
async function loggedIn(machines = list("a", "b"), codes = [code("c1"), code("c2")]) {
  const s = new HubState();
  stores.push(s);
  vi.spyOn(hubApi, "login").mockResolvedValue(undefined);
  vi.spyOn(hubApi, "hub").mockResolvedValue(info);
  vi.spyOn(hubApi, "machines").mockResolvedValue(machines);
  vi.spyOn(hubApi, "joinCodes").mockResolvedValue(codes);
  await s.login("pw");
  await flush();
  expect(s.phase).toBe("in");
  return s;
}

afterEach(() => {
  // Stop the polling timers of the stores of this test.
  for (const s of stores) s.endSession();
  stores = [];
  vi.restoreAllMocks();
});

describe("hub store: reads", () => {
  it("polls that meet a running read share it instead of piling up requests", async () => {
    const s = await loggedIn();
    const machines = held("machines");
    const codes = held("joinCodes");
    const first = s.refresh();
    const second = s.refresh(); // timer, tab return or the "Add computer" dialog
    s.setFast(true);
    expect(machines).toHaveLength(1);
    expect(codes).toHaveLength(1);
    machines[0]!.resolve(list("a"));
    codes[0]!.resolve([]);
    await Promise.all([first, second]);
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["a"]);
    s.setFast(false);
  });

  it("a fresh read makes a running one stale: its late answer and its late error are dropped", async () => {
    const s = await loggedIn();
    const machines = held("machines");
    const poll = s.loadMachines();
    const retry = s.loadMachines(true); // the administrator pressed "Try again"
    expect(machines).toHaveLength(2);
    machines[1]!.resolve(list("new"));
    await flush();
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["new"]);
    machines[0]!.resolve(list("old"));
    await poll;
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["new"]);

    const again = held("machines");
    const slow = s.loadMachines();
    const fresh = s.loadMachines(true);
    again[1]!.resolve(list("newest"));
    again[0]!.reject(offline());
    await Promise.all([slow, fresh, retry]);
    expect(s.machinesError).toBeNull();
    expect(s.offline).toBe(false);
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["newest"]);
  });

  it("a caller of a stale read waits for the answer that counts", async () => {
    const s = await loggedIn();
    const hubs = held("hub");
    const opened = s.loadHub(); // the dialog opens
    const recheck = s.loadHub(true); // "Check again" after the command in the hub's terminal
    hubs[0]!.resolve({ ...info, name: "before" });
    let done = false;
    void opened.then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    hubs[1]!.resolve({ ...info, name: "after" });
    expect((await opened)?.name).toBe("after");
    expect((await recheck)?.name).toBe("after");
  });
});

describe("hub store: changes", () => {
  it("a removed computer does not come back with a read that was running before", async () => {
    const s = await loggedIn();
    const machines = held("machines");
    const removing = held("removeMachine");
    const poll = s.loadMachines(); // started before the removal was done
    const removed = s.remove("a");
    removing[0]!.resolve(undefined);
    await expect(removed).resolves.toBe("removed");
    expect(machines).toHaveLength(2); // the removal asks again, it does not wait for the old read
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["b"]);
    machines[0]!.resolve(list("a", "b"));
    await flush();
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["b"]);
    machines[1]!.resolve(list("b"));
    await poll;
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["b"]);
  });

  it("a revoked code does not come back, and every revoke is sent", async () => {
    const s = await loggedIn();
    const codes = held("joinCodes");
    const revoking = held("revokeJoinCode");
    const poll = s.loadCodes();
    const one = s.revoke("c1");
    const two = s.revoke("c2");
    expect(revoking).toHaveLength(2);
    revoking[0]!.resolve(undefined);
    revoking[1]!.reject(new HubFailure(404, "not_found", "gone")); // used meanwhile: gone either way
    await Promise.all([one, two]);
    expect(s.codes).toEqual([]);
    codes[0]!.resolve([code("c1"), code("c2")]);
    await flush();
    expect(s.codes).toEqual([]);
    codes.at(-1)!.resolve([]);
    await poll;
    expect(s.codes).toEqual([]);
  });

  it("a new code is listed even while an older list read is still running", async () => {
    const s = await loggedIn(list(), []);
    const codes = held("joinCodes");
    const creating = held("createJoinCode");
    const poll = s.loadCodes();
    const created = s.createCode("laptop");
    creating[0]!.resolve({ ...code("c3"), code: "secret", command: "join" });
    await created;
    expect(codes).toHaveLength(2);
    codes[1]!.resolve([code("c3")]);
    codes[0]!.resolve([]);
    await poll;
    expect(s.codes?.map((c) => c.code_id)).toEqual(["c3"]);
  });
});

describe("hub store: sessions", () => {
  it("a 401 of the current session ends it, from a read or from a change", async () => {
    const s = await loggedIn();
    vi.spyOn(hubApi, "machines").mockRejectedValue(unauthorized());
    await s.loadMachines(true);
    expect(s.phase).toBe("login");
    expect(s.ended).toBe(true);
    expect(s.machines).toBeNull();

    const t = await loggedIn();
    vi.spyOn(hubApi, "removeMachine").mockRejectedValue(unauthorized());
    await expect(t.remove("a")).rejects.toMatchObject({ status: 401 });
    expect(t.phase).toBe("login");
    expect(t.machines).toBeNull();
  });

  it("late answers of a session that ended touch neither the login nor the next session", async () => {
    const s = await loggedIn();
    const machines = held("machines");
    const codes = held("joinCodes");
    const removing = held("removeMachine");
    void s.refresh();
    const removed = s.remove("a");
    vi.spyOn(hubApi, "logout").mockResolvedValue(undefined);
    await s.logout();
    expect(s.phase).toBe("login");

    // Log in again (the next session's first reads are held as well).
    vi.spyOn(hubApi, "login").mockResolvedValue(undefined);
    await s.login("pw");
    expect(machines).toHaveLength(2);
    machines[1]!.resolve(list("a", "b"));
    codes[1]!.resolve([code("c1")]);
    await flush();

    // The old session's answers arrive now: a 401, an old list, a late removal.
    machines[0]!.reject(unauthorized());
    codes[0]!.resolve([]);
    removing[0]!.reject(unauthorized());
    await expect(removed).rejects.toMatchObject({ status: 401 });
    await flush();
    expect(s.phase).toBe("in");
    expect(s.ended).toBe(false);
    expect(s.machines?.machines.map((m) => m.machine_id)).toEqual(["a", "b"]);
    expect(s.codes?.map((c) => c.code_id)).toEqual(["c1"]);
    expect(machines).toHaveLength(2); // the late removal did not ask again
  });

  it("a successful change that arrives after the session ended does not edit the next session", async () => {
    const s = await loggedIn();
    const revoking = held("revokeJoinCode");
    const revoked = s.revoke("c1");
    s.endSession();
    await s.login("pw");
    await flush();
    const reads = vi.mocked(hubApi.joinCodes).mock.calls.length;
    revoking[0]!.resolve(undefined);
    await revoked;
    expect(s.codes?.map((c) => c.code_id)).toEqual(["c1", "c2"]);
    expect(vi.mocked(hubApi.joinCodes).mock.calls.length).toBe(reads);
  });

  it("an older session check does not log out a page that is already in", async () => {
    const s = new HubState();
    stores.push(s);
    const checks: ReturnType<typeof deferred<{ logged_in: boolean }>>[] = [];
    vi.spyOn(hubApi, "session").mockImplementation(() => {
      const d = deferred<{ logged_in: boolean }>();
      checks.push(d);
      return d.promise;
    });
    vi.spyOn(hubApi, "hub").mockResolvedValue(info);
    vi.spyOn(hubApi, "machines").mockResolvedValue(list());
    vi.spyOn(hubApi, "joinCodes").mockResolvedValue([]);
    const first = s.checkSession();
    const retry = s.checkSession();
    checks[1]!.resolve({ logged_in: true });
    await retry;
    expect(s.phase).toBe("in");
    checks[0]!.reject(offline());
    await first;
    expect(s.phase).toBe("in");
    expect(s.startError).toBeNull();
  });
});
